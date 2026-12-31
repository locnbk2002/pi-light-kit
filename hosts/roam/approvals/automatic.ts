// "Approve automatically", on the server: whether the owner switched it on for one session or for all, and whether it
// counts there now.
//
// It counts only while nobody but the machine's owner can send messages in the session: otherwise the words of other
// people would run commands on this machine unasked. That is looked up for every call that would ask, so a person who gets
// such a role ends it for the next call, and it counts again once they lost it.
//
// Only an owner's own page can switch it. No agent can: neither a tool nor a session's worker reaches the switch.
import {
  type Admission, allow, bool, callerKeyOf, constant, contribute, type Ctx, deny, eq, type FacetHost, inArray, method, obj, PersonId, type PiRoamPrincipal,
  queries, query, SessionId, str, until, type WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { givesTo, OwnerAccess, RolePersons, ServerRuntime, Things } from '@earendil-works/pi-roam/v1/server';
import { SessionRemoved } from '@earendil-works/pi-roam/v1/server/sessions';
import { kitPlugin } from '../../../plugin.ts';
import { AutomaticApprovals } from './contract.ts';

/** A session, or `EVERYWHERE`; it is on where there is a row. */
const row = { place: str() };
const Row = obj(row);
const EVERYWHERE = '';
const Automatic = kitPlugin.table('automatic', { version: 1, columns: row, key: ['place'] });
const on = (session: SessionId) => query(Automatic).where((one) => inArray(one.place, [EVERYWHERE, session])).orderBy((one) => one.place, 'asc');

/** Checks no caller: whoever serves it does. */
export const AutomaticStore = kitPlugin.local('automatic', {
  version: 1,
  params: {},
  members: {
    set: method(obj({ place: str(), on: bool() })),
    isOn: method(obj({ session: SessionId }), bool()),
    places: queries(Row, { of: obj({ session: SessionId }) }),
  },
});

/** Whether `person` may send messages in `session` now. */
const MaySend = kitPlugin.local('may-send', { version: 1, params: { session: SessionId, person: PersonId }, members: { may: bool() } });

/** What lets a person send: `send` on the session's agents; `rename` at the session is an Editor's, who may let others in. */
const SENDS: ReadonlySet<string> = new Set(['send', 'rename']);

/** Whether `person` is somebody other than the owner who can send messages in `session`. */
async function othersSend(runtime: ServerRuntime, owner: PersonId, session: SessionId, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
  return runtime.host.root(async (root) => {
    const persons = await until((await root.get(RolePersons, { workspace: '' as WorkspaceId })).persons, () => true, root);
    for (const person of persons) {
      if (person !== owner && await until((await root.get(MaySend, { session, person })).may, () => true, root)) return true;
    }
    return false;
  }, ctx);
}

/** Answers with what looks up whether calls of `session` run without a question now. */
export function serveAutomatic(host: FacetHost<PiRoamPrincipal>) {
  host.serve(AutomaticStore, (_params, self) => {
    const places = self.table(Automatic);
    return {
      set: ({ place, on: wanted }, ctx) => self.tx(async (tx) => {
        const known = (await tx.get(places, { place })) !== undefined;
        if (wanted && !known) tx.put(places, { place });
        if (!wanted && known) tx.deleteWhere(places, (one) => eq(one.place, place));
        return null;
      }, ctx),
      isOn: ({ session }, ctx) => self.tx(async (tx) => {
        for (const place of [EVERYWHERE, session]) if ((await tx.get(places, { place })) !== undefined) return true;
        return false;
      }, ctx),
      places: self.queries(places, { map: (one) => one, reads: ['place'] }, { of: ({ session }: { readonly session: SessionId }) => on(session) }),
    };
  });

  host.serve(MaySend, ({ session, person }, self) => ({
    may: self.derive([givesTo(self, session, { kind: 'person', person })], ([answers]) =>
      Object.values(answers).some(({ ticks }) => ticks.some((tick) => SENDS.has(tick)))),
  }));

  host.serve(AutomaticApprovals, ({ session }, _principal, _admitted, self) => {
    const store = self.get(AutomaticStore, {});
    const things = self.get(Things, {});
    const runtime = self.registry(ServerRuntime);
    const places = self.liveQuery(store.places.of, { session }, { first: 2 });
    return {
      here: self.derive([places], ([{ rows }]) => rows.some(({ place }) => place === session)),
      everywhere: self.derive([places], ([{ rows }]) => rows.some(({ place }) => place === EVERYWHERE)),
      set: async ({ everywhere, on: wanted }, ctx) => {
        await store.set({ place: everywhere ? EVERYWHERE : session, on: wanted }, ctx);
        return null;
      },
      others: async (_args, ctx) => othersSend(runtime.value, await things.owner({}, ctx), session, ctx),
    };
  }, {
    admit: ({ session }, principal, self) => {
      if (principal.kind !== 'person') return constant(NOT_HERE);
      const caller = { kind: 'person', person: principal.person } as const;
      const access = self.get(OwnerAccess, { callerKey: callerKeyOf(caller) });
      return self.derive([givesTo(self, session, caller), access.owner], ([answers, owner]) => {
        if (!Object.hasOwn(answers, session)) return NOT_HERE;
        return owner ? allow({ granted: ['switch'] }) : allow({});
      });
    },
  });

  contribute(host, kitPlugin.id('automatic-of-removed-sessions'), (own) => {
    const store = own.get(AutomaticStore, {});
    own.contribute(SessionRemoved, async (session, ctx) => {
      await store.set({ place: session, on: false }, ctx);
    });
  });

  return async (needs: { readonly store: { readonly isOn: (args: { readonly session: SessionId }, ctx: Ctx<PiRoamPrincipal>) => Promise<boolean> }; readonly runtime: ServerRuntime; readonly owner: PersonId }, session: SessionId, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> =>
    (await needs.store.isOn({ session }, ctx)) && !(await othersSend(needs.runtime, needs.owner, session, ctx));
}

const NOT_HERE: Admission<never> = deny('locbt.kit: only for people in this session');
