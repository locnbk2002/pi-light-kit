// Whether a session's agents really have the gate: Pi Roam loads a plugin that registers nothing just as well.

import { ToolTask } from '@earendil-works/pi-roam/v1/worker';
import { GUARDED_TOOLS } from './tool-rules.ts';

/** What an extension registers, as far as it matters here; Pi Roam's own `Extension` is one, and so is a JSON copy. */
export type Registered = {
  readonly name: string;
  readonly hooks?: readonly { readonly task: string; readonly handlers: object }[];
  readonly wraps?: readonly { readonly kind: string; readonly tool?: string }[];
};

/**
 * What is missing of the gate `name` among the extensions an agent runs with (`(await api.agent(context)).extensions`
 * in a hook or tool of any plugin); empty when it is all there.
 */
export function missingParts(extensions: readonly Registered[], name: string): readonly string[] {
  const gate = extensions.find((extension) => extension.name === name);
  if (gate === undefined) return ['the gate'];
  const checks = gate.hooks?.some(({ task, handlers }) => task === ToolTask.definition.name && 'beforeTool' in handlers);
  const wrapped = new Set(gate.wraps?.flatMap(({ kind, tool }) => (kind === 'tool' ? [tool] : [])));
  return [
    ...(checks === true ? [] : ['the check before every call']),
    ...GUARDED_TOOLS.filter((tool) => !wrapped.has(tool)).map((tool) => `the lock on ${tool}`),
  ];
}
