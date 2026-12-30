// The kit's own rules for the four guarded tools: which commands and files ask a person or never run. The guard
// scripts are asked before; the strictest answer of both counts.
//
// Files are looked up on the machine of the call with links followed, so a link with a harmless name leads to no other
// answer. Rules prevent accidents; they are no sandbox: a program that builds a path or a command by itself gets past.

import { posix } from 'node:path';
import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import type { Installation } from '../installation.ts';
import { realPlace } from '../roam-settings.ts';
import type { GuardedTool } from '../tool-rules.ts';
import { checkCommand, type Finding, glob, type Local, type Touch } from './check-command.ts';
import { DEVICES, OPEN_FOLDERS, SECRET_FILES, SECRET_FOLDERS } from './command-rules.ts';
import { DOTENV, RISKS } from './risks.ts';

/** `reasons` complete "because …"; `risks` are the texts of what makes it high-risk. */
export type Ruled = { readonly verdict: 'allow' | 'ask' | 'deny'; readonly reasons: readonly string[]; readonly risks: readonly string[] };

type Call = {
  readonly tool: GuardedTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The file of a `read`, `write` or `edit`, in full. */
  readonly path: string | undefined;
  readonly env: ExecutionEnv;
  readonly at: Installation;
};

/** More files than this are more than a person can follow: the owner decides. All of them are looked up even so. */
const MAX_FILES = 1_000;
const AT_ONCE = 16;
const MAX_NAMED = 3;

export async function checkRules({ tool, arguments: args, path, env, at }: Call, context: Context): Promise<Ruled> {
  const cwd = env.cwd.replace(/(.)\/+$/, '$1');
  const work = [...new Set([cwd, (await followed(env, cwd, context)) ?? cwd])];
  if (tool !== 'bash') {
    return ruled(await fileFindings([{ path: path!, named: path!, writes: tool !== 'read', sure: true, contents: true }], work, env, at, context));
  }
  const { findings, touches, locals } = checkCommand(String(args.command), cwd, at.home, work.at(-1));
  return ruled([...findings, ...(await localFindings(locals, work, env, context)), ...(await fileFindings(touches, work, env, at, context))]);
}

/** Folders that are not in the working folder, as the command says: what is installed there is for more than this project. */
async function localFindings(locals: readonly Local[], work: readonly string[], env: ExecutionEnv, context: Context): Promise<readonly Finding[]> {
  const findings = await inTurn(locals, async ({ named, environment }): Promise<readonly Finding[]> => {
    const real = await followed(env, named, context);
    const elsewhere = (why: string): readonly Finding[] => [{ verdict: 'ask', reason: `installs programs, and ${posix.normalize(named)} ${why}`, risk: 'machine' }];
    if (real === undefined || !work.some((folder) => isWithin(real, folder))) return elsewhere('leads out of this project');
    // One that is not there yet is made in this project.
    const [folder, config] = environment ? await Promise.all([env.exists(real, context), env.exists(`${real}/pyvenv.cfg`, context)]) : [];
    return folder !== undefined && !(folder.ok && !folder.value) && !(config!.ok && config!.value) ? elsewhere('is no virtual environment') : [];
  });
  return findings.flat();
}

function ruled(findings: readonly Finding[]): Ruled {
  const denied = findings.filter(({ verdict }) => verdict === 'deny');
  const counted = denied.length > 0 ? denied : findings;
  return {
    verdict: denied.length > 0 ? 'deny' : findings.length > 0 ? 'ask' : 'allow',
    reasons: [...new Set(counted.map(({ reason }) => `it ${reason}`))],
    risks: [...new Set(counted.flatMap(({ risk }) => (risk === undefined ? [] : [RISKS[risk]])))],
  };
}

