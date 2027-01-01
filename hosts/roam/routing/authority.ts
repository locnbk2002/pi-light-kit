// What a person asked for, read from what Pi Roam stored and never from what the agent says about it.
//
// - A request is an input of this very conversation that a person typed. Its entry's kind and author, both written by
//   Pi Roam, tell it from a subagent's report, another session's or a plugin's message, and a widget that speaks for a
//   person. Text that looks like a sender block changes nothing.
// - The approved task is what a person asked to have done, one per conversation. A newer input suspends it until the
//   agent routes that one, and routing with `keep` resumes it. Only the same person's message can.
// - The words of a request may allow one high-risk call: of the main agent, in the run that the message started, while
//   nothing else came in. What says so is a note written when the message was accepted. The call removes the note, so
//   routing the message again brings nothing back.
//
// Every function here reads and writes inside one commit, so nothing can come between.
import { INPUT_ENTRY, inputAuthor, inputChat, inputMentions, type Location, saidParts } from '@earendil-works/pi-roam/v1/harness';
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
};

type Routing = { task?: Task };
const RoutingDoc = defineDoc<Routing>({
  kind: kitPlugin.id('routing'), version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true,
});

/** What was true when Pi Roam accepted a typed message while prompt templates were off. */
export type Note = { readonly submission: SubmissionId; readonly at: number; /** Where the session worked. */ readonly location: Location };
/** The note of the newest such message, until a call used it: an older one allows nothing any more. */
const NoteDoc = defineDoc<{ note?: Note }>({
  kind: kitPlugin.id('typed-message'), version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true,
});
const PAGE = 100;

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
  /** Whether such an input waits to come into this run. */
  readonly steered: boolean;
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
  const steered = inbox.items.some((item) => item.mode === 'steer' && suspends(item.entry as { kind: string } | undefined));
  return { inputs, newest: await newestOf(tx, conversation), steered };
}

/** The newest input that suspends what came before it, however long ago. */
async function newestOf(tx: Tx, conversation: ConversationId): Promise<EntryRecord | undefined> {
  let cursor: Awaited<ReturnType<Tx['scanEntries']>>['next'];
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: 'descending' }, PAGE, cursor);
    for (const entry of page.items) {
      // What a fork took over from its parent was said there.
      if (entry.conversationId !== conversation) return undefined;
      if (suspends(entry)) return entry;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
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
  const before = doc.task === undefined || doc.task.person !== person || wasStopped(await tx.submission(doc.task.submission)) ? undefined : { ...under, scope: doc.task.scope };
  const task = taskAfterRoute<Task>(route.intent, keep, before, { ...under, scope: route.scope });
  if (task === undefined) delete doc.task;
  else doc.task = task;
}

/** Writes `note` down, when its message is one that a person typed. */
export async function noteIn(tx: Tx, note: Note): Promise<void> {
  const submission = await tx.submission(note.submission);
  if (submission?.type !== 'input' || submission.requestId?.startsWith('sessions:') !== true) return;
  (await tx.doc(NoteDoc, submission.conversationId)).note = note;
}

/** The words that may allow a high-risk call now. */
export type Words = Note & { readonly person: string; readonly text: string };

/**
 * The words that may allow a high-risk call of `conversation` now: of a main agent, in the run that this one message
 * started, once the agent routed it as work. Nothing else came into that run or waits, whoever it is from.
 */
export async function wordsIn(tx: Tx, conversation: ConversationId): Promise<Words | undefined> {
  const { run } = await tx.doc(LiveDoc, conversation);
  const [id, ...others] = run?.inputs ?? [];
  if (id === undefined || others.length > 0 || !(await isMain(tx, conversation)) || (await tx.doc(InboxDoc, conversation)).items.length > 0) return undefined;
  const submission = await tx.submission(id);
  const entry = submission?.entry === undefined ? undefined : await tx.entry(submission.entry);
  const person = typist(entry, submission);
  if (entry === undefined || person === undefined || submission?.status !== 'placed' || run?.first !== entry.id) return undefined;
  if (inputChat(entry) !== undefined || inputMentions(entry).length > 0) return undefined;
  const { task } = await tx.doc(RoutingDoc, conversation);
  const { note } = await tx.doc(NoteDoc, conversation);
  return task?.entry === entry.id && note?.submission === id ? { ...copyOf(note), person, text: wordsOf(entry) } : undefined;
}

/**
 * The words of the typed message that started the run under way, as long as they could allow a call in it: also before
 * the agent routed them. Anything else that comes into the run ends that.
 */
export async function standingWords(tx: Tx, conversation: ConversationId): Promise<string | undefined> {
  const { run } = await tx.doc(LiveDoc, conversation);
  const [id, ...others] = run?.inputs ?? [];
  if (id === undefined || others.length > 0 || (await tx.doc(NoteDoc, conversation)).note?.submission !== id) return undefined;
  const submission = await tx.submission(id);
  const entry = submission?.status !== 'placed' || submission.entry === undefined ? undefined : await tx.entry(submission.entry);
  return entry === undefined ? undefined : wordsOf(entry);
}

/** Uses up the words of the message `submission` for one call; `false` when they allow nothing any more. */
export async function useIn(tx: Tx, conversation: ConversationId, submission: SubmissionId): Promise<boolean> {
  if ((await wordsIn(tx, conversation))?.submission !== submission) return false;
  delete (await tx.doc(NoteDoc, conversation)).note;
  return true;
}

/** A value read through a document ends with its commit. */
const copyOf = <T>(value: T): T => JSON.parse(JSON.stringify(value));
