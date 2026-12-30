// The server's side of `waiting-calls.mjs`: lists what waits for an answer in every session, sleeping ones too, and
// withdraws it. And it sets and lifts the switch that refuses every call. It can never allow a call. Reached only
// through the socket in Pi Roam's private data folder.
//
// Each request handles one page or one batch, so that the caller sees progress and no answer takes minutes.

import {
  type Context, type FacetHost, type JsonValue, PI_WORKSPACE, type PiRoamPrincipal, type Reference, SelectionList,
  type SessionId, until, withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import { RequestOutcomeOf, type ServerRuntime, serveSelections, type Things } from '@earendil-works/pi-roam/v1/server';
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import { kitPlugin } from '../../../plugin.ts';
import { messageOf } from '../guards/guard-scripts.ts';
import { WaitingCalls } from './contract.ts';
import { archivedSessions } from './pi-roam-store.ts';
import type { Question, QuestionStore } from './store.ts';

export const WAITING_COMMAND = 'locbt-kit-waiting-calls';

/** Every session that is not archived, in the order of their ids. */
const LiveSessions = kitPlugin.selection('live-sessions', { kinds: [SessionWorkspace], depth: 'everything', sort: [] });
export const serveLiveSessions = (host: FacetHost<PiRoamPrincipal>): void => serveSelections(host, [LiveSessions]);

const PAGE = 100;
/** A sleeping session's worker has to start first. */
const WITHDRAW_MS = 90_000;

type Needs = {
  readonly questions: Reference<typeof QuestionStore>;
  readonly things: Reference<typeof Things>;
  readonly runtime: () => Pick<ServerRuntime, 'host' | 'store'>;
};

/**
 * `{ do: 'state' }`: whether every call is refused, since when, and the number of that (`Refusing` in store.ts).
 * `{ do: 'refuse', on }`: refuses every call from now on, or checks them as usual again; answers the state.
 * `{ do: 'page', after?, limit? }`: a page of the questions whose calls wait, as far as their sessions said.
 * `{ do: 'working' }`: the sessions with an agent at work, which a waiting call counts as, whoever knows of it; and
 *   apart from them those that never reported, because their worker never ran since they were made or changed form.
 * `{ do: 'archived' }`: how many sessions are archived; `null` when that cannot be told.
 * `{ do: 'withdraw', session, refusal }`: withdraws all questions of one session and answers how many of its calls still
 *   wait. `stopped` when calls are not refused with the number `refusal` any more.
 */
export async function waitingCommand(needs: Needs, args: JsonValue | undefined, context: Context): Promise<JsonValue> {
  const { do: what, after, session, on, refusal, limit = PAGE } = (typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  switch (what) {
    case 'refuse':
      if (typeof on !== 'boolean') break;
      await needs.questions.refuse({ on }, context);
      return { refusing: await needs.questions.refusing({}, context) };
    case 'state': return { refusing: await needs.questions.refusing({}, context) };
    case 'page':
      if (after !== undefined && typeof after !== 'string') break;
      if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > PAGE) break;
      return page(needs, after, Number(limit), context);
    case 'working': return working(needs, context);
    case 'archived': return { sessions: (await archivedSessions(needs.runtime().store, context)) ?? null };
    case 'withdraw':
      if (typeof session !== 'string' || session === '' || !Number.isInteger(refusal)) break;
      return withdraw(needs, session as SessionId, Number(refusal), context);
  }
  throw new Error('locbt.kit: expected { do: "state" }, { do: "refuse", on }, { do: "page", after?, limit? }, { do: "working" }, { do: "archived" } or { do: "withdraw", session, refusal }');
}

/** A question is withdrawn before its call counts as ended, so no open one is missed here. */
async function page({ questions, things, runtime }: Needs, after: string | undefined, limit: number, context: Context): Promise<JsonValue> {
  const { rows, next } = await questions.page({ limit, ...(after === undefined ? {} : { after }) }, context);
  const open = await runtime().host.root(
    (root) => Promise.all(rows.map(async ({ request }) => {
      const held = await root.get(RequestOutcomeOf, { request });
      return (await until(held.outcome, () => true, root)).kind === 'open';
    })),
    context,
  );
  const sessions = [...new Set(rows.map((row) => row.session))];
  const archived = new Map((sessions.length === 0 ? [] : await things.archivedOf({ workspaces: sessions }, context))
    .map((place) => [place.workspace as string, place.archived]));
  // A session that was removed can run nothing any more.
  const line = (row: Question, index: number) => ({
    request: row.request, session: row.session, state: archived.get(row.session) ? 'archived' : 'live', conversation: row.conversation,
    title: row.title, askedAt: row.askedAt, open: open[index]!,
  });
  return { rows: rows.map(line).filter((row) => archived.has(row.session)), next: next ?? null };
}

/** From what each session's worker reported last, which stays when the worker sleeps. */
async function working({ runtime }: Needs, context: Context): Promise<JsonValue> {
  return runtime().host.root(async (root) => {
    const all = await root.get(SelectionList, { screen: kitPlugin.id('waiting-calls'), selection: LiveSessions.name, workspace: PI_WORKSPACE });
    // The list has a window only while it is followed.
    const watching = await all.list.watch(root);
    try {
      while (all.list.value.moreAfter) await all.more(root);
      const { rows } = all.list.value;
      return {
        sessions: rows.filter(({ summary }) => summary !== null && summary.busy !== 0).map(({ row }) => row),
        unknown: rows.filter(({ summary }) => summary === null).map(({ row }) => row),
      };
    } finally {
      await watching.stop();
    }
  }, context);
}

async function withdraw({ things, runtime }: Needs, session: SessionId, refusal: number, context: Context): Promise<JsonValue> {
  const [place] = await things.archivedOf({ workspaces: [session] }, context);
  if (place === undefined) return { waiting: 0, stopped: false };
  if (place.archived) return { waiting: null, why: 'the session is archived, so its worker cannot start: restore it first' };
  try {
    const bound = withAbortSignal(AbortSignal.timeout(WITHDRAW_MS), context);
    return await runtime().host.root(async (root) => (await root.get(WaitingCalls, { session })).withdrawAll({ refusal }, root), bound);
  } catch (error) {
    return { waiting: null, why: `its worker did not answer: ${messageOf(error)}` };
  }
}
