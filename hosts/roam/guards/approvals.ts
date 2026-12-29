// The one place where a person's answer comes in. The gate asks here for every call that is neither allowed nor blocked,
// on every pass: a parked call that wakes is checked again from the start, with its arguments, folder, machine and rules
// as they are then, and only then its answer is looked up here. So an implementation has to compare the question it was
// answered for with the one it is given now, and never needs to run a guard itself.
//
// Until one exists, `noApprovals` blocks.

import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import type { HookApi, ToolHookCall, ToolHooks } from '@earendil-works/pi-roam/v1/worker';

/** What the gate's hook answers Pi Roam; none lets the call run as it is. */
export type HookAnswer = Awaited<ReturnType<ToolHooks['beforeTool']>>;

/** What a person is asked to decide: this exact call, once, at this place. */
export type Question = {
  readonly call: ToolHookCall;
  /** The arguments the tool would run with, after the guards' own changes. */
  readonly arguments: JsonObject;
  /** Where it would run; `undefined` for a tool that works on no machine. */
  readonly location: Location | undefined;
  /** Why it needs a person, one reason or more, in words that follow "because". */
  readonly reasons: readonly string[];
};

/** `run`: a person allowed exactly this. `sleep`: nobody answered yet. */
export type Decision =
  | { readonly kind: 'run' }
  | { readonly kind: 'block'; readonly reason: string }
  | { readonly kind: 'sleep'; readonly sleep: NonNullable<NonNullable<HookAnswer>['sleep']> };

/** Called with the hook's own `api` and `context`, so it can keep memos and read signals of the call's task. */
export type Approvals = (question: Question, api: HookApi, context: Context) => Promise<Decision>;

export const noApprovals: Approvals = async ({ call, reasons }) => ({
  kind: 'block',
  reason: [
    `${call.name} did not run: it needs a person's approval because ${reasons.join('; and because ')}.`,
    'This Pi cannot ask for approvals yet. Do not try another way to do the same. Go on without it, and tell the person what you left out and why.',
  ].join('\n'),
});
