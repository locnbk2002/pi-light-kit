// What people allowed for a whole session, on the server: what of it still holds, and the page's way to see it and take
// it back.
//
// It ends when somebody takes it back, when who gave it may no longer answer the session's ordinary questions, when the
// session is removed or was archived, for what only the owner may allow when they are not the owner any more, when every call is refused, and when the kit was off meanwhile. Two of these no
// plugin is told of: of an archive only its time is known (pi-roam-store.ts), so an archive of something else ends it too,
// and an apply without the kit shows in Pi Roam's count of applies (store.ts). Everything is looked up anew for each
// call, and what ended never comes back.

import {
  type Admission, allow, awaitWithContext, bool, constant, contribute, type Ctx, deny, type EpochMs, type FacetHost, PersonId, type PiRoamPrincipal,
  type Reference, type RequestId,  SessionId, until,
} from '@earendil-works/pi-roam/v1';
import { givesTo, ServerRuntime, Things } from '@earendil-works/pi-roam/v1/server';
import { kitPlugin } from '../../../plugin.ts';
import { ALLOWED_MAX, type Allowance, type Cover, type CoveredCall, covers, SessionAllowances } from './contract.ts';
import { lastArchive } from './pi-roam-store.ts';
import { QuestionStore, type StoredAllowance } from './store.ts';

/** What Editors of a session and above may do there, and nobody below: they are who answers its ordinary questions. */
const EDITORS = 'rename';

/** Whether `person` may answer the ordinary questions of `session` now. */
const MayAnswer = kitPlugin.local('may-answer', { version: 1, params: { session: SessionId, person: PersonId }, members: { may: bool() } });

