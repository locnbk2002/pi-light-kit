// Where a question of the gate goes to a person, and what their answer lets run. See also ../approvals.
//
// The gate asks here for every call that is neither allowed nor blocked, on every pass: a parked call that wakes is
// checked again from the start, and only then its answer is looked up. The gate waits a few seconds for that and blocks
// then, so nothing here waits for a person: the call sleeps, and the answer wakes it. So does the end of its time: a
// question without an answer by then is a no. When the signal of an answer got lost, ../approvals/worker-part.ts sends it.
//
// A call that needs a person is parked, and a request with the exact call goes to the people who may answer. The call is
// bound by a digest of everything it would do: tool, final arguments, folder and where it leads, machine, the file it reaches, reasons and
// who may answer. The digest is kept with the call before anybody is asked, so every later pass of the gate compares
// against what the person read, and a call that was asked about once never runs without its answer. An answer counts only
// as the server's own record has it, asked for this session, conversation, call, digest and card: the signal that wakes
// the call is no more than a wake-up.
//
// Pi Roam runs the gate again from the top on every wake (an answer, a restart, an update of a plugin), so all of this
// is safe to repeat: the same call raises the same request, and nothing here runs a call by itself.
//
// One case comes from Pi Roam and is accepted: when it stops in the middle of an approved call and starts again, it runs a
// tool that says it may be repeated ("replay: safe") a second time with the stored arguments, without the gate. That
// concerns only tools the gate does not know: its wrapper around all others lets an approved call run once.

