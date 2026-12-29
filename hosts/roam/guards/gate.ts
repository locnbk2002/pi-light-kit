// The gate: a hook before every tool call of a session's agents (direct, from a script, from a subagent), and a wrapper
// around the four guarded tools that lets only a checked call run.
//
// Why the wrapper: Pi Roam looks up a call's folder and machine again after the hook, so a session moved in between
// would run a checked command somewhere else, and a later plugin's hook could still change the command. The hook
// therefore leaves a permit for the call: the arguments, the place and that place's environment. The wrapper runs the
// tool in the permit's environment, and refuses without a permit or when the arguments or the place are no longer those.

import { isDeepStrictEqual } from 'node:util';
import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import { conversationKey, type Location } from '@earendil-works/pi-roam/v1/harness';
import {
  type ConversationId, defineExtension, type ExecutionEnv, type Extension, type HookApi, hook, type TaskId,
  type ToolExecutionResult, type ToolHookCall, ToolTask, type Wrap,
} from '@earendil-works/pi-roam/v1/worker';
import type { OpenHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import type { Approvals, HookAnswer } from './approvals.ts';
import { guardRunner, type Limits, LIMITS, type StartProcess } from './guard-process.ts';
import { messageOf, type Outcome, runGuards } from './guard-scripts.ts';
import { findInstallation, type Installation } from './installation.ts';
import { settingsCommand, settingsFile } from './roam-settings.ts';
import { GUARDED_TOOLS, type GuardedTool, toolRule } from './tool-rules.ts';

export type GateOptions = {
  /** The extension's name. */
  readonly name: string;
  readonly session: string;
  /** The session's harness once it is open: where a conversation works, and the environment there. */
  readonly harness: () => Pick<OpenHarness, 'location' | 'env'> | undefined;
  readonly startProcess: StartProcess;
  /** Node and the kit on the machine of this worker. */
  readonly own: Pick<Installation, 'node' | 'kit'>;
  readonly approvals: Approvals;
  readonly limits?: Limits;
};

/** What a checked call may run with, and where. */
type Permit = { readonly arguments: JsonObject; readonly location: Location; readonly env: ExecutionEnv };

/** How many different remarks one call's result carries at most. */
const MAX_WARNINGS = 16;

export function gateExtension(options: GateOptions): Extension {
  const permits = new Map<TaskId, Permit>();
  /** Remarks for the model, by call. */
  const warnings = new Map<TaskId, Set<string>>();
  const warn = (task: TaskId, texts: Iterable<string>) => {
    const kept = warnings.get(task) ?? new Set<string>();
    for (const text of texts) if (kept.size < MAX_WARNINGS) kept.add(text);
    if (kept.size > 0) warnings.set(task, kept);
  };

  /** Where `conversation` works now, with the environment there. */
  const placeOf = async (conversation: ConversationId, context: Context) => {
    const harness = options.harness();
    const location = await harness?.location(conversationKey(conversation), context);
    const env = location === undefined ? undefined : await harness?.env(location, context);
    return location === undefined || env === undefined ? undefined : { location, env };
  };

  /** Asks the approvals: the only way past an "ask". */
  const ask = async (
    question: { readonly call: ToolHookCall; readonly arguments: JsonObject; readonly location?: Location; readonly reasons: readonly string[] },
    api: HookApi,
    context: Context,
  ): Promise<HookAnswer> => {
    const decision = await options.approvals({ location: undefined, ...question }, api, context);
    switch (decision.kind) {
      case 'run': return undefined;
      case 'block': return { block: decision.reason };
      case 'sleep': return { sleep: decision.sleep };
    }
  };

  const guard = async (tool: GuardedTool, call: ToolHookCall, api: HookApi, context: Context): Promise<HookAnswer> => {
    const place = await placeOf(api.conversationId, context);
    if (place === undefined) return { block: `${tool} did not run: there is no machine to check it on.` };
    const { location, env } = place;
    let at: Installation;
    try {
      at = await findInstallation(env, options.own, context);
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      return { block: `${tool} did not run: its guards could not be found, because ${messageOf(error)}.` };
    }
    const given = await plainPath(tool, call.arguments as JsonObject, env, context);
    const { session, startProcess: start, limits = LIMITS } = options;
    const outcome = await runGuards(
      { tool, id: call.id, arguments: given, session, cwd: env.cwd },
      guardRunner({ start, env, at, session, limits }, context),
      () => context.abortSignal?.throwIfAborted(),
    );
    if (outcome.verdict === 'block') return { block: withRemarks(outcome) };
    const args = (outcome.arguments ?? given) as JsonObject;
    const reasons = outcome.verdict === 'ask' ? [outcome.reason] : [];
    const settings = await settingsFinding(tool, args, env, at, context);
    if (settings !== undefined) reasons.push(`it ${settings}`);
    if (reasons.length > 0) {
      const decision = await ask({ call, arguments: args, location, reasons }, api, context);
      if (decision !== undefined) return decision;
    }
    warn(api.taskId, outcome.warnings);
    permits.set(api.taskId, { arguments: args, location, env });
    return args === call.arguments ? undefined : { arguments: args };
  };

  return defineExtension({
    name: options.name,
    hooks: [
      hook(ToolTask, {
        // Whatever this throws blocks the call, by Pi Roam's own rule; a stop ends it.
        beforeTool: async (call, api, context) => {
          permits.delete(api.taskId);
          const rule = toolRule(call.name);
          switch (rule.kind) {
            case 'allow': return undefined;
            case 'refuse': return { block: `${call.name} is switched off for agents: ${rule.why}.` };
            case 'ask': return ask({ call, arguments: call.arguments as JsonObject, reasons: [rule.why] }, api, context);
            case 'guard': return guard(call.name as GuardedTool, call, api, context);
          }
        },
        // Runs for every result, also a blocked, stopped or failed call's.
        afterTool: (call, result, api) => {
          permits.delete(api.taskId);
          const texts = warnings.get(api.taskId);
          warnings.delete(api.taskId);
          if (texts === undefined) return undefined;
          if (call.parent === undefined) return withDiagnostics(result, texts);
          // A script's call answers the script; the model reads the remarks on the script's own result.
          warn(call.parent.taskId, texts);
          return undefined;
        },
      }),
    ],
    wraps: GUARDED_TOOLS.map((name): Wrap => ({
      kind: 'tool',
      tool: name,
      wrap: (tool) => ({
        ...tool,
        execute: async (args, api, context) => {
          const permit = permits.get(api.taskId);
          permits.delete(api.taskId);
          if (permit === undefined) throw new Error(`${name} did not run: this call was not checked. Make it again.`);
          if (!isDeepStrictEqual(plain(args), plain(permit.arguments))) {
            throw new Error(`${name} did not run: another plugin changed the call after it was checked.`);
          }
          const now = await options.harness()?.location(conversationKey(api.conversationId), context);
          if (api.env === undefined || now?.machine !== permit.location.machine || now.folder !== permit.location.folder) {
            throw new Error(
              `${name} did not run: this session moved to another folder or machine while the call was checked. Make it again.`,
            );
          }
          return tool.execute(args, { ...api, env: permit.env }, context);
        },
      }),
    })),
  });
}

/** A block's text: the reason, then what the guards before it remarked. */
const withRemarks = ({ reason, warnings }: Outcome) => [reason, ...warnings].filter((text) => text !== '').join('\n\n');

/** Pi Roam shows diagnostics to the model after the result, and never cuts them off with a long output. */
function withDiagnostics(result: ToolExecutionResult, texts: Iterable<string>): ToolExecutionResult {
  const added = [...texts].map((message) => ({ severity: 'warn' as const, code: 'locbt.kit.guard', message }));
  return { ...result, diagnostics: [...(result.diagnostics ?? []), ...added] };
}

/** The arguments with a `file:` address written as a plain path: the tools decode such an address, the guards do not. */
async function plainPath(tool: GuardedTool, args: JsonObject, env: ExecutionEnv, context: Context): Promise<JsonObject> {
  if (tool === 'bash' || typeof args.path !== 'string' || !args.path.startsWith('file:')) return args;
  return { ...args, path: await fullPath(args.path, env, context) };
}

async function fullPath(path: string, env: ExecutionEnv, context: Context): Promise<string> {
  const full = await env.absolutePath(path, context);
  if (!full.ok) throw full.error;
  return full.value;
}

/** What the call would change of Pi Roam's own settings, if anything. */
async function settingsFinding(tool: GuardedTool, args: JsonObject, env: ExecutionEnv, at: Installation, context: Context) {
  if (tool === 'read') return undefined;
  if (tool === 'bash') return settingsCommand(String(args.command), env.cwd, at.kit);
  const path = await fullPath(String(args.path), env, context);
  return settingsFile(env, path, { home: at.home, kit: at.kit, extra: extraFolders() }, context);
}

/** Folders this Pi's own process was started with instead of the usual ones. */
const extraFolders = () =>
  ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']
    .flatMap((name) => (process.env[name] ? [`${process.env[name]}/pi`] : []));

/** `value` as Pi Roam stores it: without fields that are `undefined`. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