export type Allowances = {
  /** What of session `session` holds now, the oldest first. What does not is ended. */
  readonly holding: (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => Promise<readonly StoredAllowance[]>;
  /**
   * The oldest that covers `call`, or with `request` that very one if it does. Whether it was taken back is looked up last,
   * after everything that takes time.
   */
  readonly covering: (session: SessionId, call: CoveredCall, request: RequestId | undefined, ctx: Ctx<PiRoamPrincipal>) => Promise<StoredAllowance | undefined>;
  /** Gives what the card of `request` offered, and says how that stands. */
  readonly give: (given: { readonly session: SessionId; readonly request: RequestId; readonly person: PersonId; readonly by: string; readonly at: EpochMs }, ctx: Ctx<PiRoamPrincipal>) => Promise<'given' | 'ended' | 'full'>;
};

type Needs = { readonly questions: Reference<typeof QuestionStore>; readonly runtime: { readonly value: ServerRuntime }; readonly things: Reference<typeof Things> };

/** Answers with what looks up allowances, for an object that has these references. */
export function serveAllowances(host: FacetHost<PiRoamPrincipal>): (needs: Needs) => Allowances {
  // Nothing holds before it is known whether the kit was off since: whoever asks earlier waits.
  const started = Promise.withResolvers<void>();

  host.serve(MayAnswer, ({ session, person }, self) => ({
    may: self.derive([givesTo(self, session, { kind: 'person', person })], ([answers]) =>
      Object.hasOwn(answers, session) && answers[session]!.ticks.includes(EDITORS)),
  }));

  const allowances = ({ questions, runtime, things }: Needs): Allowances => {
    const givenIn = async (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => {
      await awaitWithContext(started.promise, ctx);
      return questions.givenIn({ session }, ctx);
    };
    /** Those of `given` whose giver may still answer and that no archive ended. The others are ended. */
    const stillOf = async (session: SessionId, given: readonly StoredAllowance[], ctx: Ctx<PiRoamPrincipal>): Promise<readonly StoredAllowance[]> => {
      if (given.length === 0) return [];
      const may = new Map<PersonId, boolean>();
      for (const { person } of given) {
        if (!may.has(person)) may.set(person, await runtime.value.host.root(async (root) => until((await root.get(MayAnswer, { session, person })).may, () => true, root), ctx));
      }
      const owner = given.some(({ cover }) => coverOf(cover).ownerOnly === true) ? await things.owner({}, ctx) : undefined;
      // Read last, so an archive that came meanwhile is seen.
      const archivedAt = (await lastArchive(runtime.value.store, ctx)) ?? Number.POSITIVE_INFINITY;
      const still: StoredAllowance[] = [];
      for (const one of given) {
        if (one.at > archivedAt && may.get(one.person) === true && (coverOf(one.cover).ownerOnly !== true || one.person === owner)) still.push(one);
        else await questions.endAllowance({ request: one.request, session }, ctx);
      }
      return still;
    };
    /** The first of `given` that holds. Somebody may take it back while the rest is looked up, so that is read last. */
    const firstOf = async (session: SessionId, given: readonly StoredAllowance[], ctx: Ctx<PiRoamPrincipal>) => {
      for (const one of await stillOf(session, given, ctx)) if (await questions.isGiven({ request: one.request, session }, ctx)) return one;
      return undefined;
    };
    const holding: Allowances['holding'] = async (session, ctx) => stillOf(session, await givenIn(session, ctx), ctx);
    return {
      holding,
      covering: async (session, call, request, ctx) => {
        const given = await givenIn(session, ctx);
        return firstOf(session, given.filter((one) => (request === undefined || one.request === request) && covers(coverOf(one.cover), call)), ctx);
      },
      give: async ({ session, ...given }, ctx) => {
        let now = await questions.give(given, ctx);
        // What ended without anybody noticing makes room.
        if (now === 'full') {
          await holding(session, ctx);
          now = await questions.give(given, ctx);
        }
        if (now !== 'given') return now;
        const own = (await givenIn(session, ctx)).filter(({ request }) => request === given.request);
        return (await firstOf(session, own, ctx)) === undefined ? 'ended' : 'given';
      },
    };
  };

  contribute(host, kitPlugin.id('applies'), (self) => {
    const questions = self.get(QuestionStore, {});
    let starts = true;
    self.on(self.follow(self.registry(ServerRuntime).value.plugins.lastApply), async ({ value }, ctx) => {
      await questions.applied({ number: value?.seq ?? 0, starts }, ctx);
      starts = false;
      started.resolve();
    });
  });

  host.serve(SessionAllowances, ({ session }, _principal, _admitted, self) => {
    const questions = self.get(QuestionStore, {});
    const { holding } = allowances({ questions, runtime: self.registry(ServerRuntime), things: self.get(Things, {}) });
    // The rows say when one is given or taken back. The rest shows once somebody looks: here, and with `look`.
    self.onLive(async (ctx) => {
      await holding(session, ctx);
    });
    return {
      allowed: self.derive([self.liveQuery(questions.given.ofSession, { session }, { first: ALLOWED_MAX })], ([{ rows }]) => rows.map(shownAllowance)),
      takeBack: async ({ request }, ctx) => {
        await questions.endAllowance({ request, session }, ctx);
        return null;
      },
      look: async (_args, ctx) => {
        await holding(session, ctx);
        return null;
      },
    };
  }, {
    admit: ({ session }, principal, self) => {
      if (principal.kind !== 'person') return constant(NOT_HERE);
      return self.derive([givesTo(self, session, { kind: 'person', person: principal.person })], ([answers]) => {
        if (!Object.hasOwn(answers, session)) return NOT_HERE;
        return answers[session]!.ticks.includes(EDITORS) ? allow({ granted: ['answer'] }) : allow({});
      });
    },
  });
  return allowances;
}

const NOT_HERE: Admission<never> = deny('locbt.kit: only for people in this session');

export const coverOf = (stored: string): Cover => JSON.parse(stored);
const shownAllowance = ({ request, title, cover, by, at }: StoredAllowance): Allowance => ({ request, title, cover: coverOf(cover), by, at });
