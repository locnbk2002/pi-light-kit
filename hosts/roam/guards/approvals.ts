// Where a question of the gate goes to a person, and what their answer lets run. See also ../approvals.
//
// A call that needs a person is parked, and a request with the exact call goes to the people who may answer. The call is
// bound by a digest of everything it would do: tool, final arguments, folder, machine, the file it reaches, reasons and
// who may answer. The digest is kept with the call before anybody is asked, so every later pass of the gate compares
// against what the person read, and a call that was asked about once never runs without its answer. An answer counts only
// as the server's own record has it, asked for this session, conversation, call, digest and card: the signal that wakes
// the call is no more than a wake-up.
//
// Pi Roam runs the gate again from the top on every wake (an answer, a restart, an update of a plugin), so all of this
// is safe to repeat: the same call raises the same request, and nothing here runs a call by itself.

import {
  type Context, type Ctx, type JsonObject, type JsonValue, type PiRoamPrincipal, type RequestId, type SessionId, SessionRequestWrites, withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { chord, type HookApi, raiseAsAgents, RequestSettled, type TaskId, type ToolHookCall, type ToolHooks, withRequestInvocation } from '@earendil-works/pi-roam/v1/worker';
import { kitPlugin } from '../../../plugin.ts';
import { type Answer, Answers, EditorApproval, headline, LASTS_MS, OwnerApproval } from '../approvals/contract.ts';
import { digestOf } from '../approvals/digest.ts';
import { cut, shownCall, visibleLine } from '../approvals/shown-call.ts';
import { messageOf } from './guard-scripts.ts';

export type HookAnswer = Awaited<ReturnType<ToolHooks['beforeTool']>>;

/** What a person decides: this call, with these arguments, in this place. */
export type Question = {
  readonly call: ToolHookCall;
  /** The arguments it would run with, after the guards' changes. */
  readonly arguments: JsonObject;
  /** The folder and machine it would run in; `undefined` for a tool that works on neither. */
  readonly location: Location | undefined;
  /** The file a `read`, `write` or `edit` would reach, in full. */
  readonly path?: string;
  /** Where that leads, links followed; without it, a link that leads nowhere yet. */
  readonly target?: string;
  readonly reasons: readonly string[];
  /** What makes it high-risk, in a few words each: only the owner may answer then. */
  readonly risks: readonly string[];
};

/** `run`: a person allowed exactly this. `sleep`: nobody answered yet. */
export type Decision =
  | { readonly kind: 'run' }
  | { readonly kind: 'block'; readonly reason: string }
  | { readonly kind: 'sleep'; readonly sleep: NonNullable<NonNullable<HookAnswer>['sleep']> };

/** Both are called with the hook's own `api` and `context`, for the memos and signals of the call's task. */
export type Approvals = {
  readonly decide: (question: Question, api: HookApi, context: Context) => Promise<Decision>;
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

export const noApprovals: Approvals = {
  decide: async (question) => refused(question, 'This Pi cannot ask for approvals.'),
  unasked: async () => undefined,
  ended: async () => {},
};

const CHANGED = 'The call, its place or the reasons are no longer what the person was asked about. If it is still needed, make the call again.';

/** The memos of a waiting call's task. */
const ACTION = kitPlugin.id('approval-action');
const REQUEST = kitPlugin.id('approval-request');
const RECORDED = kitPlugin.id('approval-recorded');
const DEADLINE = kitPlugin.id('approval-deadline');

/** How soon a waiting call looks again when nothing can wake it: at first, and at most. */
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** How long the end of a call waits for the server; what it misses is made up for at the next end, or when the worker starts. */
const END_MS = 5_000;

/**
 * The approvals of session `session`: requests to people, in the conversation of the call and in the Inbox. `leftovers`
 * withdraws the questions of the session that no call waits for; the call of task `ended` waits for none any more.
 */
export function askPeople(session: SessionId, leftovers: (ended: TaskId, ctx: WorkerCtx) => Promise<void>): Approvals {
  /** How often a call looked again in this worker. */
  const looked = new Map<TaskId, number>();
  const again = (task: TaskId): number => {
    const count = looked.get(task) ?? 0;
    looked.set(task, count + 1);
    return Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** count);
  };

  const decide: Approvals['decide'] = async (question, api, context) => {
    const { call, arguments: args, location, path, target, reasons, risks } = question;
    const action = actionOf(question);
    if ((await api.memo<string>(ACTION, action, context)) !== action) {
      return refused(question, CHANGED);
    }
    const shown = shownCall({ tool: call.name, arguments: args, path, target, location, reasons, risks });
    if ('tooLong' in shown) return refused(question, `Nobody was asked, because ${shown.tooLong}. Split it into smaller calls, each short enough to read.`);

    // Kept with the call, so that a restart gives it no more time.
    const deadline = await api.memo<number>(DEADLINE, api.now() + LASTS_MS, context);
    let request = await api.memo<RequestId>(REQUEST, context);
    if (request === undefined) {
      const ownerOnly = risks.length > 0;
      const why = cut(reasons.map((reason) => `${reason[0]!.toUpperCase()}${visibleLine(reason.slice(1))}.`).join('\n'), 4_000);
      const to = ownerOnly ? [(await chord(async (ctx) => (await ctx.get(Answers, { session })).owner({}, ctx), context)).person] : undefined;
      const invocation = withRequestInvocation({ conversationId: api.conversationId, callId: call.id, taskId: api.taskId }, context);
      const type = ownerOnly ? OwnerApproval : EditorApproval;
      // The same call always gets the same request back, so a crash right after this line asks nobody twice.
      const receipt = await raiseAsAgents(type, { input: shown, why, ...(to === undefined ? {} : { to }) }, invocation);
      request = await api.memo(REQUEST, receipt.request, context);
    }
    const about = { request, conversation: String(api.conversationId), call: call.id, task: String(api.taskId), action, card: shown.digest };
    // Nothing ever waits that the server has not written down: a call that waits unknown to it could not be withdrawn
    // before the kit is removed, and would then run unchecked. If this fails, Pi Roam blocks the call.
    if ((await api.memo<boolean>(RECORDED, context)) === undefined) {
      const title = cut(headline(shown), 120);
      await chord(async (ctx) => (await ctx.get(Answers, { session })).record({ ...about, title }, ctx), context);
      await api.memo(RECORDED, true, context);
    }
    let answer: Answer;
    try {
      answer = await chord(async (ctx) => (await ctx.get(Answers, { session })).answer(about, ctx), context);
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      if (isRefusal(error)) throw error;
      // The server restarts, or loads a new version of the kit: the call keeps waiting, as long as its question may.
      if (api.now() >= deadline) return refused(question, `The answer could not be looked up: ${messageOf(error)}.`);
      return { kind: 'sleep', sleep: { until: api.now() + again(api.taskId) } };
    }
    switch (answer.kind) {
      case 'open': {
        // A signal wakes a call only once. When it came although the question is still open, only looking again helps, at
        // most until the question expires.
        const used = await api.readSignal(RequestSettled, request, context);
        return { kind: 'sleep', sleep: used === undefined ? { signals: [RequestSettled.key(request)] } : { until: api.now() + again(api.taskId) } };
      }
      case 'allowed': return { kind: 'run' };
      case 'refused': return refused(question, 'A person refused it.');
      case 'expired': return refused(question, 'Nobody answered in time.');
      case 'closed': return refused(question, 'The question was withdrawn before anybody answered.');
      case 'void': return refused(question, `The answer counts for nothing, because ${answer.why}. If it is still needed, make the call again.`);
    }
  };

  const unasked: Approvals['unasked'] = async (call, api, context) =>
    ((await api.memo<string>(ACTION, context)) === undefined ? undefined : `${call.name} did not run: a person was asked about it. ${CHANGED}`);

  const ended: Approvals['ended'] = async (api, context) => {
    looked.delete(api.taskId);
    if ((await api.memo<string>(ACTION, context)) === undefined) return;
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
  return { decide, unasked, ended };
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
export function actionOf({ call, arguments: args, location, path, target, reasons, risks }: Question): string {
  const place = location === undefined ? null : { folder: location.folder, machine: location.machine };
  return digestOf({ tool: call.name, arguments: args, place, path: path ?? null, target: target ?? null, reasons, risks });
}

/** Whether a task's memos say that its call raises, or is about to raise, a request the server has not written down. */
export const isUnrecorded = (memos: Readonly<Record<string, JsonValue>> = {}): boolean => ACTION in memos && !(RECORDED in memos);
