// What the server, a session's worker and the page say to each other about a question. Data only.
//
// - `EditorApproval` and `OwnerApproval`: the two requests a call can wait for. Pi Roam's own store decides who may
//   answer: Editors of the session or above for the first, and only the people a request is addressed to for the
//   second, which is the owner. No agent can answer either: Pi Roam gives requests to signed-in people only.
// - `Answers`: the server's record of what was asked for which call, and who answered. A session's worker reaches its
//   own session's part only.
// - `SessionAllowances`: what people allowed for a whole session, for the page. No worker reaches it.
// - `AutomaticApprovals`: the switch that lets everything run that would ask, for the page. No worker reaches it.
// - `WaitingCalls`: a session's worker, asked by the server to withdraw every question of that session.

import {
  admin, arr, bool, editor, EpochMs, int, lit, method, nul, obj, opt, PersonId, type RequestId, Server, Session, SessionId, type Static,
  str, union,
} from '@earendil-works/pi-roam/v1';
import { kitPlugin } from '../../../plugin.ts';
import { onlyUnclear } from '../guards/rules/unclear.ts';
import { messages } from './messages.ts';

/** How long all texts of a call together may be: nobody is asked about a longer one. */
export const TEXT_MAX = 20_000;
export const REASON_MAX = 1_000;
export const REASONS_MAX = 20;
export const PLUGINS_MAX = 100;
/** How much may be allowed in one session at the same time: so many the list, the card and every check can see whole. */
export const ALLOWED_MAX = 100;

const Covering = {
  key: str({ min: 1, max: 100 }),
  /** Compared character by character, and shown to nobody. */
  kinds: arr(str({ max: TEXT_MAX }), { max: 100 }),
  /** Only the owner may allow it, and it holds only while they are the owner. */
  ownerOnly: opt(bool()),
};

/**
 * What "Allow in this session" would cover: later calls with the same `key`, that ask for no other kinds of reasons. For
 * a command `key` stands for all of it: its text and options, folder and machine. For files it stands for the machine
 * and whether they are read or changed, and `files` says which.
 */
export const Cover = obj({
  ...Covering,
  /** All files in this folder and below, by their real place. */
  files: opt(obj({ folder: str({ min: 2, max: TEXT_MAX }), changes: bool() })),
});
export type Cover = Static<typeof Cover>;

/**
 * A call that asks a question which may be allowed for a whole session, for the comparison with that; `file`: where the path of a file tool leads, and
 * `top`: the highest folder above it that may be allowed now. Without a `top` nothing covers the file.
 */
export const CoveredCall = obj({ ...Covering, file: opt(str({ max: TEXT_MAX })), top: opt(str({ max: TEXT_MAX })) });
export type CoveredCall = Static<typeof CoveredCall>;

export const covers = ({ key, kinds, files, ownerOnly }: Cover, call: CoveredCall): boolean =>
  key === call.key && (ownerOnly === true || call.ownerOnly !== true) && call.kinds.length > 0 && call.kinds.every((kind) => kinds.includes(kind))
  && (files === undefined ? call.file === undefined
    : call.file?.startsWith(`${files.folder}/`) === true && call.top !== undefined && `${files.folder}/`.startsWith(`${call.top}/`));

/**
 * The whole call as a person reads it. Its texts come from the agent: they are shown as text, never as markup, and with
 * `visible` of shown-call.ts applied to all of them.
 */
export const ShownCall = obj({
  tool: str({ max: 300 }),
  /** `text` is a command, the content for a file, or a tool's arguments as JSON. */
  kind: union([lit('command'), lit('file'), lit('tool')]),
  /** The file a `read`, `write` or `edit` names, in full. */
  path: opt(str({ max: TEXT_MAX })),
  /** Where that leads with links followed, when it is another place. */
  target: opt(str({ max: TEXT_MAX })),
  /** The other arguments, each apart from the text: an agent cannot write one that is none. */
  options: arr(obj({ name: str({ max: TEXT_MAX }), value: str({ max: TEXT_MAX }) }), { max: 100 }),
  text: str({ max: TEXT_MAX }),
  characters: int({ min: 0 }),
  lines: int({ min: 0 }),
  folder: opt(str({ max: TEXT_MAX })),
  /** The machine's id as a thing; the page looks up its name. */
  machine: opt(str({ max: 200 })),
  /** What the ids in its arguments stand for. */
  things: arr(obj({ id: str({ max: 200 }), kind: str({ max: 200 }), name: str({ max: TEXT_MAX }) }), { max: 20 }),
  /** The plugins and sources whose code it would run, each with what is known of it; `unfixed`: nobody knows yet which version. */
  plugins: arr(obj({ name: str({ max: TEXT_MAX }), where: str({ max: TEXT_MAX }), says: str({ max: TEXT_MAX }), unfixed: bool() }), { max: PLUGINS_MAX }),
  reasons: arr(str({ max: REASON_MAX }), { max: REASONS_MAX }),
  /** Why only the owner may answer, in a few words each; empty for an ordinary question. */
  risks: arr(str({ max: 100 }), { max: 20 }),
  /** What the person may allow for the whole session instead of once. With `risks` only as `offersSession` says. */
  cover: opt(Cover),
  /** Stands for all of the above (`cardDigest`). An answer names it, and the server accepts it only for this very card. */
  digest: str({ min: 1, max: 100 }),
});
export type ShownCall = Static<typeof ShownCall>;

