// What people allowed for a whole session, on the server: what of it still holds, and the page's way to see it and take
// it back.
//
// It ends when somebody takes it back, when who gave it may no longer answer the session's ordinary questions, when the
// session is removed or was archived, when every call is refused, and when the kit was off meanwhile. Two of these no
// plugin is told of: of an archive only its time is known (pi-roam-store.ts), so an archive of something else ends it too,
// and an apply without the kit shows in Pi Roam's count of applies (store.ts). Everything is looked up anew for each
// call, and what ended never comes back.

import {
  type Admission, allow, awaitWithContext, bool, constant, contribute, type Ctx, deny, type FacetHost, PersonId, type PiRoamPrincipal, type Reference,
  SessionId, until,
} from '@earendil-works/pi-roam/v1';
import { givesTo, ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { kitPlugin } from '../../../plugin.ts';
import { type Allowance, type Cover, type CoveredCall, covers, SessionAllowances } from './contract.ts';
import { lastArchive } from './pi-roam-store.ts';
import { QuestionStore, type StoredAllowance } from './store.ts';

/** What Editors of a session and above may do there, and nobody below: they are who answers its ordinary questions. */
const EDITORS = 'rename';

/** Whether `person` may answer the ordinary questions of `session` now. */
const MayAnswer = kitPlugin.local('may-answer', { version: 1, params: { session: SessionId, person: PersonId }, members: { may: bool() } });

export type Allowances = {
  /** What of session `session` holds now, the oldest first. What does not is ended. */
  readonly holding: (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => Promise<readonly StoredAllowance[]>;
  readonly covering: (session: SessionId, call: CoveredCall, ctx: Ctx<PiRoamPrincipal>) => Promise<StoredAllowance | undefined>;
};

type Needs = { readonly questions: Reference<typeof QuestionStore>; readonly runtime: { readonly value: ServerRuntime } };

/** Answers with what looks up allowances, for an object that has these references. */
export function serveAllowances(host: FacetHost<PiRoamPrincipal>): (needs: Needs) => Allowances {
  // Nothing holds before it is known whether the kit was off since: whoever asks earlier waits.
  const started = Promise.withResolvers<void>();

  host.serve(MayAnswer, ({ session, person }, self) => ({
    may: self.derive([givesTo(self, session, { kind: 'person', person })], ([answers]) =>
      Object.hasOwn(answers, session) && answers[session]!.ticks.includes(EDITORS)),
  }));

  const allowances = ({ questions, runtime }: Needs): Allowances => {
    const holding: Allowances['holding'] = async (session, ctx) => {
      await awaitWithContext(started.promise, ctx);
      const given = await questions.givenIn({ session }, ctx);
      if (given.length === 0) return [];
      const may = new Map<PersonId, boolean>();
      for (const { person } of given) {
        if (!may.has(person)) may.set(person, await runtime.value.host.root(async (root) => until((await root.get(MayAnswer, { session, person })).may, () => true, root), ctx));
      }
      // Read last, so an archive that came meanwhile is seen.
      const archivedAt = (await lastArchive(runtime.value.store, ctx)) ?? Number.POSITIVE_INFINITY;
      const still: StoredAllowance[] = [];
      for (const one of given) {
        if (one.at > archivedAt && may.get(one.person) === true) still.push(one);
        else await questions.endAllowance({ request: one.request, session }, ctx);
      }
      return still;
    };
    return { holding, covering: async (session, call, ctx) => (await holding(session, ctx)).find(({ cover }) => covers(coverOf(cover), call)) };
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
    const { holding } = allowances({ questions, runtime: self.registry(ServerRuntime) });
    // The rows say when one is given or taken back. The rest shows once somebody looks.
    self.onLive(async (ctx) => {
      await holding(session, ctx);
    });
    return {
      allowed: self.derive([self.liveQuery(questions.given.ofSession, { session }, { first: 200 })], ([{ rows }]) => rows.map(shownAllowance)),
      takeBack: async ({ request }, ctx) => {
        await questions.endAllowance({ request, session }, ctx);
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

const coverOf = (stored: string): Cover => JSON.parse(stored);
const shownAllowance = ({ request, title, cover, by, at }: StoredAllowance): Allowance => ({ request, title, cover: coverOf(cover), by, at });
