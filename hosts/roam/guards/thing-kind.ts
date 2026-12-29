// What kind of thing an agent names by its id.

import {
  type Context, type Ctx, Locate, NOT_ASKED, type PiRoamPrincipal, type ThingId, ThingPlace, type WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { chord } from '@earendil-works/pi-roam/v1/worker';

/**
 * The kind of `thing`, looked up where Pi Roam's own `open` looks: at the thing's place, then from the session.
 * `undefined` when the agents cannot see it there.
 */
export async function thingKind(thing: unknown, session: string, context: Context): Promise<string | undefined> {
  if (typeof thing !== 'string') return undefined;
  const id = thing as ThingId;
  return chord(async (ctx) => {
    const place = await orNone(ctx.get(ThingPlace, { thing: id }));
    const there = place === undefined ? undefined : await kindFrom(place.workspace.value, id, ctx);
    return there ?? kindFrom(session as WorkspaceId, id, ctx);
  }, context);
}

async function kindFrom(workspace: WorkspaceId, thing: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<string | undefined> {
  const answer = (await orNone(ctx.get(Locate, { ...NOT_ASKED, workspace, thing })))?.located.value;
  return answer?.kind === 'ready' && (answer.placement === 'here' || answer.placement === 'above') ? answer.row.kind : undefined;
}

/** A refusal and a failure mean the same here: the kind is not known, so a person decides. */
const orNone = <T>(held: Promise<T>): Promise<T | undefined> => held.catch(() => undefined);