/**
 * Whether a card may offer "Allow in this session": for an ordinary question, and to the owner alone for exactly one
 * command that is high-risk only because nobody can tell what it does.
 */
export const offersSession = ({ cover, risks, kind }: { readonly cover?: Cover | undefined; readonly risks: readonly string[]; readonly kind: ShownCall['kind'] }): boolean => cover !== undefined
  && (risks.length === 0 ? cover.ownerOnly !== true : cover.ownerOnly === true && onlyUnclear(risks) && kind === 'command' && cover.files === undefined);

/** How long a question waits for its answer: a day, because the session's worker keeps running for it. The call is checked again before it runs, however late the answer is. */
export const LASTS_MS = 86_400_000;

/** `card`: the `digest` of what the person was shown. `session`: a yes for all that the card's `cover` says. */
export const Verdict = obj({ allow: bool(), card: str({ max: 100 }), session: opt(bool()) });
export type Verdict = Static<typeof Verdict>;

const declaration = {
  version: 1,
  input: ShownCall,
  answer: Verdict,
  // Raised by the session's worker from the call that waits, so the card stands in that conversation.
  raisedBy: 'agents',
  workerRaise: true,
  // The answer wakes the waiting call. No message to the agent, so no turn of its own.
  notice: false,
  lasts: LASTS_MS,
  describe: (call: ShownCall) => headline(call),
} as const;

/** One line that names the call: the Inbox's row and the card's heading. */
export function headline({ kind, tool, path, text }: ShownCall): string {
  const line = kind === 'command' ? text : kind === 'file' ? (path ?? '') : tool;
  const first = line.trimStart().split('\n', 1)[0]!.trim();
  const cut = [...first].slice(0, HEADLINE).join('');
  const more = cut.length < line.trim().length ? ' …' : '';
  return `${kind === 'command' ? 'Run' : kind === 'file' ? FILE_VERBS[tool] ?? tool : 'Use'}: ${cut}${more}`;
}
const HEADLINE = 100;
const FILE_VERBS: Readonly<Record<string, string>> = { read: 'Read', write: 'Write', edit: 'Edit' };

/** The two requests; `validateAnswer` is the server's (server-part.ts). */
export const approvalRequests = (validateAnswer?: (card: ShownCall, answer: Verdict) => void) => {
  const checked = { ...declaration, ...(validateAnswer === undefined ? {} : { validateAnswer }) };
  return {
    /** An ordinary question: who may change things in the session may answer it. */
    editor: kitPlugin.request('approval', {
      ...checked,
      title: messages.message('title'),
      answeredBy: { atLeast: editor },
      waiting: 'Waiting for a person',
    }),
    /**
     * A high-risk question. The worker addresses it to the owner alone (`to`), and Pi Roam refuses everybody else's
     * answer. The server's record checks the answerer once more.
     */
    owner: kitPlugin.request('owner-approval', {
      ...checked,
      title: messages.message('ownerTitle'),
      answeredBy: { atLeast: admin },
      waiting: 'Waiting for the owner',
    }),
  };
};
export const { editor: EditorApproval, owner: OwnerApproval } = approvalRequests();

/** The names of the kit's requests: `Answers` records these and no other. */
export const QUESTIONS: ReadonlySet<string> = new Set([EditorApproval.name, OwnerApproval.name]);

const RequestIdText = str<RequestId>({ min: 1, max: 200 });
const CallIds = {
  request: RequestIdText,
  conversation: str({ min: 1, max: 200 }),
  call: str({ min: 1, max: 500 }),
  /** The task of the call in its session: the one run of it that asks. */
  task: str({ min: 1, max: 200 }),
  /** What a question is about: opaque to the server, compared character by character. */
  action: str({ min: 1, max: 200 }),
  /** The `digest` of the card that was to be shown. */
  card: str({ min: 1, max: 100 }),
};

