// People who answer questions in a `World`, and what is open for them.
import { type PagePerson, person } from '@earendil-works/pi-roam/v1/testing';
import {
  type Ctx, type PiRoamPrincipal, Request, type RequestId, RequestInbox, type RequestView, type Rung, type SessionId, sessionOf, until,
  withAbortSignal, Workspace, type WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { context, type World } from '../../guards/test/world.ts';
import { AutomaticApprovals, SessionAllowances, type ShownCall } from '../contract.ts';

export type Asked = RequestView & { readonly input: ShownCall };

const WAIT_MS = 60_000;

export const people = (world: World) => {
  const as = async <T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
    (await world.server.client(who, context)).root(fn, context);
  return {
    as,
    /** A new person with a role in the project. */
    person: (name: string, role: Rung): Promise<PagePerson> => person(world.server, { name, in: [world.project], role }, context),

    /** The questions of `session` that `who` could answer now, the oldest first; waits until there are `count`. */
    asked: (session: SessionId, count = 1, who = world.owner): Promise<readonly Asked[]> =>
      as(who, async (ctx) => {
        const inbox = await ctx.get(RequestInbox, {});
        const bound = withAbortSignal(AbortSignal.timeout(WAIT_MS), ctx);
        const watching = await inbox.revision.watch(ctx);
        try {
          for (;;) {
            const seen = inbox.revision.value;
            const { rows } = await inbox.actionablePage({ limit: 100 }, ctx);
            const own = rows.filter(({ workspace }) => sessionOf(workspace) === session);
            if (own.length >= count) return own.toReversed() as unknown as readonly Asked[];
            await until(inbox.revision, (now) => now !== seen, bound);
          }
        } finally {
          await watching.stop();
        }
      }),

    /** `session`: for the whole session. */
    answer: (request: RequestId, allow: boolean, who = world.owner, session = false) =>
      as(who, async (ctx) => {
        const held = await ctx.get(Request, { request });
        const { digest } = (await held.read!({}, ctx)).input as unknown as ShownCall;
        await held.answer!({ answer: { allow, card: digest, ...(session ? { session } : {}) } }, ctx);
      }),
    /** What is allowed in `session`, as `who` sees it on the page. */
    allowances: (session: SessionId, who = world.owner) =>
      as(who, async (ctx) => {
        const held = await ctx.get(SessionAllowances, { session });
        return until(held.allowed, () => true, ctx);
      }),
    /** Turns "Approve automatically" on or off, as `who` can on the page. */
    automatic: (session: SessionId, on: boolean, everywhere = false, who = world.owner) =>
      as(who, async (ctx) => (await ctx.get(AutomaticApprovals, { session })).set!({ everywhere, on }, ctx)),
    takeBack: (session: SessionId, request: RequestId, who = world.owner) =>
      as(who, async (ctx) => (await ctx.get(SessionAllowances, { session })).takeBack!({ request }, ctx)),
    decline: (request: RequestId, who = world.owner) =>
      as(who, async (ctx) => (await ctx.get(Request, { request })).decline!({}, ctx)),
    read: (request: RequestId, who = world.owner) =>
      as(who, async (ctx) => (await (await ctx.get(Request, { request })).read!({}, ctx)) as unknown as Asked),

    /** Archives or restores a session, as the owner. */
    archive: (session: SessionId, archived: boolean) =>
      as(world.owner, async (ctx) => {
        const project = await ctx.get(Workspace, { workspace: world.project });
        await project.archiveWorkspace!({ workspace: session as unknown as WorkspaceId, archived }, ctx);
      }),
  };
};
