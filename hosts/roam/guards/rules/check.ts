// The kit's own rules for the four guarded tools: which commands and files ask a person or never run. The guard
// scripts are asked before; the strictest answer of both counts.
//
// Files are looked up on the machine of the call with links followed, so a link with a harmless name leads to no other
// answer. Rules prevent accidents; they are no sandbox: a program that builds a path or a command by itself gets past.

import { posix } from 'node:path';
import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { isInKitSkills, placeSeen } from '../roam-settings.ts';
import type { GuardedTool } from '../tool-rules.ts';
import { checkCommand, type Finding, glob, type Local, type Touch } from './check-command.ts';
import { DEVICES, OPEN_FOLDERS, SECRET_FILES, SECRET_FOLDERS } from './command-rules.ts';
import { namesOnceOnly } from './once-only.ts';
import { DOTENV, KEY_FOLDER, MAY_MATCH_SECRETS, RISKS } from './risks.ts';

/** `reasons` complete "because …"; `risks` are the texts of what makes it high-risk. */
export type Ruled = {
  readonly verdict: 'allow' | 'ask' | 'deny';
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  /**
   * The kinds of the reasons, to tell whether a person knew of them when they allowed something for a whole session. A
   * file tool writes outside the working folder, wherever that is; a command writes to the places its question named.
   * `undefined` when the question could not name them all, and for a command nobody can read for sure that names
   * something which is asked about each time.
   */
  readonly kinds: readonly string[] | undefined;
};

type Call = {
  readonly tool: GuardedTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The file of a `read`, `write` or `edit`, in full. */
  readonly path: string | undefined;
  readonly env: ExecutionEnv;
  readonly home: string;
  /** The folders in which each folder is a plugin: writing its files asks nobody, because only an apply runs them. */
  readonly pluginsIn?: readonly string[];
  /** The kit's folder: running a script of its skills changes none of them. */
  readonly kit?: string;
  /** Folders in which a person let this session change files. */
  readonly allowed?: readonly string[];
};

/** More files than this are more than a person can follow: the owner decides. All of them are looked up even so. */
const MAX_FILES = 1_000;
const AT_ONCE = 16;
const MAX_NAMED = 3;

export async function checkRules({ tool, arguments: args, path, env, home, kit, pluginsIn = [], allowed = [] }: Call, context: Context): Promise<Ruled> {
  const cwd = env.cwd.replace(/(.)\/+$/, '$1');
  const work = [...new Set([cwd, await placeSeen(cwd, context)])];
  const plugins = [...new Set([...pluginsIn, ...(await Promise.all(pluginsIn.map((folder) => placeSeen(folder, context))))])];
  const own = [...work, ...allowed, ...OPEN_FOLDERS];
  const mayWrite = (at: string) => DEVICES.has(at) || at.startsWith('/dev/fd/') || own.some((folder) => isWithin(at, folder))
    || plugins.some((folder) => isWithin(at, folder) && /^\/[^/]+\/[^/]/.test(at.slice(folder.length)));
  if (tool !== 'bash') {
    return ruled(tool, await fileFindings([{ path: path!, named: path!, writes: tool !== 'read', sure: true, contents: true }], mayWrite, env, home, context));
  }
  const { findings, touches, locals } = checkCommand(String(args.command), cwd, home, work.at(-1));
  const used = await inTurn(touches, async (touch) =>
    (touch.script === true && touch.writes && kit !== undefined && (await isInKitSkills(touch.named, kit, context)) ? { ...touch, writes: false } : touch));
  const all = ruled(tool, [...findings, ...(await localFindings(locals, work, env, context)), ...(await fileFindings(used, mayWrite, env, home, context))]);
  return all.risks.includes(RISKS.unclear) && namesOnceOnly(String(args.command)) ? { ...all, kinds: undefined } : all;
}

