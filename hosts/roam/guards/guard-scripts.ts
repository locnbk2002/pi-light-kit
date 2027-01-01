// The kit's guard scripts in the Pi CLI's order, and what their answers mean. The scripts are the ones the CLI runs,
// unchanged; extensions/kit-runtime/index.ts is the CLI's side. No import of Pi Roam: the caller starts the processes.

import type { GuardedTool } from './tool-rules.ts';

/** One script in extensions/kit-runtime/hooks. */
export type Guard = {
  readonly id: string;
  /**
   * Whether a guard that fails, hangs or answers nonsense blocks the call. Such a guard runs with
   * `security-sentinel.cjs`, because the scripts themselves let a call through when they crash.
   */
  readonly required: boolean;
};

const NAMING: Guard = { id: 'descriptive-name.cjs', required: false };
export const PRIVACY: Guard = { id: 'privacy-block.cjs', required: true };
const SCOUT: Guard = { id: 'scout-block.cjs', required: true };
// The CLI lets a broken one through; without a person at the keyboard it blocks here.
const DESTRUCTIVE: Guard = { id: 'destructive-command-guard.cjs', required: true };
const CONTEXT: Guard = { id: 'context-firewall.cjs', required: false };

/** The scripts for each tool, in the order of hooks.json; a test compares the two. */
export const GUARDS: Readonly<Record<GuardedTool, readonly Guard[]>> = {
  read: [PRIVACY, SCOUT, CONTEXT],
  write: [NAMING, PRIVACY],
  edit: [PRIVACY],
  bash: [PRIVACY, SCOUT, DESTRUCTIVE, CONTEXT],
};

/** The tools' names as the scripts know them: with another name they check nothing and allow. */
const SCRIPT_TOOL: Readonly<Record<GuardedTool, string>> = { read: 'Read', write: 'Write', edit: 'Edit', bash: 'Bash' };

/**
 * Whether the text of a required script is all there. Each ends with the code that lets a call through after a crash,
 * which `security-sentinel.cjs` turns into a failure; a script cut off anywhere before that is no valid program, or
 * lacks this end. A test tries every place.
 */
export const isWhole = (text: string): boolean => /process\.exit\(0\); \/\/ fail-open[^\n]*\n(?: {2}\}\);\n)?\}\s*$/.test(text);

// The CLI's bounds.
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_WARNING_BYTES = 32 * 1024;

export type Call = {
  readonly tool: GuardedTool;
  readonly id: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly session: string;
  readonly cwd: string;
};

/** What one script did. */
export type Answer = { readonly code: number; readonly stdout: string; readonly stderr: string };

/** Runs a script with `input` on its standard input; rejects when it cannot start, hangs, is lost or says too much. */
export type RunScript = (guard: Guard, input: string) => Promise<Answer>;

export type Outcome = {
  readonly verdict: 'allow' | 'ask' | 'block';
  /** Why it asks or blocks; empty for `allow`. */
  readonly reason: string;
  /** Remarks for the model, in order. */
  readonly warnings: readonly string[];
  /** All the arguments the tool has to run with instead, when a script changed some. */
  readonly arguments?: Readonly<Record<string, unknown>>;
};

/** Runs `guards`, by default all of the tool's, one after another until one blocks. Rejects only with what `stopped` throws. */
export async function runGuards(
  call: Call, run: RunScript, stopped: () => void = () => {}, guards: readonly Guard[] = GUARDS[call.tool],
): Promise<Outcome> {
  const warnings: string[] = [];
  let changed: Record<string, unknown> | undefined;
  const end = (verdict: Outcome['verdict'], reason = ''): Outcome =>
    ({ verdict, reason, warnings, ...(changed === undefined ? {} : { arguments: changed }) });
  let question = '';
  for (const guard of guards) {
    let found: Interpreted;
    try {
      found = interpret(guard, await run(guard, payloadOf(call, changed ?? call.arguments)));
    } catch (error) {
      stopped();
      if (!guard.required) continue;
      return end('block', `The guard ${guard.id} failed, so the call did not run: ${messageOf(error)}`);
    }
    stopped();
    if (found.warning !== '' && Buffer.byteLength(found.warning) <= MAX_WARNING_BYTES) warnings.push(found.warning);
    if (found.verdict === 'block') return end('block', found.reason);
    // The later guards still run: a person should not be asked about a call that is blocked anyway.
    if (found.verdict === 'ask') question = found.reason;
    if (found.arguments !== undefined) changed = { ...call.arguments, ...changed, ...found.arguments };
  }
  return question === '' ? end('allow') : end('ask', question);
}

