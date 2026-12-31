// What the owner's own words allow, read from what Pi Roam stored and never from what the agent says about it.
//
// - A request is an input of this very conversation that a person typed. Its entry's kind and author, both written by
//   Pi Roam, tell it from a subagent's report, another session's or a plugin's message, and a widget that speaks for a
//   person. Text that looks like a sender block changes nothing.
// - The approved task is what a person asked to have done, one per conversation. A newer input suspends it until the
//   agent routes that one, and routing with `keep` resumes it. Only the same person's message can.
// - A permission for one high-risk call comes from the words of that task's request, or from an answer to a question. It
//   holds once and until the next message, and is looked up before the question it saves and again before the call.
//
// Every function here reads and writes inside one commit, so nothing can come between.
import { INPUT_ENTRY, inputAuthor, inputChat, inputMentions, saidParts } from '@earendil-works/pi-roam/v1/harness';
import { type ConversationId, defineDoc, type EntryId, type EntryRecord, InboxDoc, LiveDoc, type SubmissionId, type SubmissionRecord, type Tx } from '@earendil-works/pi-roam/v1/worker';
import { checkRoute, type HumanRequest, taskAfterRoute, type TaskRoute } from '../../../core/routing/policy.ts';
import { kitPlugin } from '../../../plugin.ts';

/** An implementation a person asked for. */
type Task = {
  /** The input it belongs to now: the request itself, or a later message of the same person that left it running. */
  readonly entry: EntryId;
  readonly submission: SubmissionId;
  readonly person: string;
  readonly scope: string;
  /**
   * When the request was accepted, if prompt templates were off then: without it the words count for no high-risk call.
   * A task that a later message left running never has it: whether such a call is still wanted is no question for code.
   */
  readonly acceptedAt?: number;
  /** A high-risk call ran on these words. */
  readonly used?: true;
};

type Routing = { task?: Task; /** The answers a high-risk call ran on. */ usedAnswers: string[] };
const RoutingDoc = defineDoc<Routing>({
  kind: kitPlugin.id('routing'), version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ usedAnswers: [] }), checkpointWhen: () => true,
});

type Accepted = { items: { submission: SubmissionId; at: number }[] };
/** The typed messages that were accepted while prompt templates were off. */
const AcceptedDoc = defineDoc<Accepted>({
  kind: kitPlugin.id('typed-messages'), version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ items: [] }), checkpointWhen: () => true,
});
const ACCEPTED_MAX = 50;
const ANSWERS_MAX = 100;
const PAGE = 100;

/** The entry of a question's answer, as Pi Roam delivers it, and the request ID it does that under. */
const REPLY_ENTRY = 'pi.things.reply';
const deliveredAs = (request: string) => `settled:${request}`;

/** Whether an input may stop or replace the task: a person's, another session's or a plugin's. */
const suspends = (entry: { readonly kind: string; readonly data?: unknown } | undefined): boolean =>
  ['person', 'agent', 'plugin'].includes(inputAuthor(entry)?.kind ?? '');

/** Who typed an input in the chat. Pi Roam marks those with the person; server code that speaks for one gets another mark. */
function typist(entry: EntryRecord | undefined, submission: SubmissionRecord | undefined): string | undefined {
  const author = entry?.kind === INPUT_ENTRY ? inputAuthor(entry) : undefined;
  return author?.kind === 'person' && submission?.requestId?.startsWith(`sessions:${author.person}:`) ? author.person : undefined;
}

