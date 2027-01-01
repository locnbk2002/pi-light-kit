// Tells the main agent that one of its subagents waits for a person's approval, so that it can say so instead of waiting
// without a word. The person sees and answers the question beside the main conversation (waiting-subagents.tsx); nothing
// here answers one, and no answer depends on this note.
//
// The note comes as a message of the subagent, in the kit's words: then it neither suspends the approved task nor passes
// for a request (../routing/authority.ts). It names no call: those are the subagent's words, and an instruction in them
// would reach the main agent as if the kit had said it.
//
// Any message that comes into a run ends what the owner's own words allow in it, and one that is queued can be out of
// date when it is read. So nothing is said while the main agent works or a message waits for it. That it is idle, the
// note and what was told are one commit: no message of a person can come between, and the note is never queued, never
// lost after it counts as told, and never told twice. What a person sends while the agent answers the note joins that
// run, as it joins one that a subagent's report started; words that would allow a call then ask once more.
//
// The questions are the server's and are read right before. One that is settled in that instant is still told.
import { type Context, contribute, type Ctx, type FacetHost, type PiRoamPrincipal, type RequestId, type SessionId, SessionRequests, until, uuidv7 } from '@earendil-works/pi-roam/v1';
import { type ConversationKey, inputDraft } from '@earendil-works/pi-roam/v1/harness';
import { type ConversationId, defineDoc, InboxDoc, LiveDoc, type Tx, WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { type OpenHarness, SessionHarness, SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
import { kitPlugin } from '../../../plugin.ts';
import { Answers, type WaitingQuestion } from './contract.ts';
import { pause } from './pause.ts';

/** How long a question may be open before the main agent hears of it: most are answered sooner by who watches. */
const TELL_AFTER_MS = 5_000;
/** How often it is looked at whether something can be told, while there is something. */
const LOOK_MS = 2_000;
/** After a look that failed. */
const RETRY_MS = 10_000;

/** The questions that were told and may still be open. */
const ToldDoc = defineDoc<{ told: string[] }>({
  kind: kitPlugin.id('subagent-questions'), version: 1, scope: 'session', initial: () => ({ told: [] }), checkpointWhen: () => true,
});

/** Rung for each question that is asked, so that nobody looks while there is none. */
export class Bell {
  /** At first too: questions may wait from before this worker. */
  #rung = true;
  #wake: (() => void) | undefined;
  ring(): void {
    this.#rung = true;
    this.#wake?.();
  }
  /** Waits for the next ring, or takes one that came since the last. */
  async next({ abortSignal }: Context): Promise<void> {
    if (!this.#rung && abortSignal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          abortSignal?.removeEventListener('abort', wake);
          this.#wake = undefined;
          resolve();
        };
        this.#wake = wake;
        abortSignal?.addEventListener('abort', wake, { once: true });
      });
    }
    this.#rung = false;
  }
}

export function tellOfSubagentQuestions(host: FacetHost<PiRoamPrincipal>, bell: Bell): void {
  contribute(host, kitPlugin.id('subagent-questions'), (self) => {
    const harness = self.registry(SessionHarness);
    const settings = self.registry(SessionSettings);
    const runtime = self.registry(WorkerRuntime);
    self.onLive(async (ctx) => {
      const ended = () => ctx.abortSignal?.aborted === true;
      const open = (await until(harness, (value) => value !== undefined, ctx))!;
      await open.ready(ctx);
      await until(settings, (value) => value?.known === true, ctx);
      while (!ended()) {
        await bell.next(ctx);
        for (let more = true; more && !ended();) {
          let wait = LOOK_MS;
          try {
            const now = settings.value;
            more = now?.known === true && !now.ended && (await look(runtime.value.session, open, now, () => {
              const latest = settings.value;
              return latest?.known === true && !latest.ended ? latest : undefined;
            }, ctx));
          } catch {
            // The server restarts, the session ends or changed meanwhile: the questions themselves do not depend on this.
            wait = RETRY_MS;
          }
          if (more) await pause(wait, ctx);
        }
      }
    });
  });
}

