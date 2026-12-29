// The gate: a hook before every tool call of a session's agents (direct, from a script, from a subagent), and a wrapper
// around the four guarded tools that lets only a checked call run.
//
// Why the wrapper: Pi Roam looks up a call's folder and machine again after the hook, so a session moved in between
// would run a checked command somewhere else, and a later plugin's hook could still change the command, also in the very
// object this hook saw. The hook therefore leaves a permit for the call: a copy of the arguments, the place and that
// place's environment. The wrapper runs the tool with exactly those, and refuses without a permit or when the call or
// the place is no longer the same.

import { isDeepStrictEqual } from 'node:util';
import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import { conversationKey, type Location } from '@earendil-works/pi-roam/v1/harness';
import {
  type ConversationId, defineExtension, type ExecutionEnv, type Extension, type HookApi, hook, type TaskId,
  type ToolExecutionResult, type ToolHookCall, ToolTask, type Wrap,
} from '@earendil-works/pi-roam/v1/worker';
import type { OpenHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import type { Approvals, HookAnswer } from './approvals.ts';
import { within } from './deadline.ts';
import { guardRunner, type Limits, LIMITS, type StartProcess } from './guard-process.ts';
import { messageOf, type Outcome, runGuards } from './guard-scripts.ts';
import { type Installation, onThisMachine } from './installation.ts';
import { fullPath, openedPath } from './opened-path.ts';
import { type Places, settingsCommand, settingsFile } from './roam-settings.ts';
import { GUARDED_TOOLS, type GuardedTool, PASSIVE_KINDS, staysOn, toolRule } from './tool-rules.ts';

export type GateOptions = {
  /** The extension's name. */
  readonly name: string;
  readonly session: string;
  /** The session's harness once it is open: where a conversation works, and the environment there. */
  readonly harness: () => Pick<OpenHarness, 'location' | 'env'> | undefined;
  readonly startProcess: StartProcess;
  /** Node and the kit on the machine of this worker. */
  readonly own: Pick<Installation, 'node' | 'kit'>;
  /** The folders this Pi keeps its settings, data and logs in. */
  readonly piFolders: readonly string[];
  /** The kind of a thing the agents name; `undefined` when it is not known. */
  readonly thingKind: (thing: unknown, context: Context) => Promise<string | undefined>;
  readonly approvals: Approvals;
  readonly limits?: Limits;
  /** Where the calls on their way are kept: a map of its own by default. */
  readonly calls?: Map<TaskId, OpenCall>;
};

type Place = { readonly location: Location; readonly env: ExecutionEnv };

/** What a checked call may run with, and where. The arguments are a copy nobody can change. */
type Permit = Place & { readonly arguments: JsonObject };

/** A call from its check until its result, with the remarks its result will carry. */
export type OpenCall = { permit?: Permit; readonly remarks: Set<string> };

/** What the check of a guarded call found: it may not run, or it may, once a person allowed it if there are `reasons`. */
type Checked =
  | { readonly block: string }
  | {
    readonly permit: Permit;
    /** Whether the arguments are other ones than the call's. */
    readonly changed: boolean;
    readonly reasons: readonly string[];
    readonly remarks: readonly string[];
  };

/** How many different remarks one call's result carries at most. */
const MAX_REMARKS = 16;

export function gateExtension(options: GateOptions): Extension {
  const { calls = new Map<TaskId, OpenCall>(), limits = LIMITS, session, startProcess: start } = options;
  const remark = (call: OpenCall | undefined, texts: Iterable<string>) => {
    for (const text of texts) if (call !== undefined && call.remarks.size < MAX_REMARKS) call.remarks.add(text);
  };

  /** Where `conversation` works now, if anywhere. */
  const locationOf = async (conversation: ConversationId, context: Context) =>
    (await options.harness()?.location(conversationKey(conversation), context)) ?? undefined;

  /** Asks the approvals: the only way past an "ask". They get copies, so nothing they do changes the call. */
  const ask = async (
    question: { readonly call: ToolHookCall; readonly arguments: JsonObject; readonly location: Location | undefined; readonly reasons: readonly string[] },
    api: HookApi,
    context: Context,
  ): Promise<HookAnswer> => {
    const { call, reasons } = question;
    const copy = { ...question, call: { ...call, arguments: frozenCopy(call.arguments) }, arguments: frozenCopy(question.arguments) };
    const decision = await options.approvals(copy, api, context);
    switch (decision.kind) {
      case 'run': return undefined;
      case 'block': return { block: decision.reason };
      case 'sleep': return { sleep: decision.sleep };
      // Only a decision this gate knows lets a call run.
      default: return { block: `${call.name} did not run: it needs a person's approval because ${reasons.join('; and because ')}, and the answer was not understood.` };
    }
  };

  /** Everything between a call of a guarded tool and the question whether it may run. */
  const check = async (tool: GuardedTool, call: ToolHookCall, api: HookApi, context: Context): Promise<Checked> => {
    const no = (why: string): Checked => ({ block: `${tool} did not run: ${why}.` });
    const called = frozenCopy(call.arguments);
    try {
      return await within(limits.callMs, context, async (limited, left) => {
        const location = await locationOf(api.conversationId, limited);
        const env = location === undefined ? undefined : await options.harness()?.env(location, limited);
        if (location === undefined || env === undefined) return no('there is no machine to check it on');
        if (!onThisMachine(env)) {
          return no('agents work only on the machine Pi Roam runs on, because the kit cannot check their calls on another one');
        }
        const at: Installation = { ...options.own, home: await fullPath(env, '~', limited) };
        const given = await asOpened(tool, called, env, limited);
        const outcome = await runGuards(
          { tool, id: call.id, arguments: given, session, cwd: env.cwd },
          guardRunner({ start, env, at, session, guardMs: limits.guardMs, left }, limited),
          () => context.abortSignal?.throwIfAborted(),
        );
        if (outcome.verdict === 'block') return { block: withRemarks(outcome) };
        const args = frozenCopy(outcome.arguments ?? given);
        const settings = await settingsFinding(tool, args, env, { home: at.home, kit: at.kit, pi: options.piFolders }, limited);
        return {
          permit: { arguments: args, location, env },
          changed: !isDeepStrictEqual(args, called),
          reasons: [...(outcome.verdict === 'ask' ? [outcome.reason] : []), ...(settings === undefined ? [] : [`it ${settings}`])],
          remarks: outcome.warnings,
        };
      });
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      return no(messageOf(error));
    }
  };

  const guard = async (tool: GuardedTool, call: ToolHookCall, open: OpenCall, api: HookApi, context: Context): Promise<HookAnswer> => {
    const checked = await check(tool, call, api, context);
    if ('block' in checked) return checked;
    const { permit, changed, reasons, remarks } = checked;
    if (reasons.length > 0) {
      const decision = await ask({ call, arguments: permit.arguments, location: permit.location, reasons }, api, context);
      if (decision !== undefined) return decision;
    }
    remark(open, remarks);
    open.permit = permit;
    return changed ? { arguments: plain(permit.arguments) } : undefined;
  };

  const decide = async (call: ToolHookCall, open: OpenCall, api: HookApi, context: Context): Promise<HookAnswer> => {
    const rule = toolRule(call.name);
    if (rule.kind === 'allow') return undefined;
    if (rule.kind === 'refuse') return { block: `${call.name} is switched off for agents: ${rule.why}.` };
    if (rule.kind === 'guard') return guard(call.name as GuardedTool, call, open, api, context);
    const args = frozenCopy(call.arguments);
    const { location, harmless } = await within(limits.callMs, context, async (limited) => {
      const at = await locationOf(api.conversationId, limited);
      if (rule.kind === 'place') return { location: at, harmless: staysOn(args.location, at?.machine) };
      if (rule.kind === 'thing') return { location: at, harmless: PASSIVE_KINDS.has((await options.thingKind(args.thing, limited)) ?? '') };
      return { location: at, harmless: false };
    });
    return harmless ? undefined : ask({ call, arguments: args, location, reasons: [rule.why] }, api, context);
  };

  return defineExtension({
    name: options.name,
    hooks: [
      hook(ToolTask, {
        // Whatever this throws blocks the call, by Pi Roam's own rule; a stop ends it.
        beforeTool: async (call, api, context) => {
          const open: OpenCall = { remarks: new Set() };
          calls.set(api.taskId, open);
          let runs = false;
          try {
            const answer = await decide(call, open, api, context);
            // A stopped call may have its result already: then nothing would remove what is kept for it.
            context.abortSignal?.throwIfAborted();
            runs = answer?.block === undefined && answer?.sleep === undefined;
            return answer;
          } finally {
            if (!runs) calls.delete(api.taskId);
          }
        },
        // Runs for every result, also a blocked, stopped or failed call's.
        afterTool: (call, result, api) => {
          const remarks = calls.get(api.taskId)?.remarks;
          calls.delete(api.taskId);
          if (remarks === undefined || remarks.size === 0) return undefined;
          if (call.parent === undefined) return withDiagnostics(result, remarks);
          // A script's call answers the script; the model reads the remarks on the script's own result.
          remark(calls.get(call.parent.taskId), remarks);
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
          const no = (why: string) => new Error(`${name} did not run: ${why}`);
          const open = calls.get(api.taskId);
          const permit = open?.permit;
          if (open !== undefined) delete open.permit;
          if (permit === undefined) throw no('this call was not checked. Make it again.');
          if (!isDeepStrictEqual(plain(args), permit.arguments)) throw no('another plugin changed the call after it was checked.');
          const now = await locationOf(api.conversationId, context);
          if (api.env === undefined || now?.machine !== permit.location.machine || now.folder !== permit.location.folder) {
            throw no('this session moved to another folder or machine while the call was checked. Make it again.');
          }
          if ((await asOpened(name, permit.arguments, permit.env, context)) !== permit.arguments) {
            throw no('its path names another file than when it was checked. Make it again.');
          }
          return tool.execute(plain(permit.arguments), { ...api, env: permit.env }, context);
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

/**
 * The arguments with the path the tool will open: another spelling where only that one exists, and a `file:` address as
 * a plain path, because the tools decode such an address and the guards do not. The same object when nothing changes.
 */
async function asOpened(tool: GuardedTool, args: JsonObject, env: ExecutionEnv, context: Context): Promise<JsonObject> {
  if (tool === 'bash' || typeof args.path !== 'string') return args;
  const spelling = tool === 'write' ? args.path : (await openedPath(env, args.path, context)).path;
  const path = spelling.startsWith('file:') ? await fullPath(env, spelling, context) : spelling;
  return path === args.path ? args : { ...args, path };
}

/** What the call would change of Pi Roam's own settings, if anything. */
async function settingsFinding(tool: GuardedTool, args: JsonObject, env: ExecutionEnv, places: Places, context: Context) {
  if (tool === 'read') return undefined;
  if (tool === 'bash') return settingsCommand(env, String(args.command), places, context);
  return settingsFile(env, await fullPath(env, String(args.path), context), places, context);
}

/** `value` as Pi Roam stores it: a copy without fields that are `undefined`. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const frozenCopy = (value: unknown): JsonObject => frozen(plain(value) as JsonObject);

function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null) Object.values(Object.freeze(value)).forEach(frozen);
  return value;
}