/** The scripts' input. They allow what they cannot parse, so it must be whole and valid. */
function payloadOf(call: Call, input: Readonly<Record<string, unknown>>): string {
  const payload = JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: call.session, cwd: call.cwd,
    tool_name: SCRIPT_TOOL[call.tool], tool_input: input, tool_use_id: call.id,
  });
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) throw new Error('the call is too large to check');
  return payload;
}

type Interpreted = {
  readonly verdict: Outcome['verdict'];
  readonly reason: string;
  readonly warning: string;
  readonly arguments?: Record<string, unknown>;
};

/** Reads one answer. For a required guard, whatever is no known answer throws. */
export function interpret(guard: Guard, { code, stdout, stderr }: Answer): Interpreted {
  const text = stdout.trim();
  const value = text === '' ? {} : parseObject(text);
  if (value === undefined && guard.required && code !== 2) throw new Error('its answer is not valid');
  const specific = asObject(value?.hookSpecificOutput) ?? {};
  // As the CLI does, an optional guard's plain text is its remark.
  const warning = firstText(specific.additionalContext, value?.additionalContext, value?.systemMessage, value === undefined ? text : '');
  const refused = value?.decision === 'block' || value?.continue === false || specific.permissionDecision === 'deny';
  if (code === 2 || refused) {
    const reason = firstText(value?.reason, specific.permissionDecisionReason, stderr.trim(), text) || `${guard.id} blocked the call`;
    const files = guard.id === PRIVACY.id ? privacyQuestion(reason) : undefined;
    return files === undefined ? { verdict: 'block', reason, warning } : { verdict: 'ask', reason: files, warning };
  }
  if (code !== 0) throw new Error(`it ended with exit code ${code}`);
  const updated = asObject(specific.updatedInput) ?? asObject(value?.updatedInput);
  if (updated !== undefined && guard.id === PRIVACY.id) {
    // Only an `APPROVED:` retry makes this guard change a call, and the model writes that marker itself. In the CLI the
    // person reads along; here only the person's own answer counts.
    return { verdict: 'block', reason: 'The APPROVED: marker does not count in Pi Roam. Make the call with the plain path.', warning };
  }
  return { verdict: 'allow', reason: '', warning, ...(updated === undefined ? {} : { arguments: updated }) };
}

const PROMPT = /^@@PRIVACY_PROMPT_START@@\n([\s\S]*?)\n@@PRIVACY_PROMPT_END@@$/m;

/** What the privacy guard wants a person to decide, or `undefined` when it refuses outright. */
function privacyQuestion(message: string): string | undefined {
  const prompt = PROMPT.exec(message);
  if (prompt === null || asObject(parseObject(prompt[1]!)?.question) === undefined) return undefined;
  // The files stand above the prompt, one per line, with control characters taken out by the guard.
  const files = [...message.slice(0, prompt.index).matchAll(/^ {2}File: (.+) \((\w+)\)$/gm)];
  if (files.length === 0) return undefined;
  return `it would ${files.map(([, file, operation]) => `${operation} ${file}`).join(', ')}, which may hold secrets`;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const firstText = (...values: readonly unknown[]): string =>
  values.find((value): value is string => typeof value === 'string' && value !== '') ?? '';

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