import {
  type Context, type Ctx, type JsonObject, type JsonValue, type PiRoamPrincipal, type RequestId, type SessionId, SessionRequestWrites, withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { chord, type HookApi, raiseAsAgents, RequestSettled, type TaskId, type ToolHookCall, type ToolHooks, withRequestInvocation } from '@earendil-works/pi-roam/v1/worker';
import { kitPlugin } from '../../../plugin.ts';
import { type Answer, Answers, type Cover, type CoveredCall, EditorApproval, headline, LASTS_MS, OwnerApproval } from '../approvals/contract.ts';
import { digestOf } from '../approvals/digest.ts';
import { cut, shownCall, visibleLine } from '../approvals/shown-call.ts';
import { within } from './deadline.ts';
import { messageOf } from './guard-scripts.ts';
import type { Identified } from './identify.ts';
import type { NamedPlugin } from './plugin-code.ts';
import type { SessionCover } from './session-cover.ts';

export type HookAnswer = Awaited<ReturnType<ToolHooks['beforeTool']>>;

/** What a person decides: this exact call, once, in this place. Both sets of arguments are frozen copies. */
export type Question = {
  readonly call: ToolHookCall;
  /** The arguments it would run with, after the guards' changes. */
  readonly arguments: JsonObject;
  /** Where the conversation works, whatever the tool is; `undefined` only when it works nowhere. */
  readonly location: Location | undefined;
  /** The file a `read`, `write` or `edit` would reach, in full. */
  readonly path?: string;
  /** Where that leads, links followed. */
  readonly target?: string;
  /** Where the folder of a `bash` leads, links followed. */
  readonly folder?: string;
  /** Why it needs a person, one reason or more, in words that follow "because". */
  readonly reasons: readonly string[];
  /** The plugin code it would run, one by one, and the reason without it, for a card that lists it. */
  readonly code?: { readonly why: string; readonly plugins: readonly NamedPlugin[] };
  /** The things and places whose ids are in the arguments, with their kinds and names as they are now. */
  readonly things: readonly Identified[];
  /**
   * A digest of what the question is about besides the call: the plugin code it would run, or the `pi.json` it changes. An
   * answer holds for this digest alone, and the gate blocks a call whose digest changed since its first question.
   */
  readonly basis?: string | undefined;
  /** What makes it high-risk, in a few words each: only the owner may answer then. */
  readonly risks: readonly string[];
  /** For a question of the four guarded tools that may be allowed for the whole session: what such a yes would cover, and has to. */
  readonly cover?: SessionCover | undefined;
  /** Whether it names a file with secrets. */
  readonly secret?: boolean;
};

/** What a person allowed in this session: the request they answered, who, when, and for files the folder. */
export type Allowed = { readonly request: RequestId; readonly by: string; readonly at: number; readonly folder?: string | undefined };

/** The very yes for a whole session that lets a call run: given `now`, with the answer to its own question, or `earlier`. */
export type Lasting = { readonly given: 'now' | 'earlier'; readonly request: RequestId };

/**
 * Looks on the server whether the owner's words that allow a call still count. Then gives what uses them up, which asks
 * only this machine and comes directly before the run: `false` when they do not count any more.
 */
export type SpokenYes = (context: Context) => Promise<((context: Context) => Promise<boolean>) | undefined>;

/**
 * `run`: a person allowed exactly this. With `spoken` the owner's own words named it, and it runs only once they are used up for it. With `automatic` nobody was asked, because the owner wants no questions here. With `session` it runs only as long as that very yes still covers it. `sleep`: nobody
 * answered yet; it needs a time, signals or both. The gate blocks on anything else, also on a `block` without a reason.
 */
export type Decision =
  | { readonly kind: 'run'; readonly session?: Lasting; readonly spoken?: SpokenYes; readonly automatic?: boolean }
  | { readonly kind: 'block'; readonly reason: string }
  | { readonly kind: 'sleep'; readonly sleep: NonNullable<NonNullable<HookAnswer>['sleep']> };

/** Both are called with the hook's own `api` and `context`, for the memos and signals of the call's task. */
export type Approvals = {
  readonly decide: (question: Question, api: HookApi, context: Context) => Promise<Decision>;
  /** What covers this call in the whole session, if something still does; with `request` only that very yes counts. */
  readonly covered: (call: CoveredCall, request: RequestId | undefined, context: Context) => Promise<Allowed | undefined>;
  /** Whether a person was asked about this call before. */
  readonly wasAsked: (api: HookApi, context: Context) => Promise<boolean>;
  /** For a call that needs no person now: why it does not run all the same, because one was asked about it before. */
  readonly unasked: (call: ToolHookCall, api: HookApi, context: Context) => Promise<string | undefined>;
  /** After every call, however it ended: a question that nobody needs any more is withdrawn. */
  readonly ended: (api: HookApi, context: Context) => Promise<void>;
};

const NO_OTHER_WAY = 'Do not try another way to do the same. Go on without it, and tell the person what you left out and why.';

const refused = ({ call, reasons }: Question, outcome: string): Decision => ({
  kind: 'block',
  reason: `${call.name} did not run: it needs a person's approval because ${reasons.join('; and because ')}.\n${outcome} ${NO_OTHER_WAY}`,
});

const CHANGED = 'The call, its place or the reasons are no longer what the person was asked about. If it is still needed, make the call again.';

/** The memos of a waiting call's task. */
const ACTION = kitPlugin.id('approval-action');
const REQUEST = kitPlugin.id('approval-request');
const RECORDED = kitPlugin.id('approval-recorded');
const DEADLINE = kitPlugin.id('approval-deadline');
const THINGS = kitPlugin.id('approval-things');
const COVER = kitPlugin.id('approval-cover');

/** How soon a waiting call looks again when nothing can wake it: at first, and at most. */
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** How long an answer is looked up. Less than the gate gives, so that a call without one goes on waiting. */
const LOOKUP_MS = 2_000;
/** How long the end of a call waits for the server; what it misses is made up for at the next end, or when the worker starts. */
const END_MS = 5_000;

/**
 * The approvals of session `session`: requests to people, in the conversation of the call and in the Inbox. `leftovers`
 * withdraws the questions of the session that no call waits for; the call of task `ended` waits for none any more.
 * `waits` hears of every call that waits for an answer, each time it is looked at.
 */
export function askPeople(session: SessionId, leftovers: (ended: TaskId, ctx: WorkerCtx) => Promise<void>, waits: () => void = () => {}): Approvals {
  /** How often a call looked again in this worker. */
  const looked = new Map<TaskId, number>();
  const again = (task: TaskId): number => {
    const count = looked.get(task) ?? 0;
    looked.set(task, count + 1);
    return Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** count);
  };

  const covered: Approvals['covered'] = async (call, request, context) =>
    (await chord(async (ctx) => (await ctx.get(Answers, { session })).covered({ call, ...(request === undefined ? {} : { request }) }, ctx), context)) ?? undefined;

  const decide: Approvals['decide'] = async (question, api, context) => {
    const { call, arguments: args, location, path, target, reasons, risks, code, cover } = question;
    const action = actionOf(question);
    // A call that was asked about waits for its own answer.
    if (cover !== undefined && !(await wasAsked(api, context))) {
      const earlier = await covered(cover.call, undefined, context);
      if (earlier !== undefined) return { kind: 'run', session: { given: 'earlier', request: earlier.request } };
    }
    if ((await api.memo<string>(ACTION, action, context)) !== action) {
      return refused(question, CHANGED);
    }
    // As they were named when it was asked: the ids are what the answer holds for, and a name can change meanwhile.
    const things = await api.memo<Identified[]>(THINGS, [...question.things], context);
    // As it was offered: whether a folder may be allowed can change too, and the call has to find its card again.
    const offered = (await api.memo<Cover | null>(COVER, cover?.offered ?? null, context)) ?? undefined;
    // A list of its own on the card, where that has one.
    const why = code === undefined ? reasons : [code.why];
    const shown = shownCall({ tool: call.name, arguments: args, path, target, location, reasons: why, risks, things, plugins: code?.plugins ?? [], cover: offered });
    if ('tooLong' in shown) return refused(question, `Nobody was asked, because ${shown.tooLong}. Split it into smaller calls, each short enough to read.`);

    // Kept with the call, so that a restart gives it no more time.
    const deadline = await api.memo<number>(DEADLINE, api.now() + LASTS_MS, context);
    let request = await api.memo<RequestId>(REQUEST, context);
    if (request === undefined) {
      const ownerOnly = risks.length > 0;
      const text = cut(why.map((reason) => `${reason[0]!.toUpperCase()}${visibleLine(reason.slice(1))}.`).join('\n'), 4_000);
      const to = ownerOnly ? [(await chord(async (ctx) => (await ctx.get(Answers, { session })).owner({}, ctx), context)).person] : undefined;
      const invocation = withRequestInvocation({ conversationId: api.conversationId, callId: call.id, taskId: api.taskId }, context);
      const type = ownerOnly ? OwnerApproval : EditorApproval;
      // The same call always gets the same request back, so a crash right after this line asks nobody twice.
      const receipt = await raiseAsAgents(type, { input: shown, why: text, ...(to === undefined ? {} : { to }) }, invocation);
      request = await api.memo(REQUEST, receipt.request, context);
    }
    const about = { request, conversation: String(api.conversationId), call: call.id, task: String(api.taskId), action, card: shown.digest };
    // Nothing ever waits that the server has not written down: a call that waits unknown to it could not be withdrawn
    // before the kit is removed, and would then run unchecked. If this fails, Pi Roam blocks the call.
    if ((await api.memo<boolean>(RECORDED, context)) === undefined) {
      const title = cut(headline(shown), 120);
      await chord(async (ctx) => (await ctx.get(Answers, { session })).record({ ...about, title, ...(shown.cover === undefined ? {} : { shown }) }, ctx), context);
      await api.memo(RECORDED, true, context);
    }
    // A folder that was offered may hold a secret by now.
    const mayLast = cover?.offered !== undefined;
    let answer: Answer;
    try {
      answer = await within(LOOKUP_MS, context, (limited) => chord(async (ctx) => (await ctx.get(Answers, { session })).answer({ ...about, mayLast }, ctx), limited), 'looking it up');
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      if (isRefusal(error)) throw error;
      // The server restarts, or loads a new version of the kit: the call keeps waiting, as long as its question may.
      if (api.now() >= deadline) return refused(question, `The answer could not be looked up: ${messageOf(error)}.`);
      return { kind: 'sleep', sleep: { until: Math.min(deadline, api.now() + again(api.taskId)) } };
    }
    switch (answer.kind) {
      case 'open': {
        if (api.now() >= deadline) return refused(question, 'Nobody answered within a day.');
        waits();
        // A signal wakes a call only once. When it came although the question is still open, only looking again helps, at
        // most until the question expires. A timed sleep keeps the session's worker running, and takes no signal of its
        // key after its time: so nothing but the end of the question is a time to sleep until here.
        const used = await api.readSignal(RequestSettled, request, context);
        return { kind: 'sleep', sleep: used === undefined ? { signals: [RequestSettled.key(request)], until: deadline } : { until: Math.min(deadline, api.now() + again(api.taskId)) } };
      }
      case 'allowed': return answer.session ? { kind: 'run', session: { given: 'now', request } } : { kind: 'run' };
      case 'refused': return refused(question, 'A person refused it.');
      case 'expired': return refused(question, 'Nobody answered within a day.');
      case 'closed': return refused(question, 'The question was withdrawn before anybody answered.');
      case 'void': return refused(question, `The answer counts for nothing, because ${answer.why}. If it is still needed, make the call again.`);
    }
  };

  const wasAsked: Approvals['wasAsked'] = async (api, context) => (await api.memo<string>(ACTION, context)) !== undefined;

  const unasked: Approvals['unasked'] = async (call, api, context) =>
    (!(await wasAsked(api, context)) ? undefined : `${call.name} did not run: a person was asked about it. ${CHANGED}`);

  const ended: Approvals['ended'] = async (api, context) => {
    looked.delete(api.taskId);
    if (!(await wasAsked(api, context))) return;
    const request = await api.memo<RequestId>(REQUEST, context);
    try {
      await chord(async (ctx) => {
        if (request !== undefined) await settle(session, request, ctx);
        // This call, or one that ended while this one was asking, may have asked without learning of its question.
        await leftovers(api.taskId, ctx);
      }, withAbortSignal(AbortSignal.timeout(END_MS), context));
    } catch {
      // ../approvals/worker-part.ts finds it when the session's worker starts or is asked to.
    }
  };
  return { decide, covered, wasAsked, unasked, ended };
}