function wordsOf(entry: EntryRecord): string {
  const [message] = entry.model ?? [];
  const parts = message?.role !== 'user' || typeof message.content === 'string' ? [] : saidParts(message.content, entry);
  return parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

const wasStopped = (submission: SubmissionRecord | undefined) => submission === undefined || (submission.status === 'unanswered' && submission.reason === 'aborted');

type RunInput = { readonly entry: EntryRecord; readonly submission: SubmissionRecord };
type Now = {
  /** The inputs of the run under way, the oldest first. */
  readonly inputs: readonly RunInput[];
  /** The newest input that suspends what came before it. */
  readonly newest: EntryRecord | undefined;
  /** The conversation's own entries after that one, the newest first. */
  readonly since: readonly EntryRecord[];
  /** Such inputs that still wait: whether one comes into this run, and whether there is one at all. */
  readonly steered: boolean;
  readonly waiting: boolean;
};

async function nowIn(tx: Tx, conversation: ConversationId): Promise<Now> {
  const live = await tx.doc(LiveDoc, conversation);
  const inbox = await tx.doc(InboxDoc, conversation);
  const inputs: RunInput[] = [];
  for (const id of live.run?.inputs ?? []) {
    const submission = await tx.submission(id);
    const entry = submission?.entry === undefined ? undefined : await tx.entry(submission.entry);
    if (entry !== undefined) inputs.push({ entry, submission: submission! });
  }
  inputs.sort((a, b) => a.entry.id - b.entry.id);
  const queued = inbox.items.filter((item) => item.mode !== 'write' && suspends(item.entry as { kind: string } | undefined));
  const { newest, since } = await newestOf(tx, conversation);
  return { inputs, newest, since, steered: queued.some(({ mode }) => mode === 'steer'), waiting: queued.length > 0 };
}

/** The newest input that suspends what came before it, however long ago, and the entries after it. */
async function newestOf(tx: Tx, conversation: ConversationId): Promise<Pick<Now, 'newest' | 'since'>> {
  const since: EntryRecord[] = [];
  let cursor: Awaited<ReturnType<Tx['scanEntries']>>['next'];
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: 'descending' }, PAGE, cursor);
    for (const entry of page.items) {
      // What a fork took over from its parent was said there.
      if (entry.conversationId !== conversation) return { newest: undefined, since };
      if (suspends(entry)) return { newest: entry, since };
      since.push(entry);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return { newest: undefined, since };
}

/** The request of the run under way: its newest input, when a person typed it here. */
function requestIn({ inputs, newest }: Now): (RunInput & { readonly person: string }) | undefined {
  const found = inputs.find(({ entry }) => entry.id === newest?.id);
  const person = typist(found?.entry, found?.submission);
  return found === undefined || person === undefined ? undefined : { ...found, person };
}

const isMain = async (tx: Tx, conversation: ConversationId) => (await tx.conversation(conversation))?.owner === undefined;

/** The task while it is active: nothing suspended it, and nobody stopped the work it belongs to. */
async function activeTask(tx: Tx, conversation: ConversationId, now: Now): Promise<Task | undefined> {
  const { task } = await tx.doc(RoutingDoc, conversation);
  if (task === undefined || task.entry !== now.newest?.id || wasStopped(await tx.submission(task.submission))) return undefined;
  return copyOf(task);
}

/** What the agent of a main conversation learns before a request; `undefined` for a subagent. */
export async function standingIn(tx: Tx, conversation: ConversationId): Promise<{ readonly request?: HumanRequest; readonly task?: string } | undefined> {
  if (!(await isMain(tx, conversation))) return undefined;
  const now = await nowIn(tx, conversation);
  const request = requestIn(now);
  if (request !== undefined) return { request: { id: String(request.entry.id), text: wordsOf(request.entry) } };
  const task = await activeTask(tx, conversation, now);
  // In a run with a message that is nobody's request the task is suspended, whatever it says.
  return task === undefined ? {} : { task: task.scope };
}

/** Records a route, or throws. */
export async function routeIn(tx: Tx, conversation: ConversationId, route: TaskRoute, keep: boolean | undefined): Promise<void> {
  const now = await nowIn(tx, conversation);
  const request = (await isMain(tx, conversation)) && !now.steered ? requestIn(now) : undefined;
  checkRoute(request && { id: String(request.entry.id), text: wordsOf(request.entry) }, route);
  const { entry, submission, person } = request!;
  const doc = await tx.doc(RoutingDoc, conversation);
  const under = { entry: entry.id, submission: submission.id, person };
  const acceptedAt = (await tx.doc(AcceptedDoc, conversation)).items.find((item) => item.submission === submission.id)?.at;
  const next: Task = { ...under, scope: route.scope, ...(acceptedAt === undefined ? {} : { acceptedAt }) };
  const before = doc.task === undefined || doc.task.person !== person || wasStopped(await tx.submission(doc.task.submission)) ? undefined : { ...under, scope: doc.task.scope };
  const task = taskAfterRoute(route.intent, keep, before, next);
  if (task === undefined) delete doc.task;
  else doc.task = task;
}

