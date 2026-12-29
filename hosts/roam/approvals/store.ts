// Every question of the kit in this Pi, by request: which session, conversation and call it was raised for, what it is
// about (`action`), and whether its call still waits. Pi Roam's own store keeps the answer itself; nothing is copied.
// And the switch that refuses every call.
import {
  arr, bool, EpochMs, epochNow, eq, type FacetHost, forbidden, int, method, nul, obj, opt, type PiRoamPrincipal, query, type RequestId,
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
  type: str(),
  /** The call in a few words, for the list of waiting calls. */
  title: str(),
};
const Question = obj({ ...asked, askedAt: EpochMs, waiting: bool() });
export type Question = Static<typeof Question>;

const Page = obj({ rows: arr(Question), next: opt(str()) });

/** Checks no caller: `server-part.ts` does. */
export const QuestionStore = kitPlugin.local('questions', {
  version: 1,
  params: {},
  members: {
    /** Writes a question down once; the same again changes nothing, and another one under its request is refused. */
    add: method(obj(asked)),
    get: method(obj({ request: RequestIdText }), union([Question, nul()])),
    /** Whether session `session` had it; its call waits no more. */
    ended: method(obj({ request: RequestIdText, session: SessionId })),
    waitingOf: method(obj({ session: SessionId }), arr(Question)),
    /** All questions of every session, the oldest first; `waiting` leaves out the calls that ended. */
    page: method(obj({ waiting: bool(), after: opt(str()), limit: int({ min: 1, max: 200 }) }), Page),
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
  columns: { ...asked, askedAt: EpochMs, waiting: bool() },
  key: ['request'],
  // The store adds the key to each index, so both give the oldest first: a request's id grows with time.
  indexes: { by_session: ['session', 'waiting', 'request'], by_waiting: ['waiting', 'request'] },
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
        const known = await tx.get(questions, { request: row.request });
        if (known === undefined) {
          tx.put(questions, { ...row, askedAt: epochNow(), waiting: true });
          return null;
        }
        const same = (['session', 'conversation', 'call', 'task', 'action', 'type'] as const).every((name) => known[name] === row[name]);
        if (!same) throw forbidden('locbt.kit: this request was raised for something else');
        return null;
      }, ctx),
      get: ({ request }, ctx) => self.tx(async (tx) => (await tx.get(questions, { request })) ?? null, ctx),
      ended: ({ request, session }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(questions, { request });
        if (known !== undefined && known.session === session && known.waiting) tx.update(questions, { request }, { waiting: false });
        return null;
      }, ctx),
      waitingOf: ({ session }, ctx) => self.tx(async (tx) => {
        const found: Question[] = [];
        const ofSession = query(Questions).where((row) => eq(row.session, session)).where((row) => eq(row.waiting, true))
          .orderBy((row) => row.request, 'asc');
        for await (const row of tx.rows(questions, ofSession)) found.push(row);
        return found;
      }, ctx),
      page: ({ waiting, after, limit }, ctx) => self.tx(async (tx) => {
        const rows = waiting ? query(Questions).where((row) => eq(row.waiting, true)) : query(Questions);
        const { items, next } = await tx.page(
          questions, rows.orderBy((row) => row.request, 'asc'), limit, after === undefined ? {} : { after },
        );
        return { rows: [...items], ...(next === undefined ? {} : { next }) };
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