type WorkerCtx = Ctx<PiRoamPrincipal>;

/** Withdraws a request whose call ended, and writes down that nothing waits for it. As the session's worker. */
export async function settle(session: SessionId, request: RequestId, ctx: WorkerCtx): Promise<void> {
  await withdraw(session, request, ctx);
  await (await ctx.get(Answers, { session })).ended({ request }, ctx);
}

/** Closes a question; one that is settled already stays as it is. */
export async function withdraw(session: SessionId, request: RequestId, ctx: WorkerCtx): Promise<void> {
  await (await ctx.get(SessionRequestWrites, { session })).withdraw({ request }, ctx);
}

/** Whether the server said no, instead of not answering. */
const isRefusal = (error: unknown): boolean => /forbidden|invalid/.test(String((error as { code?: unknown })?.code)) || messageOf(error).startsWith('locbt.kit:');

/** A digest of everything an approval covers. */
export function actionOf({ call, arguments: args, location, path, target, folder, reasons, risks, basis }: Omit<Question, 'things'>): string {
  const place = location === undefined ? null : { folder: location.folder, machine: location.machine };
  return digestOf({ tool: call.name, arguments: args, place, path: path ?? null, target: target ?? null, folder: folder ?? null, reasons, risks, basis: basis ?? null });
}

/** Whether a task's memos say that its call raises, or is about to raise, a request the server has not written down. */
export const isUnrecorded = (memos: Readonly<Record<string, JsonValue>> = {}): boolean => ACTION in memos && !(RECORDED in memos);
