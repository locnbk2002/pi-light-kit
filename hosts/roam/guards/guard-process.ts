// Runs one guard script as a process of its own on the machine and in the folder of a call. Its input goes in through a
// pipe, its environment is built from nothing, and it is killed with everything it started when its time is up, when it
// says too much, or when the run is stopped.

import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import type { MachineProcess, MachineProcessOptions } from '@earendil-works/pi-roam/v1/worker/environments';
import { type Answer, type Guard, MAX_OUTPUT_BYTES, type RunScript } from './guard-scripts.ts';
import { guardFolder, type Installation } from './installation.ts';

export type StartProcess = (env: ExecutionEnv, options: MachineProcessOptions, context: Context) => Promise<MachineProcess>;

/** The CLI's limits: for one guard, and for all guards of a call together. */
export type Limits = { readonly guardMs: number; readonly callMs: number };
export const LIMITS: Limits = { guardMs: 5_000, callMs: 10_000 };

/** The command line of `guard`, with `env -i`: a program on a machine otherwise gets all variables of Pi Roam's own. */
export function guardCommand(guard: Guard, at: Installation, session: string): readonly string[] {
  const folder = guardFolder(at.kit);
  const variables = {
    HOME: at.home,
    PATH: `${at.node.slice(0, at.node.lastIndexOf('/')) || '/'}:/usr/bin:/bin`,
    LANG: 'C.UTF-8',
    PI_SESSION_ID: session,
  };
  return [
    '/usr/bin/env', '-i', ...Object.entries(variables).map(([name, value]) => `${name}=${value}`),
    at.node, ...(guard.required ? ['--require', `${folder}/security-sentinel.cjs`] : []), `${folder}/hooks/${guard.id}`,
  ];
}

/** A runner for the guards of one call, all within `limits` from now on. */
export function guardRunner(
  { start, env, at, session, limits }: {
    readonly start: StartProcess;
    readonly env: ExecutionEnv;
    readonly at: Installation;
    readonly session: string;
    readonly limits: Limits;
  },
  context: Context,
): RunScript {
  const end = performance.now() + limits.callMs;
  return async (guard, input) => {
    const ms = Math.min(limits.guardMs, end - performance.now());
    if (ms <= 0) throw new Error(`the guards took longer than ${limits.callMs / 1000} seconds together`);
    return runProcess((options) => start(env, options, context), guardCommand(guard, at, session), input, ms, context.abortSignal);
  };
}

async function runProcess(
  start: (options: MachineProcessOptions) => Promise<MachineProcess>,
  argv: readonly string[],
  input: string,
  ms: number,
  stop: AbortSignal | undefined,
): Promise<Answer> {
  const gaveUp = Promise.withResolvers<never>();
  // Nobody may be waiting when it rejects.
  gaveUp.promise.catch(() => {});
  const stopped = () => gaveUp.reject(new Error('the run was stopped'));
  if (stop?.aborted === true) stopped();
  stop?.addEventListener('abort', stopped, { once: true });
  const timer = setTimeout(() => gaveUp.reject(new Error(`it did not answer within ${(ms / 1000).toFixed(1)} seconds`)), ms);
  let bytes = 0;
  const keepIn = (chunks: Uint8Array[]) => (chunk: Uint8Array) => {
    bytes += chunk.length;
    if (bytes > MAX_OUTPUT_BYTES) gaveUp.reject(new Error('it wrote too much'));
    else chunks.push(chunk);
  };
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const starting = start({ argv, onStdout: keepIn(stdout), onStderr: keepIn(stderr) });
  try {
    const running = await Promise.race([starting, gaveUp.promise]);
    running.write(input);
    running.closeStdin();
    const code = await Promise.race([running.exited, gaveUp.promise]);
    // The last output, which came with the exit, may have been too much.
    if (bytes > MAX_OUTPUT_BYTES) await gaveUp.promise;
    return { code, stdout: textOf(stdout), stderr: textOf(stderr) };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener('abort', stopped);
    // Also one that only starts after everybody gave up on it.
    starting.then((running) => running.close(), () => {});
  }
}

const textOf = (chunks: readonly Uint8Array[]) => Buffer.concat(chunks).toString('utf8');
