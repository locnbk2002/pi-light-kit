// Every question of the kit in this Pi, by request: which session, conversation and call it was raised for, what it is
// about (`action`, `card`), and whether its call still waits. Pi Roam's own store keeps the answer and what was asked;
// here is only a short title. And the switch that refuses every call.
//
// And what people allowed for a whole session. Such an allowance starts as an offer, with the question whose card made
// it; a person's answer gives it, and it ends once and for all. So taking it back also outlasts another look at the
// answer. That it still holds is for `session-allowances.ts` to say.
//
// Only what still waits is ever searched. The others stay, so that a call that ended gets no answer again; the ones that
// ended more than 30 days ago go when a new question is stored.
import {
  and, arr, bool, EpochMs, epochNow, eq, type FacetHost, forbidden, int, lit, lt, method, nul, obj, opt, type PersonId, type PiRoamPrincipal,
  queries, query, type RequestId, SessionId, type Static, str, type Tx, union,
} from '@earendil-works/pi-roam/v1';
import { kitPlugin } from '../../../plugin.ts';
import { ALLOWED_MAX, Cover, Refusing } from './contract.ts';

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
};
const Question = obj(kept);
export type Question = Static<typeof Question>;

/** `offered` on a card, `given` by a person, `ended` for good. */
const allowance = {
  request: RequestIdText,
  session: SessionId,
  title: str(),
  /** A `Cover` as JSON. */
  cover: str(),
  state: str<'offered' | 'given' | 'ended'>(),
  person: str<PersonId>(),
  /** Their name when they gave it. */
  by: str(),
  at: EpochMs,
  endedAt: EpochMs,
};
const StoredAllowance = obj(allowance);
export type StoredAllowance = Static<typeof StoredAllowance>;

const KEPT_MS = 30 * 86_400_000;
const NOT_YET = 0 as EpochMs;
const NOBODY = '' as PersonId;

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
    add: method(obj({ ...asked, cover: opt(Cover) })),
    get: method(obj({ request: RequestIdText }), union([Question, nul()])),
    /** Whether session `session` had it; its call waits no more. */
    ended: method(obj({ request: RequestIdText, session: SessionId })),
    waitingOf: method(obj({ session: SessionId }), arr(Question)),
    /** The questions of every session whose calls wait, the oldest first. */
    page: method(obj({ after: opt(str()), limit: int({ min: 1, max: 200 }) }), Page),
    forget: method(obj({ session: SessionId })),
    /**
     * The person's answer to `request` gives what its card offered, unless that ended before or the session has
     * `ALLOWED_MAX` already; answers what is so now.
     */
    give: method(obj({ request: RequestIdText, person: str<PersonId>(), by: str(), at: EpochMs }), union([lit('given'), lit('ended'), lit('full')])),
    /** Whether that is given and not ended. */
    isGiven: method(obj({ request: RequestIdText, session: SessionId }), bool()),
    /** What is given in session `session` and not ended, the oldest first: now, and live. */
    givenIn: method(obj({ session: SessionId }), arr(StoredAllowance)),
    given: queries(StoredAllowance, { ofSession: obj({ session: SessionId }) }),
    endAllowance: method(obj({ request: RequestIdText, session: SessionId })),
    /**
     * Pi Roam's applies are counted, and the kit follows them while it runs. `starts`: the kit just started; when there was
     * an apply it did not see, it was off meanwhile, so everything allowed for a session ends.
     */
    applied: method(obj({ number: int(), starts: bool() })),
    /**
     * Whether every call of every agent is refused, also the waiting ones; `null` while calls are checked as usual. It
     * outlives restarts and versions of the kit: whoever set it has to lift it. Setting it ends all that is allowed for
     * a session.
     */
    refusing: method(obj({}), Refusing),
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

const Allowances = kitPlugin.table('session-allowances', {
  version: 1,
  columns: allowance,
  key: ['request'],
  indexes: { by_session: ['session', 'state', 'request'], by_end: ['state', 'endedAt'] },
});

/** One row: the number of the last apply the kit saw. */
const Applies = kitPlugin.table('applies', { version: 1, columns: { key: str(), number: int() }, key: ['key'] });

/** One row since calls were refused for the first time; `since` is `0` while they are not. */
const Refusal = kitPlugin.table('refusal', { version: 1, columns: { key: str(), since: EpochMs, number: int() }, key: ['key'] });
const ALL = { key: 'all' };

const refusingOf = (row: { readonly since: EpochMs; readonly number: number } | undefined): Static<typeof Refusing> =>
  (row === undefined || row.since === NOT_YET ? null : { since: row.since, number: row.number });

