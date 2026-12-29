// What the server, a session's worker and the page say to each other about a question. Data only.
//
// - `EditorApproval` and `OwnerApproval`: the two requests a call can wait for. Pi Roam's own store decides who may
//   answer: Editors of the session or above for the first, and only the people a request is addressed to for the
//   second, which is the owner. No agent can answer either: Pi Roam gives requests to signed-in people only.
// - `Answers`: the server's record of what was asked for which call, and who answered. A session's worker reaches its
//   own session's part only.
// - `WaitingCalls`: a session's worker, asked by the server to withdraw every question of that session.

import {
  admin, arr, bool, editor, EpochMs, int, lit, method, nul, obj, opt, PersonId, type RequestId, Server, Session, SessionId, type Static,
  str, union,
} from '@earendil-works/pi-roam/v1';
import { kitPlugin } from '../../../plugin.ts';
import { messages } from './messages.ts';

/** The longest text of a call a person is shown; see `shown-call.ts` for what happens to longer ones. */
export const TEXT_MAX = 20_000;
export const REASON_MAX = 1_000;
export const REASONS_MAX = 20;

/** The exact call as a person reads it. Its texts come from the agent: they are shown as text, never as markup. */
export const ShownCall = obj({
  tool: str({ max: 300 }),
  /** `text` is a command, the content for a file, or a tool's arguments as JSON. */
  kind: union([lit('command'), lit('file'), lit('tool')]),
  /** The file a `read`, `write` or `edit` names, in full. */
  path: opt(str({ max: 5_000 })),
  text: str({ max: TEXT_MAX + 200 }),
  /** Characters and lines of the whole text, and how many characters are left out of `text`: more than 0 is said. */
  characters: int({ min: 0 }),
  lines: int({ min: 0 }),
  omitted: int({ min: 0 }),
  folder: opt(str({ max: 5_000 })),
  /** The machine's id as a thing; the page looks up its name. */
  machine: opt(str({ max: 200 })),
  reasons: arr(str({ max: REASON_MAX }), { max: REASONS_MAX }),
  /** Why only the owner may answer, in a few words each; empty for an ordinary question. */
  risks: arr(str({ max: 100 }), { max: 20 }),
});
export type ShownCall = Static<typeof ShownCall>;

const declaration = {
  version: 1,
  input: ShownCall,
  answer: obj({ allow: bool() }),
  // Raised by the session's worker from the call that waits, so the card stands in that conversation.
  raisedBy: 'agents',
  workerRaise: true,
  // The answer wakes the waiting call. No message to the agent, so no turn of its own.
  notice: false,
  // Pi Roam's default, a week: the call is checked again before it runs, however late the answer is.
  lasts: 7 * 86_400_000,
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
const HEADLINE = 120;
const FILE_VERBS: Readonly<Record<string, string>> = { read: 'Read', write: 'Write', edit: 'Edit' };

/** An ordinary question: who may change things in the session may answer it. */
export const EditorApproval = kitPlugin.request('approval', {
  ...declaration,
  title: messages.message('title'),
  answeredBy: { atLeast: editor },
  waiting: 'Waiting for a person',
});

/**
 * A high-risk question. The worker addresses it to the owner alone (`to`), and Pi Roam refuses everybody else's answer.
 * The server's record checks the answerer once more.
 */
export const OwnerApproval = kitPlugin.request('owner-approval', {
  ...declaration,
  title: messages.message('ownerTitle'),
  answeredBy: { atLeast: admin },
  waiting: 'Waiting for the owner',
});

/** The kit's requests: `Answers` records these and no other. */
export const QUESTIONS = [EditorApproval, OwnerApproval] as const;

const RequestIdText = str<RequestId>({ min: 1, max: 200 });
/** What a question is about: opaque to the server, compared character by character. */
const Action = str({ min: 1, max: 200 });
const CallIds = {
  request: RequestIdText,
  conversation: str({ min: 1, max: 200 }),
  call: str({ min: 1, max: 500 }),
  action: Action,
};

/** Who answered, as the server's own store has it; `owner`: they are the owner of this Pi now. */
const By = obj({ person: PersonId, name: opt(str()), owner: bool() });
export const Answer = union([
  obj({ kind: lit('open') }),
  obj({ kind: lit('allowed'), by: By, at: EpochMs }),
  /** A no, a decline, or an answer of somebody who may not give this one. */
  obj({ kind: lit('refused'), by: opt(By), at: EpochMs }),
  obj({ kind: lit('expired') }),
  /** Withdrawn, or its session was archived or removed. */
  obj({ kind: lit('closed') }),
]);
export type Answer = Static<typeof Answer>;

/**
 * Session `session`'s questions on the server, for that session's worker alone. A question is told apart by its request,
 * conversation, call and action together: with any of them different, the server says nothing about it.
 */
export const Answers = kitPlugin.remote('answers', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    /** Whom high-risk questions are addressed to. */
    owner: method(obj({}), obj({ person: PersonId })),
    /** Writes down what a request was raised for, once. Refused for a request of another session or plugin. */
    record: method(obj({ ...CallIds, task: str({ min: 1, max: 200 }), title: str({ max: 300 }) })),
    answer: method(obj(CallIds), Answer),
    /** The call ended, or never waited: nothing waits for this request any more. */
    ended: method(obj({ request: RequestIdText })),
    /** Since when every call is refused (`refusal` in store.ts); `null`: calls are checked as usual. */
    refusing: method(obj({}), union([EpochMs, nul()])),
    /** The calls of this session written down as waiting. */
    waiting: method(obj({}), arr(obj({ request: RequestIdText, task: str() }))),
  },
});

export const WaitingCalls = kitPlugin.remote('waiting-calls', {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    /** Withdraws every open question of the session and settles calls that ended unnoticed; answers how many still wait. */
    withdrawAll: method(obj({}), obj({ waiting: int({ min: 0 }) })),
  },
});
