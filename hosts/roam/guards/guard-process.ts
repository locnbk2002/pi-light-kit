// Runs one guard script as a process of its own on the machine and in the folder of a call. Its input goes in through a
// pipe, its environment is built from nothing, and it is killed with everything it started when its time is up, when it
// says too much, or when the run is stopped.

import { readFile } from 'node:fs/promises';
import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import type { MachineProcess, MachineProcessOptions } from '@earendil-works/pi-roam/v1/worker/environments';
import type { TimeLeft } from './deadline.ts';
import { type Answer, type Guard, isWhole, MAX_OUTPUT_BYTES, type RunScript } from './guard-scripts.ts';
import { guardFolder, type Installation } from './installation.ts';

export type StartProcess = (env: ExecutionEnv, options: MachineProcessOptions, context: Context) => Promise<MachineProcess>;

export type Limits = {
  /** The CLI's, for one guard and for everything done to check a call. */
  readonly guardMs: number;
  readonly callMs: number;
  /** For looking up a person's answer. Nobody waits for the person here: that is what a sleep is for. */
  readonly answerMs: number;
  /** For the last look at a checked call, right before it runs. */
  readonly runMs: number;
};
export const LIMITS: Limits = { guardMs: 5_000, callMs: 10_000, answerMs: 5_000, runMs: 5_000 };

const guardScript = (guard: Guard, at: Installation) => `${guardFolder(at.kit)}/hooks/${guard.id}`;

/**
 * Starts a program in another folder. The folder and the program are its arguments, never part of this text.
 *
 * With `--require`, Node reads the package.json of the folder it starts in and gives up when that file is broken, for
 * example during a merge. A process of Pi Roam always starts in the folder of the call, so a required guard first goes
 * to the kit's folder, and its preload (security-sentinel.cjs) goes back.
 */
const IN_FOLDER = 'cd -- "$1" || exit 70; shift; exec "$@"';

/** The command line of `guard`, with `env -i`: a program on a machine otherwise gets all variables of Pi Roam's own. */
export function guardCommand(guard: Guard, at: Installation, session: string, cwd: string): readonly string[] {
  const folder = guardFolder(at.kit);
  const variables = {
    HOME: at.home,
    PATH: `${at.node.slice(0, at.node.lastIndexOf('/')) || '/'}:/usr/bin:/bin`,
    LANG: 'C.UTF-8',
    PI_SESSION_ID: session,
  };
  const clean = (more: Readonly<Record<string, string>> = {}) =>
    ['/usr/bin/env', '-i', ...Object.entries({ ...variables, ...more }).map(([name, value]) => `${name}=${value}`)];
  if (!guard.required) return [...clean(), at.node, guardScript(guard, at)];
  // Without it, the preload would leave the guard in the kit's folder.
  if (!cwd.startsWith('/')) throw new Error('the working folder is not a full path');
  return [
    // The inner `env` also drops what the shell sets itself.
    '/usr/bin/env', '-i', '/bin/sh', '-c', IN_FOLDER, 'sh', folder,
    ...clean({ PI_KIT_HOOK_CWD: cwd }), at.node, '--require', `${folder}/security-sentinel.cjs`, guardScript(guard, at),
  ];
}

/** A runner for the guards of one call, each within `guardMs` and all within the time `left` for the check. */
export function guardRunner(
  { start, env, at, session, guardMs, left }: {
    readonly start: StartProcess;
    readonly env: ExecutionEnv;
    readonly at: Installation;
    readonly session: string;
    readonly guardMs: number;
    readonly left: TimeLeft;
  },
  context: Context,
): RunScript {
  return async (guard, input) => {
    // A script that is empty or cut off says nothing and ends well, which would count as "allowed".
    if (guard.required && !isWhole(await readFile(guardScript(guard, at), 'utf8'))) throw new Error('its file is not whole');
    const ms = Math.min(guardMs, left());
    if (ms <= 0) throw new Error('no time was left for it');
    context.abortSignal?.throwIfAborted();
    return runProcess((options) => start(env, options, context), guardCommand(guard, at, session, env.cwd), input, ms, context.abortSignal);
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