export function serveQuestions(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(QuestionStore, (_params, self) => {
    const questions = self.table(Questions);
    const refusal = self.table(Refusal);
    const allowances = self.table(Allowances);
    const applies = self.table(Applies);
    const givenIn = (session: SessionId) => query(Allowances).where((row) => eq(row.session, session)).where((row) => eq(row.state, 'given'))
      .orderBy((row) => row.request, 'asc');
    const endAll = async (tx: Tx) => {
      const requests: RequestId[] = [];
      for (const state of ['offered', 'given'] as const) {
        for await (const row of tx.rows(allowances, query(Allowances).where((one) => eq(one.state, state)).orderBy((one) => one.endedAt, 'asc'))) requests.push(row.request);
      }
      for (const request of requests) tx.update(allowances, { request }, { state: 'ended', endedAt: epochNow() });
    };
    return {
      add: ({ cover, ...row }, ctx) => self.tx(async (tx) => {
        if (refusingOf(await tx.get(refusal, ALL)) !== null) throw forbidden('locbt.kit: every call is refused at the moment');
        const known = await tx.get(questions, { request: row.request });
        if (known === undefined) {
          const now = epochNow();
          tx.put(questions, { ...row, askedAt: now, waiting: true, endedAt: NOT_YET });
          tx.deleteWhere(questions, (old) => and(eq(old.waiting, false), lt(old.endedAt, (now - KEPT_MS) as EpochMs)));
          tx.deleteWhere(allowances, (old) => and(eq(old.state, 'ended'), lt(old.endedAt, (now - KEPT_MS) as EpochMs)));
          if (cover !== undefined) {
            const { request, session, title } = row;
            tx.put(allowances, { request, session, title, cover: JSON.stringify(cover), state: 'offered', person: NOBODY, by: '', at: NOT_YET, endedAt: NOT_YET });
          }
          return null;
        }
        const same = (['session', 'conversation', 'call', 'task', 'action', 'card', 'type'] as const).every((name) => known[name] === row[name]);
        if (!same) throw forbidden('locbt.kit: this request was raised for something else');
        return null;
      }, ctx),
      get: ({ request }, ctx) => self.tx(async (tx) => (await tx.get(questions, { request })) ?? null, ctx),
      ended: ({ request, session }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(questions, { request });
        if (known === undefined || known.session !== session) return null;
        if (known.waiting) tx.update(questions, { request }, { waiting: false, endedAt: epochNow() });
        // Nobody can give any more what the card of an ended call offered.
        if ((await tx.get(allowances, { request }))?.state === 'offered') tx.update(allowances, { request }, { state: 'ended', endedAt: epochNow() });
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
      forget: ({ session }, ctx) => self.tx(async (tx) => {
        tx.deleteWhere(questions, (row) => eq(row.session, session));
        tx.deleteWhere(allowances, (row) => eq(row.session, session));
        return null;
      }, ctx),
      give: ({ request, person, by, at }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(allowances, { request });
        if (known?.state !== 'offered') return known?.state === 'given' ? 'given' : 'ended';
        let count = 0;
        for await (const _row of tx.rows(allowances, givenIn(known.session))) count++;
        if (count >= ALLOWED_MAX) return 'full';
        tx.update(allowances, { request }, { state: 'given', person, by, at });
        return 'given';
      }, ctx),
      isGiven: ({ request, session }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(allowances, { request });
        return known?.session === session && known.state === 'given';
      }, ctx),
      givenIn: ({ session }, ctx) => self.tx(async (tx) => {
        const found: StoredAllowance[] = [];
        for await (const row of tx.rows(allowances, givenIn(session))) found.push(row);
        return found;
      }, ctx),
      given: self.queries(allowances, { map: (row) => row, reads: Object.keys(allowance) as (keyof typeof allowance)[] }, {
        ofSession: ({ session }: { readonly session: SessionId }) => givenIn(session),
      }),
      endAllowance: ({ request, session }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(allowances, { request });
        if (known !== undefined && known.session === session && known.state !== 'ended') tx.update(allowances, { request }, { state: 'ended', endedAt: epochNow() });
        return null;
      }, ctx),
      applied: ({ number, starts }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(applies, ALL);
        if (starts && known !== undefined && known.number !== number) await endAll(tx);
        if (known?.number !== number) tx.put(applies, { ...ALL, number });
        return null;
      }, ctx),
      refusing: (_args, ctx) => self.tx(async (tx) => refusingOf(await tx.get(refusal, ALL)), ctx),
      refuse: ({ on }, ctx) => self.tx(async (tx) => {
        const known = await tx.get(refusal, ALL);
        if (on !== (refusingOf(known) !== null)) {
          if (on) await endAll(tx);
          tx.put(refusal, { ...ALL, since: on ? epochNow() : NOT_YET, number: (known?.number ?? 0) + (on ? 1 : 0) });
        }
        return null;
      }, ctx),
    };
  });
}
