// Every question of the kit in this Pi, by request: which session, conversation and call it was raised for, what it is
// about (`action`, `card`), and whether its call still waits. Pi Roam's own store keeps the answer and what was asked;
// here is only a short title. And the switch that refuses every call.
//
// Only what still waits is ever searched. The others stay 30 days, so that a call that ended gets no answer again.
import {
  and, arr, bool, EpochMs, epochNow, eq, type FacetHost, forbidden, int, lt, method, nul, obj, opt, type PiRoamPrincipal, query, type RequestId,
  SessionId, type Static, str, union,
} from '@earendil-works/pi-roam/v1';
import { kitPlugin } from '../../../plugin.ts';

const RequestIdText = str<RequestId>();

const asked = {
  request: RequestIdText,
  session: SessionId,
  conversation: str(),
  call: str(),
  task: str(),
  action: str(),
  card: str(),
  type: str(),
  /** The call in a few words, for the list of waiting calls. */
  title: str(),
};
const kept = {
  ...asked,
  askedAt: EpochMs,
  /** Its call has not ended, as far as its session said. */
  waiting: bool(),
  /** When it ended; `0` before. */
  endedAt: EpochMs,
  /** Its session was archived since: no yes counts any more. */
  archived: bool(),
};
const Question = obj(kept);
export type Question = Static<typeof Question>;

const KEPT_MS = 30 * 86_400_000;
const NOT_YET = 0 as EpochMs;

const Page = obj({ rows: arr(Question), next: opt(str()) });

/** Checks no caller: `server-part.ts` does. */
export const QuestionStore = kitPlugin.local('questions', {
  version: 1,
  params: {},
  members: {
    /**
     * Writes a question down once; the same again changes nothing, and another one under its request is refused. While
     * every call is refused none is added, so what waits then can only become less.
     */
    add: method(obj(asked)),
    get: method(obj({ request: RequestIdText }), union([Question, nul()])),
    /** Whether session `session` had it; its call waits no more. */
    ended: method(obj({ request: RequestIdText, session: SessionId })),
    waitingOf: method(obj({ session: SessionId }), arr(Question)),
    /** The questions of every session whose calls wait, the oldest first. */
    page: method(obj({ after: opt(str()), limit: int({ min: 1, max: 200 }) }), Page),
    /** Session `session` was archived: a yes that one of its calls did not use yet counts for nothing. */
    archived: method(obj({ session: SessionId })),
    forget: method(obj({ session: SessionId })),
    /**
     * Since when every call of every agent is refused, also the waiting ones; `null` while calls are checked as usual.
     * It outlives restarts and versions of the kit: whoever set it has to lift it.
     */
    refusing: method(obj({}), union([EpochMs, nul()])),
    /** Sets that, or lifts it. */
    refuse: method(obj({ on: bool() })),
  },
});

const Questions = kitPlugin.table('questions', {
  version: 1,
  columns: kept,
  key: ['request'],
  // A request's id grows with time, so the first two give the oldest first.
  indexes: { by_session: ['session', 'waiting', 'request'], by_waiting: ['waiting', 'request'], by_end: ['waiting', 'endedAt'] },
});

/** One row while every call is refused, none otherwise. */
const Refusal = kitPlugin.table('refusal', { version: 1, columns: { key: str(), since: EpochMs }, key: ['key'] });
const ALL = { key: 'all' };

export function serveQuestions(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(QuestionStore, (_params, self) => {
    const questions = self.table(Questions);
    const refusal = self.table(Refusal);
    return {
      add: (row, ctx) => self.tx(async (tx) => {
        if ((await tx.get(refusal, ALL)) !== undefined) throw forbidden('locbt.kit: every call is refused at the moment');
        const known = await tx.get(questions, { request: row.request });
        if (known === undefined) {
          const now = epochNow();
          tx.put(questions, { ...row, askedAt: now, waiting: true, endedAt: NOT_YET, archived: false });
          tx.deleteWhere(questions, (old) => and(eq(old.waiting, false), lt(old.endedAt, (now - KEPT_MS) as EpochMs)));
          return null;
        }
        const same = (['session', 'conversation', 'call', 'task', 'action', 'card', 'type'] as const).every((name) => known[name] === row[name]);
        if (!same) throw forbidden('locbt.kit: this request was raised for something else');
        return null;
      }, ctx),
      get: ({ request }, ctx) => self.tx(async (tx) => (await tx.get(questions, { request })) ?? null, ctx),
      ended: ({ request, session }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(questions, { request });
        if (known !== undefined && known.session === session && known.waiting) tx.update(questions, { request }, { waiting: false, endedAt: epochNow() });
        return null;
      }, ctx),
      waitingOf: ({ session }, ctx) => self.tx(async (tx) => {
        const found: Question[] = [];
        const ofSession = query(Questions).where((row) => eq(row.session, session)).where((row) => eq(row.waiting, true))
          .orderBy((row) => row.request, 'asc');
        for await (const row of tx.rows(questions, ofSession)) found.push(row);
        return found;
      }, ctx),
      page: ({ after, limit }, ctx) => self.tx(async (tx) => {
        const waiting = query(Questions).where((row) => eq(row.waiting, true)).orderBy((row) => row.request, 'asc');
        const { items, next } = await tx.page(questions, waiting, limit, after === undefined ? {} : { after });
        return { rows: [...items], ...(next === undefined ? {} : { next }) };
      }, ctx),
      archived: ({ session }, ctx) => self.tx(async (tx) => {
        tx.updateWhere(questions, (row) => and(eq(row.session, session), eq(row.waiting, true)), { archived: true });
        return null;
      }, ctx),
      forget: ({ session }, ctx) => self.tx(async (tx) => {
        tx.deleteWhere(questions, (row) => eq(row.session, session));
        return null;
      }, ctx),
      refusing: (_args, ctx) => self.tx(async (tx) => (await tx.get(refusal, ALL))?.since ?? null, ctx),
      refuse: ({ on }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(refusal, ALL);
        if (on && known === undefined) tx.put(refusal, { ...ALL, since: epochNow() });
        if (!on && known !== undefined) tx.delete(refusal, ALL);
        return null;
      }, ctx),
    };
  });
}