async function fileFindings(touches: readonly Touch[], work: readonly string[], env: ExecutionEnv, at: Installation, context: Context): Promise<readonly Finding[]> {
  const own = [...work, ...OPEN_FOLDERS];
  const mayWrite = (path: string) => DEVICES.has(path) || path.startsWith('/dev/fd/') || own.some((folder) => isWithin(path, folder));

  const seen = new Map<string, Touch>();
  const deleted: Touch[] = [];
  for (const touch of touches) {
    if (touch.deletes !== undefined) {
      deleted.push(touch);
      continue;
    }
    const known = seen.get(touch.named);
    const either = (name: 'writes' | 'sure' | 'contents') => touch[name] || known?.[name] === true;
    seen.set(touch.named, { path: touch.path, named: touch.named, writes: either('writes'), sure: either('sure'), contents: either('contents') });
  }
  const looked = await inTurn([...seen.values()], async ({ path, named, writes, sure, contents }) => {
    // A pattern is judged by the folder it stands in, and by what it could match.
    const pattern = /[*?[]/.test(path);
    const place = pattern ? folderOf(path) : path;
    const real = await followed(env, pattern ? folderOf(named) : named, context);
    if (!sure) {
      const found = real === undefined ? undefined : await env.exists(real, context);
      if (found?.ok !== true || !found.value) return { findings: [] };
    }
    const names = pattern ? [path, `${real ?? place}${path.slice(place.length)}`] : [path, real ?? path];
    const findings = names.flatMap((name) => secretFinding(name, at.home, pattern, contents));
    // A link that leads nowhere yet may lead anywhere.
    if (!writes || (mayWrite(place) && real !== undefined && mayWrite(real))) return { findings };
    return { findings, outside: real === undefined ? `${path} (a link that leads nowhere yet)` : real === place ? path : `${path} (in truth ${real}${path.slice(place.length)})` };
  });
  const findings = looked.flatMap((each) => each.findings);
  // A link can lead to what may never be deleted.
  const home = await followed(env, at.home, context);
  const places = await inTurn(deleted, async ({ named, deletes }) => {
    const cut = named.lastIndexOf('/');
    // Of a link itself only the link goes.
    if (deletes === 'inside' || cut === named.length - 1) return followed(env, named || '/', context);
    const folder = await followed(env, named.slice(0, cut) || '/', context);
    return folder === undefined ? undefined : posix.join(folder, named.slice(cut + 1));
  });
  for (const real of places) {
    if (real === '/' || real === at.home || (real !== undefined && real === home)) findings.push({ verdict: 'deny', reason: `deletes ${real === '/' ? 'the whole system' : 'the home folder'} (rm)` });
  }
  const outside = [...new Set(looked.flatMap((each) => each.outside ?? []))];
  if (outside.length > 0) {
    const more = outside.length > MAX_NAMED ? ` and ${outside.length - MAX_NAMED} more` : '';
    findings.push({ verdict: 'ask', reason: `can write to ${outside.slice(0, MAX_NAMED).join(', ')}${more}, outside the folder it works in` });
  }
  if (seen.size > MAX_FILES) findings.push({ verdict: 'ask', reason: 'names more files than a person can check', risk: 'unknown' });
  return findings;
}

/**
 * Where `path` leads, links followed; `undefined` for a link that leads nowhere yet. A `..` behind a link leaves the
 * folder the link leads to.
 */
export async function followed(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
  for (let left = path; ;) {
    const up = /[^/]\/+\.\.(?=\/|$)/.exec(left);
    if (up === null) return realPlace(env, posix.normalize(left), context);
    const real = await realPlace(env, posix.normalize(left.slice(0, up.index + 1)), context);
    if (real === undefined) return undefined;
    left = posix.join(real, '..') + left.slice(up.index + up[0].length);
  }
}

/** `each` for all `items`, a few at a time, with the answers in the order of the items. */
async function inTurn<T, R>(items: readonly T[], each: (item: T) => Promise<R>): Promise<readonly R[]> {
  const answers = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      answers[index] = await each(items[index]!);
    }
  }));
  return answers;
}

/** The folder a pattern stands in: all before the first part with a sign that stands for other names. */
const folderOf = (pattern: string) => pattern.slice(0, pattern.slice(0, pattern.search(/[*?[]/)).lastIndexOf('/')) || '/';
const fold = (path: string) => path.normalize('NFC').toLowerCase();
const isWithin = (path: string, folder: string) => {
  const root = folder.replace(/\/+$/, '');
  return path === root || path.startsWith(`${root}/`) || (root === '' && path.startsWith('/'));
};

/** What makes a file secret. Letter case never matters: on macOS other cases name the same file. */
function secretFinding(name: string, home: string, pattern: boolean, contents: boolean): readonly Finding[] {
  const path = fold(name);
  const at = (rule: string) => fold(rule.replace(/^~(?=\/)/, home));
  for (const folder of SECRET_FOLDERS) if (contents && path === at(folder)) return [{ verdict: 'ask', reason: `names ${name}, a folder of keys`, risk: 'credentials' }];
  for (const { path: secret, except, deny } of SECRET_FILES) {
    if (!glob(at(secret)).test(path) || (except !== undefined && glob(at(except)).test(path))) continue;
    return deny
      ? [{ verdict: 'deny', reason: `names ${name}, which holds sign-ins or keys`, risk: 'credentials' }]
      : [{ verdict: 'ask', reason: DOTENV.replace(/^it /, ''), risk: 'credentials' }];
  }
  if (pattern && contents) {
    // Which files the shell puts in its place is known only then: could it be a secret one?
    const made = globOfShell(path);
    const folder = path.slice(0, path.lastIndexOf('/') + 1);
    // `*` leaves out names that start with a dot.
    const dotted = path[folder.length] === '.';
    const samples = SECRET_FILES.flatMap(({ path: secret }) => {
      const full = at(secret);
      return full.startsWith('*') ? (dotted ? [`${folder}.env`, `${folder}.env.local`, `${folder}.envrc`] : []) : [full.replace(/\*/g, 'x'), full.replace(/id_\*/, 'id_ed25519')];
    });
    return samples.some((sample) => made.test(sample)) ? [{ verdict: 'ask', reason: `names ${name}, which may match files with secrets`, risk: 'credentials' }] : [];
  }
  return [];
}

/** A pattern of the shell for one path; `*` never crosses a folder. A bracket that is never closed stands for itself. */
function globOfShell(pattern: string): RegExp {
  const parts = pattern.split(/(\*+|\?|\[[^\]/]+\])/).map((part) => {
    if (part.startsWith('*')) return '[^/]*';
    if (part === '?' || /^\[.+\]$/.test(part)) return '[^/]';
    return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('')}$`, 's');
}
