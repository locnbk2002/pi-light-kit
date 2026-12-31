// The switches that apply to a session's agents now, read on its worker as Pi Roam itself does: the nearest thing of the
// kind that the agents hold. A reference keeps its last values while its connection is lost, so only a live one counts:
// `undefined` when there is none, or it is not known now.
import { type Reference, withTicks } from '@earendil-works/pi-roam/v1';
import { TemplatesKind } from '@earendil-works/pi-roam/v1/prompt';
import type { Holding } from '@earendil-works/pi-roam/v1/worker/harness';
import { RoutingToolsKind } from './contract.ts';

type Held = Holding | null | undefined;

/** The slot of a kind holds only things of that kind. */
const nearest = <T>(held: Held, kind: { readonly name: string }) => held?.things.get(kind.name)?.at(-1)?.ref as T | undefined;

type Templates = Reference<typeof TemplatesKind.contract>;
export const templatesIn = (held: Held) => nearest<Templates>(held, TemplatesKind);
/** Its switches, live or not. */
export const switchesOf = (ref: Templates | undefined) => (ref === undefined ? undefined : withTicks(ref, 'read'));

export function templatesAreOff(held: Held): boolean {
  const ref = templatesIn(held);
  const switches = ref?.state.value.kind === 'live' ? switchesOf(ref) : undefined;
  return switches?.user.value === false && switches.project.value === false;
}

/** Whether agents have the workflow. */
export function workflowIsOn(held: Held): boolean {
  const ref = nearest<Reference<typeof RoutingToolsKind.contract>>(held, RoutingToolsKind);
  const off = ref?.state.value.kind !== 'live' ? undefined : withTicks(ref, 'use')?.disabled.value;
  return off !== undefined && !off.includes('route');
}
