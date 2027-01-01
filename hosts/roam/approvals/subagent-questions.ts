// Tells the main agent that one of its subagents waits for a person's approval, so that it can say so instead of waiting
// without a word. The person sees and answers the question beside the main conversation (waiting-subagents.tsx); nothing
// here answers one, and no answer depends on this note.
//
// The note comes as a message of the subagent, in the kit's words: then it neither suspends the approved task nor passes
// for a request (../routing/authority.ts). Any message in a run ends what the owner's own words allow in it, though. So
// a note waits while the run under way belongs to such words.
//
// What was told is kept with the main conversation: a restart tells nothing twice. A note the agent has not read yet is
// taken back once its questions are settled.
import { type Context, contribute, type Ctx, type FacetHost, type PiRoamPrincipal, type RequestId, type SessionId, SessionRequests, until } from '@earendil-works/pi-roam/v1';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { type ConversationId, defineDoc, type SubmissionId, type Tx, WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { type OpenHarness, SessionHarness, SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
import { kitPlugin } from '../../../plugin.ts';
import { Answers, type WaitingQuestion } from './contract.ts';
import { pause } from './pause.ts';

/** How long a question may be open before the main agent hears of it: most are answered sooner by who watches. */
const TELL_AFTER_MS = 5_000;
/** How often open questions are looked at while there is something to tell or to take back. */
const LOOK_MS = 1_000;
/** After a look that failed. */
const RETRY_MS = 10_000;
/** More questions of one subagent are only counted. */
const NAMED_MAX = 5;

type Note = { submission: SubmissionId; requests: RequestId[] };
/** The notes of a main conversation whose questions may still be open. */
const NotesDoc = defineDoc<{ notes: Note[] }>({
  kind: kitPlugin.id('subagent-questions'), version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ notes: [] }), checkpointWhen: () => true,
});

/** Rung for each question that is asked, so that nobody looks while there is none. */
export class Bell {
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
        this.#wake = resolve;
        abortSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    this.#wake = undefined;
    this.#rung = false;
  }
}

/** `standing`: whether the run under way in this conversation belongs to words that may still allow a call. */
export function tellOfSubagentQuestions(host: FacetHost<PiRoamPrincipal>, bell: Bell, standing: (tx: Tx, conversation: ConversationId) => Promise<boolean>): void {
  contribute(host, kitPlugin.id('subagent-questions'), (self) => {
    const harness = self.registry(SessionHarness);
    const settings = self.registry(SessionSettings);
    const runtime = self.registry(WorkerRuntime);
    self.onLive(async (ctx) => {
      const open = (await until(harness, (value) => value !== undefined, ctx))!;
      await open.ready(ctx);
      const ended = () => ctx.abortSignal?.aborted === true;
      while (!ended()) {
        await bell.next(ctx);
        for (let more = true; more && !ended();) {
          let wait = LOOK_MS;
          try {
            const now = settings.value;
            more = now?.known === true && !now.ended && (await look(runtime.value.session, open, now, standing, ctx));
          } catch {
            // The server restarts, or the session ends: the questions themselves do not depend on this.
            wait = RETRY_MS;
          }
          if (more) await pause(wait, ctx);
        }
      }
    });
  });
}

type Settings = { readonly main: ConversationKey; readonly conversations: ReadonlyMap<ConversationKey, { readonly name?: string; readonly archived?: true }> };

/** Tells and takes back what is due now; whether there can be more to do without a new question. */
async function look(
  session: SessionId, open: OpenHarness, { main, conversations }: Settings, standing: (tx: Tx, conversation: ConversationId) => Promise<boolean>, ctx: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
  const requests = await ctx.get(SessionRequests, { session });
  const questions: WaitingQuestion[] = [];
  for (const question of await (await ctx.get(Answers, { session })).waiting({}, ctx)) {
    if (question.conversation === main) continue;
    // Answered, but its call has not gone on yet.
    if ((await requests.read({ request: question.request }, ctx)).status === 'open') questions.push(question);
  }
  const at = Number(main) as ConversationId;
  const isOpen = new Set(questions.map(({ request }) => request));
  const notes = await open.durable.commit(async (tx) => (await tx.doc(NotesDoc, at)).notes.map(copyOf), ctx);
  const current: Note[] = [];
  let unread = false;
  for (const note of notes) {
    const queued = (await open.durable.commit((tx) => tx.submission(note.submission), ctx))?.status === 'queued';
    if (note.requests.some((request) => isOpen.has(request))) {
      current.push(note);
      unread ||= queued;
    } else if (queued) await open.durable.abortSubmission(note.submission, ctx, at);
  }
  if (current.length < notes.length) await keep(open, at, current, ctx);

  const told = new Set(current.flatMap((note) => note.requests));
  const untold = questions.filter(({ request }) => !told.has(request));
  const due = new Set(untold.filter(({ askedAt }) => askedAt + TELL_AFTER_MS <= Date.now()).map(({ conversation }) => conversation));
  if (due.size > 0 && !(await open.durable.commit((tx) => standing(tx, at), ctx))) {
    for (const conversation of due) {
      const name = conversations.get(conversation as ConversationKey)?.name;
      // A conversation that is no subagent of this session has nobody to tell.
      if (name === undefined) continue;
      const own = untold.filter((question) => question.conversation === conversation);
      const submission = await open.submit(main, {
        text: noteText(name, own),
        // The same again after a crash between this and the record below is admitted once.
        requestId: `${kitPlugin.id('subagent-questions')}:${own[0]!.request}`,
        author: { kind: 'conversation', conversation: conversation as ConversationKey, name },
        whenBusy: 'steer',
      }, ctx);
      current.push({ submission, requests: own.map(({ request }) => request) });
      await keep(open, at, current, ctx);
      unread = true;
    }
    return unread || untold.some(({ conversation }) => !due.has(conversation));
  }
  return unread || untold.length > 0;
}

const keep = (open: OpenHarness, main: ConversationId, notes: readonly Note[], ctx: Context): Promise<void> =>
  open.durable.commit(async (tx) => {
    (await tx.doc(NotesDoc, main)).notes = [...notes];
  }, ctx);

/** What the main agent reads. The calls are the subagent's words, so they stand apart as such. */
export function noteText(name: string, questions: readonly Pick<WaitingQuestion, 'title' | 'ownerOnly'>[]): string {
  const calls = questions.slice(0, NAMED_MAX).map(({ title, ownerOnly }) => `- ${title} (${ownerOnly ? 'only the owner may answer' : 'an Editor of this session or the owner may answer'})`);
  if (questions.length > NAMED_MAX) calls.push(`- and ${questions.length - NAMED_MAX} more`);
  return `[Written by pi-light-kit, not by the subagent] The subagent "${name}" cannot go on until a person answers ${questions.length === 1 ? 'this approval question' : 'these approval questions'}:
${calls.join('\n')}

Tell the person in one or two sentences that "${name}" waits for their answer, and what it wants to do. They can answer below the message field of this conversation, or in the Inbox. You cannot answer it, and nothing here is a permission: do not make the call yourself, do not stop the subagent because of it, and do not poll. Its report comes by itself after the answer. If you have that report already, ignore this.`;
}

/** A value read through a document ends with its commit. */
const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value));
