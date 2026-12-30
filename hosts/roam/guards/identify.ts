// What an agent names by an id: a thing or a place, with its kind and its name.

import {
  type Context, type Ctx, Locate, NOT_ASKED, type PiRoamPrincipal, type ThingId, ThingPlace, Workspace, type WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { chord } from '@earendil-works/pi-roam/v1/worker';

export type Identified = { readonly id: string; readonly kind: string; readonly name: string };

/**
 * What has the id `id`: a thing, looked up where Pi Roam's own `open` looks, at the thing's place, then from the session;
 * or a place, such as a project or a session. `undefined` when the agents cannot see it.
 */
export async function identify(id: unknown, session: string, context: Context): Promise<Identified | undefined> {
  if (typeof id !== 'string') return undefined;
  const thing = id as ThingId;
  return chord(async (ctx) => {
    const place = await orNone(ctx.get(ThingPlace, { thing }));
    const there = place === undefined ? undefined : await thingFrom(place.workspace.value, thing, ctx);
    return there ?? (await thingFrom(session as WorkspaceId, thing, ctx)) ?? placeWith(id as WorkspaceId, ctx);
  }, context);
}

async function placeWith(workspace: WorkspaceId, ctx: Ctx<PiRoamPrincipal>): Promise<Identified | undefined> {
  const info = (await orNone(ctx.get(Workspace, { workspace })))?.info.value;
  return info === undefined ? undefined : { id: workspace, kind: info.kind, name: info.name };
}

async function thingFrom(workspace: WorkspaceId, thing: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<Identified | undefined> {
  const answer = (await orNone(ctx.get(Locate, { ...NOT_ASKED, workspace, thing })))?.located.value;
  return answer?.kind === 'ready' && (answer.placement === 'here' || answer.placement === 'above')
    ? { id: thing, kind: answer.row.kind, name: answer.row.name } : undefined;
}

/** A refusal and a failure mean the same here: it is not known, so a person decides. */
const orNone = <T>(held: Promise<T>): Promise<T | undefined> => held.catch(() => undefined);