/** Folders that are not in the working folder, as the command says: what is installed there is for more than this project. */
async function localFindings(locals: readonly Local[], work: readonly string[], env: ExecutionEnv, context: Context): Promise<readonly Finding[]> {
  const findings = await inTurn(locals, async ({ named, environment }): Promise<readonly Finding[]> => {
    const real = await placeSeen(named, context);
    const elsewhere = (why: string): readonly Finding[] => [{ verdict: 'ask', reason: `installs programs, and ${posix.normalize(named)} ${why}`, risk: 'machine' }];
    if (!work.some((folder) => isWithin(real, folder))) return elsewhere('leads out of this project');
    // One that is not there yet is made in this project.
    const [folder, config] = environment ? await Promise.all([env.exists(real, context), env.exists(`${real}/pyvenv.cfg`, context)]) : [];
    return folder !== undefined && !(folder.ok && !folder.value) && !(config!.ok && config!.value) ? elsewhere('is no virtual environment') : [];
  });
  return findings.flat();
}

function ruled(tool: GuardedTool, findings: readonly Finding[]): Ruled {
  const denied = findings.filter(({ verdict }) => verdict === 'deny');
  const counted = denied.length > 0 ? denied : findings;
  return {
    verdict: denied.length > 0 ? 'deny' : findings.length > 0 ? 'ask' : 'allow',
    reasons: [...new Set(counted.map(({ reason }) => `it ${reason}`))],
    risks: [...new Set(counted.flatMap(({ risk }) => (risk === undefined ? [] : [RISKS[risk]])))],
    kinds: tool === 'bash' && counted.some(({ places = [] }) => places.length > MAX_NAMED) ? undefined : [...new Set(counted.flatMap(({ reason, places }) =>
      (places === undefined ? [reason] : tool === 'bash' ? places.map((place) => `writes to ${place}`) : ['writes outside the working folder'])))],
  };
}

async function fileFindings(
  touches: readonly Touch[], mayWrite: (path: string) => boolean, env: ExecutionEnv, home: string, context: Context,
): Promise<readonly Finding[]> {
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
    const real = await placeSeen(pattern ? folderOf(named) : named, context);
    if (!sure) {
      const found = await env.exists(real, context);
      if (!found.ok || !found.value) return { findings: [] };
    }
    const names = pattern ? [path, `${real}${path.slice(place.length)}`] : [path, real];
    const findings = names.flatMap((name) => secretFinding(name, home, pattern, contents));
    if (!writes || (mayWrite(place) && mayWrite(real))) return { findings };
    const leads = `${real}${path.slice(place.length)}`;
    return { findings, outside: real === place ? path : `${path} (in truth ${leads})`, leads };
  });
  const findings = looked.flatMap((each) => each.findings);
  // A link can lead to what may never be deleted.
  const realHome = await placeSeen(home, context);
  const places = await inTurn(deleted, async ({ named, deletes }) => {
    const cut = named.lastIndexOf('/');
    // Of a link itself only the link goes.
    if (deletes === 'inside' || cut === named.length - 1) return placeSeen(named || '/', context);
    const folder = await placeSeen(named.slice(0, cut) || '/', context);
    return posix.join(folder, named.slice(cut + 1));
  });
  for (const real of places) {
    if (real === '/' || real === home || real === realHome) findings.push({ verdict: 'deny', reason: `deletes ${real === '/' ? 'the whole system' : 'the home folder'} (rm)` });
  }
  const outside = [...new Set(looked.flatMap((each) => each.outside ?? []))];
  if (outside.length > 0) {
    const more = outside.length > MAX_NAMED ? ` and ${outside.length - MAX_NAMED} more` : '';
    findings.push({ verdict: 'ask', reason: `can write to ${outside.slice(0, MAX_NAMED).join(', ')}${more}, outside the folder it works in`, places: [...new Set(looked.flatMap((each) => each.leads ?? []))] });
  }
  if (seen.size > MAX_FILES) findings.push({ verdict: 'ask', reason: 'names more files than a person can check', risk: 'unclear' });
  return findings;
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
  for (const folder of SECRET_FOLDERS) if (contents && path === at(folder)) return [{ verdict: 'ask', reason: `names ${name}, ${KEY_FOLDER}`, risk: 'credentials' }];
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
    return samples.some((sample) => made.test(sample)) ? [{ verdict: 'ask', reason: `names ${name}, ${MAY_MATCH_SECRETS}`, risk: 'credentials' }] : [];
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