/** Keeps that a message a person typed was accepted at `at`, while prompt templates were off. */
export async function acceptedIn(tx: Tx, id: SubmissionId, at: number): Promise<void> {
  const submission = await tx.submission(id);
  if (submission?.type !== 'input' || submission.requestId?.startsWith('sessions:') !== true) return;
  const doc = await tx.doc(AcceptedDoc, submission.conversationId);
  doc.items = [...copyOf(doc.items), { submission: id, at }].slice(-ACCEPTED_MAX);
}

/** Words that may allow a call, by where they are. */
export type Words =
  | { readonly kind: 'request'; readonly entry: EntryId; readonly person: string; readonly acceptedAt: number; readonly text: string }
  | { readonly kind: 'answer'; readonly request: string };

/**
 * All words that may allow a high-risk call of `conversation` now and that none ran on yet. A subagent works under the
 * words said to the main agent, and falls with them. None when more than one person or a widget has a part in the work.
 */
export async function wordsIn(tx: Tx, conversation: ConversationId): Promise<readonly Words[]> {
  const main = await mainOf(tx, conversation);
  const now = await nowIn(tx, main);
  if (now.waiting) return [];
  const { usedAnswers } = await tx.doc(RoutingDoc, main);
  const task = await activeTask(tx, main, now);
  const said = [...now.inputs.map(({ entry }) => entry), ...(now.newest === undefined ? [] : [now.newest])].filter(suspends);
  if (!said.every((entry) => inputAuthor(entry)?.kind === 'person' && entry.kind === INPUT_ENTRY && inputChat(entry) === undefined)) return [];
  if (new Set(said.map((entry) => (inputAuthor(entry) as { person: string }).person)).size > 1) return [];

  const words: Words[] = [];
  if (task?.acceptedAt !== undefined && task.used === undefined && inputMentions(now.newest).length === 0) {
    words.push({ kind: 'request', entry: task.entry, person: task.person, acceptedAt: task.acceptedAt, text: wordsOf(now.newest!) });
  }
  for (const { kind, id, data } of now.since) {
    const { request: asked, status } = (data ?? {}) as { request?: unknown; status?: unknown };
    if (kind !== REPLY_ENTRY || typeof asked !== 'string' || status !== 'resolved' || usedAnswers.includes(asked)) continue;
    const delivery = await tx.submissionByRequest(main, deliveredAs(asked));
    if (delivery?.entry === id && !wasStopped(delivery)) words.push({ kind: 'answer', request: asked });
  }
  return words;
}

/** Uses up `words` for one call; `false` when they allow nothing any more. */
export async function useIn(tx: Tx, conversation: ConversationId, words: Words): Promise<boolean> {
  if (!(await wordsIn(tx, conversation)).some((one) => keyOf(one) === keyOf(words))) return false;
  const doc = await tx.doc(RoutingDoc, await mainOf(tx, conversation));
  if (words.kind === 'answer') doc.usedAnswers = [...doc.usedAnswers, words.request].slice(-ANSWERS_MAX);
  else doc.task = { ...copyOf(doc.task!), used: true };
  return true;
}

const keyOf = (words: Words) => (words.kind === 'answer' ? `answer ${words.request}` : `request ${words.entry}`);

async function mainOf(tx: Tx, conversation: ConversationId): Promise<ConversationId> {
  let main = conversation;
  for (let owner = (await tx.conversation(main))?.owner; owner !== undefined; owner = (await tx.conversation(main))?.owner) main = owner.conversationId;
  return main;
}

/** A value read through a document ends with its commit. */
const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value));