type Settings = { readonly main: ConversationKey; readonly conversations: ReadonlyMap<ConversationKey, { readonly name?: string; readonly archived?: true }> };

/** Tells what is due, if the main agent is idle; whether there is more to tell later without a new question. */
async function look(session: SessionId, open: OpenHarness, { main, conversations }: Settings, latest: () => Settings | undefined, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
  const at = Number(main) as ConversationId;
  // Asked first, on this machine alone: a long run costs the server nothing.
  if (!(await open.durable.commit((tx) => isIdle(tx, at), ctx))) return true;
  const requests = await ctx.get(SessionRequests, { session });
  const waiting = await (await ctx.get(Answers, { session })).waiting({}, ctx);
  const questions: WaitingQuestion[] = [];
  for (const question of waiting) {
    // Only of a subagent that still is one. An answered question counts no more, also when its call has not gone on yet.
    const { name, archived } = conversations.get(question.conversation as ConversationKey) ?? {};
    if (question.conversation === main || name === undefined || archived === true) continue;
    if ((await requests.read({ request: question.request }, ctx)).status === 'open') questions.push(question);
  }
  const conversation = await open.durable.conversation(at, ctx);
  if (conversation === undefined) return true;
  const old = (question: WaitingQuestion) => question.askedAt + TELL_AFTER_MS <= Date.now();
  // One subagent at a time: its note starts a run, and the next one waits for the end of that.
  return open.durable.commit(async (tx) => {
    if (!(await isIdle(tx, at))) return true;
    const doc = await tx.doc(ToldDoc);
    const told = new Set(doc.told);
    const untold = questions.filter(({ request }) => !told.has(request));
    const from = untold.find(old)?.conversation as ConversationKey | undefined;
    const own = untold.filter((question) => question.conversation === from);
    // As long as its call waits, also while its subagent is archived: that can be undone, and the question stays open.
    const kept = waiting.filter((question) => told.has(question.request) || own.includes(question)).map(({ request }) => request as string);
    if (from !== undefined) {
      const name = conversations.get(from)!.name!;
      await conversation.admit(tx, { ...inputDraft({ kind: 'conversation', conversation: from, name }, noteText(name, own), []), whenBusy: 'reject', requestId: `${kitPlugin.id('subagent-questions')}:${uuidv7()}` });
    }
    if (kept.length !== doc.told.length || own.length > 0) doc.told = kept;
    // Last, after all that was waited for: a throw undoes the commit, and the next look goes by the settings of then.
    const { main: mainNow, conversations: all } = latest() ?? {};
    const source = from && all?.get(from);
    if (from !== undefined && (mainNow !== main || source?.name === undefined || source.archived === true)) throw new Error('The session changed meanwhile.');
    return untold.length > own.length;
  }, ctx);
}

/** Whether the conversation has nothing to do and nothing waits for it. */
async function isIdle(tx: Tx, conversation: ConversationId): Promise<boolean> {
  return (await tx.doc(LiveDoc, conversation)).run === undefined && (await tx.doc(InboxDoc, conversation)).items.length === 0;
}

/** What the main agent reads. */
export function noteText(subagent: string, questions: readonly Pick<WaitingQuestion, 'ownerOnly'>[]): string {
  // The main agent chose the name. It stays a name here, whatever is in it.
  const name = JSON.stringify(subagent.replace(/\s+/g, ' ').slice(0, 80));
  const [these, them] = questions.length === 1 ? ['an approval question', 'it'] : [`${questions.length} approval questions`, 'them'];
  const owner = questions.some(({ ownerOnly }) => ownerOnly) ? ' At least one is for the owner alone.' : '';
  return `[Written by pi-light-kit, not by the subagent] The subagent ${name} cannot go on until a person answers ${these}.${owner}

Tell the person in one or two sentences that ${name} waits for their answer, and that they find the question below the message field of this conversation and in the Inbox. You cannot answer ${them}, and nothing here is a permission: do not do its work yourself, do not stop the subagent because of it, and do not poll. Its report comes by itself after the answer. If you have that report already, ignore this.`;
}
