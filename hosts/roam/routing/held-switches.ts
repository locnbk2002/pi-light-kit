// The switches that apply to a session's agents now, read on its worker as Pi Roam itself does: the nearest thing of the
// kind that the agents hold. `undefined` when there is none, or it is not known.
import { type Reference, withTicks } from '@earendil-works/pi-roam/v1';
import { TemplatesKind } from '@earendil-works/pi-roam/v1/prompt';
import type { Holding } from '@earendil-works/pi-roam/v1/worker/harness';
import { RoutingToolsKind } from './contract.ts';

type Held = Holding | null | undefined;

/** The slot of a kind holds only things of that kind. */
const nearest = <T>(held: Held, kind: { readonly name: string }) => held?.things.get(kind.name)?.at(-1)?.ref as T | undefined;

/** The switches of the prompt templates. */
export function templatesIn(held: Held) {
  const ref = nearest<Reference<typeof TemplatesKind.contract>>(held, TemplatesKind);
  return ref === undefined ? undefined : withTicks(ref, 'read');
}

/** Whether agents have the workflow. */
export function workflowIsOn(held: Held): boolean {
  const ref = nearest<Reference<typeof RoutingToolsKind.contract>>(held, RoutingToolsKind);
  const off = ref === undefined ? undefined : withTicks(ref, 'use')?.disabled.value;
  return off !== undefined && !off.includes('route');
}