/** Who answered, as the server's own store has it; `owner`: they are the owner of this Pi now. */
const By = obj({ person: PersonId, name: opt(str()), owner: bool() });
export const Answer = union([
  obj({ kind: lit('open') }),
  /** `session`: for the whole session, and still so. */
  obj({ kind: lit('allowed'), by: By, at: EpochMs, session: bool() }),
  /** A no, a decline, or an answer of somebody who may not give this one. */
  obj({ kind: lit('refused'), by: opt(By), at: EpochMs }),
  obj({ kind: lit('expired') }),
  /** Withdrawn, or its session was archived or removed. */
  obj({ kind: lit('closed') }),
  /** A yes that no longer counts, and why. */
  obj({ kind: lit('void'), why: str() }),
]);
export type Answer = Static<typeof Answer>;

/**
 * Every call is refused `since` then. `number` goes up by one each time that is switched on and never down, so whoever
 * sees the same number twice knows that calls were refused all the time between.
 */
export const Refusing = union([obj({ since: EpochMs, number: int({ min: 1 }) }), nul()]);

/** A call that waits, as its session's worker learns of it. */
export const WaitingQuestion = obj({ request: RequestIdText, task: str(), conversation: str(), ownerOnly: bool(), askedAt: EpochMs });
export type WaitingQuestion = Static<typeof WaitingQuestion>;

/**
 * Session `session`'s questions on the server, for that session's worker alone. A question is told apart by its request,
 * conversation, call, task, action and card together: with any of them different, the server says nothing about it.
 *
 * All plugins in a worker speak for its session, so the server cannot tell the kit from another one there: they are code
 * the owner installed, and trusted.
 */
export const Answers = kitPlugin.remote('answers', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    /** Whom high-risk questions are addressed to. */
    owner: method(obj({}), obj({ person: PersonId })),
    /** Writes down what a request was raised for, once. Refused for a request of another session, and while every call is refused. */
    record: method(obj({
      ...CallIds,
      title: str({ max: 200 }),
      /** The card itself, when it offers to allow something for the whole session. */
      shown: opt(ShownCall),
    })),
    /**
     * Refused once the call ended, and while every call is refused. `mayLast`: what the card offered for the whole session
     * may still be allowed; without it a yes for the session counts for nothing.
     */
    answer: method(obj({ ...CallIds, mayLast: opt(bool()) }), Answer),
    /**
     * Who allowed what covers this call for the whole session, as it is now, with the request they answered; `null` when
     * nobody did. With `request` only that very yes counts. This only reads: such a yes comes from a person's answer alone.
     */
    covered: method(
      obj({ call: CoveredCall, request: opt(RequestIdText) }),
      union([obj({ request: RequestIdText, by: str(), at: EpochMs, folder: opt(str()) }), nul()]),
    ),
    /** The call ended, or never waited: nothing waits for this request any more. */
    ended: method(obj({ request: RequestIdText })),
    /** Whether `person` is the owner, and nothing was archived since they said something at `at`: then a session goes on with it. */
    ownerSaid: method(obj({ person: PersonId, at: EpochMs }), bool()),
    refusing: method(obj({}), Refusing),
    /** Whether calls that would ask run without a question in this session now. */
    automatic: method(obj({}), bool()),
    /** The calls of this session written down as waiting. */
    waiting: method(obj({}), arr(WaitingQuestion)),
  },
});

/** Something a person allowed for the whole session. */
export const Allowance = obj({ request: RequestIdText, title: str(), cover: Cover, by: str(), at: EpochMs });
export type Allowance = Static<typeof Allowance>;

/**
 * What is allowed in session `session` until somebody takes it back: for everybody who is in the session. Who may answer
 * its ordinary questions may take back each of them.
 */
export const SessionAllowances = kitPlugin.remote('session-allowances', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { allowed: arr(Allowance) },
  methods: {
    takeBack: method(obj({ request: RequestIdText })),
    /** Ends what no longer holds: nothing tells the server of an archive. For everybody who sees the list. */
    look: method(obj({})),
  },
  ticks: { answer: { gives: ['takeBack'] } },
});

/**
 * "Approve automatically" as it is set for session `session` and for every session: for everybody who is in the session.
 * Only an owner can switch it.
 */
export const AutomaticApprovals = kitPlugin.remote('automatic-approvals', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  state: { here: bool(), everywhere: bool() },
  methods: {
    set: method(obj({ everywhere: bool(), on: bool() })),
    /** Whether somebody other than the owner can send messages here: then it does not count. */
    others: method(obj({}), bool()),
  },
  ticks: { switch: { gives: ['set'] } },
});

export const WaitingCalls = kitPlugin.remote('waiting-calls', {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    /**
     * Withdraws every open question of the session and settles calls that ended unnoticed; answers how many still wait.
     * Only while calls are refused with the number `refusal`: `stopped` when they were allowed since, because questions
     * asked then are for people.
     */
    withdrawAll: method(obj({ refusal: int({ min: 1 }) }), obj({ waiting: int({ min: 0 }), stopped: bool() })),
  },
});
