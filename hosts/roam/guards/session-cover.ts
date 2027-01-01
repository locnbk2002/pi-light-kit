// What a yes for a whole session would cover ("Allow in this session"), and what tells of a later call whether one covers
// it. For ordinary questions of `bash`, `read`, `write` and `edit`, and for a command that is the owner's question only
// because nobody can tell what it does: gate.ts decides that. Nothing here lets a call run: the server keeps what people allowed and compares (../approvals).

import { readdir } from 'node:fs/promises';
import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import type { Cover, CoveredCall } from '../approvals/contract.ts';
import { digestOf } from '../approvals/digest.ts';
import { isWithin, ownFolders, type Places, placeSeen } from './roam-settings.ts';
import { glob } from './rules/check-command.ts';
import { SECRET_FILES, SECRET_FOLDERS } from './rules/command-rules.ts';
import type { GuardedTool } from './tool-rules.ts';

/** `offered`: what the person may allow; left out where a folder is too much to give at once, and then nothing covers it. */
export type SessionCover = { readonly call: CoveredCall; readonly offered?: Cover };

type Call = {
  readonly tool: GuardedTool;
  /** Everything it runs with. */
  readonly arguments: JsonObject;
  /** Where the folder it works in leads, links followed. */
  readonly folder: string;
  readonly location: Location;
  /** Where the path of a file tool leads, links followed. */
  readonly target: string | undefined;
  /** The kinds of the reasons it asks for. */
  readonly kinds: readonly string[];
  /** Only the owner may allow it. */
  readonly ownerOnly?: boolean;
};

export async function sessionCover(
  { tool, arguments: args, folder: real, location, target, kinds: given, ownerOnly = false }: Call, places: () => Promise<Places>, context: Context,
): Promise<SessionCover> {
  const machine = String(location.machine);
  const kinds = [...given];
  if (tool === 'bash' || target === undefined) {
    // The folder by its name and by where that leads: a link on the way may be turned.
    const call = { key: digestOf({ tool, arguments: args, machine, folder: location.folder, real }), kinds, ...(ownerOnly ? { ownerOnly } : {}) };
    return { call, offered: call };
  }
  const changes = tool !== 'read';
  const key = digestOf({ files: changes ? 'change' : 'read', machine });
  const top = await topFolder(target, await places(), context);
  if (top === undefined) return { call: { key, kinds, file: target } };
  return { call: { key, kinds, file: target, top }, offered: { key, kinds, files: { folder: folderOf(target), changes } } };
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

/**
 * The highest folder above `file` that one yes may cover now, with every folder between them; `undefined` when not even
 * its own may be. A yes for a folder counts only up to there, so it stops counting when a secret comes into the folder.
 */
async function topFolder(file: string, places: Places, context: Context): Promise<string | undefined> {
  const mayBeGiven = await folderRules(places, context);
  let top: string | undefined;
  for (let folder = folderOf(file); await mayBeGiven(folder); folder = folderOf(folder)) top = folder;
  return top;
}

/** Whether a yes for `folder` may count for `file` in this moment. Looks only at this machine's files. */
export async function mayCover(folder: string, file: string, places: Places, context: Context): Promise<boolean> {
  const top = await topFolder(file, places, context);
  return top !== undefined && `${folder}/`.startsWith(`${top}/`);
}

/** Folders of the operating system, with everything below. */
const SYSTEM = [
  '/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/nix', '/opt', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var',
  '/Applications', '/Library', '/System', '/cores', '/private',
];
/** Places in there for the files of people: what is plugged in, and temporary files. */
const NOT_SYSTEM = ['/run/media', '/var/tmp', '/var/folders', '/private/tmp', '/private/var/tmp', '/private/var/folders'];
/** Pi's own folder, in the home folder and in projects. */
const PI = '.pi';
/** Files that change what the guards do, by their names. */
const SETTINGS = new Set([PI, '.pikit.json', '.pikitignore', 'pi.json']);

/** The secret files that may lie anywhere, by their names. */
const ANYWHERE = SECRET_FILES.filter(({ path }) => path.startsWith('*')).map(({ path, except }) => ({ secret: glob(path), except: except === undefined ? undefined : glob(except) }));
/** Where the others lie: the folder in front of the first name that varies. */
const FIXED = [...SECRET_FOLDERS, ...SECRET_FILES.flatMap(({ path }) => (path.startsWith('~/') ? path.replace(/\/[^/*]*(?:\*.*)?$/, '') : []))];

/** Tells whether one yes may cover all files in a folder and below it. A secret file below asks for itself in any case. */
async function folderRules(places: Places, context: Context): Promise<(folder: string) => Promise<boolean>> {
  const { home } = places;
  const homes = [home, await placeSeen(home, context)];
  const own = [`${home}/${PI}`, ...FIXED.map((path) => path.replace(/^~/, home))];
  const others = [...own, ...(await Promise.all(own.map((path) => placeSeen(path, context)))), ...(await ownFolders(places, context))];
  return async (folder) => {
    context.abortSignal?.throwIfAborted();
    if (folder === '/' || homes.some((one) => isWithin(one, folder)) || !allowedPlace(folder)) return false;
    return !others.some((other) => isWithin(folder, other) || isWithin(other, folder)) && holdsNothingSpecial(folder);
  };
}

function allowedPlace(folder: string): boolean {
  if (SYSTEM.some((one) => isWithin(folder, one)) && !NOT_SYSTEM.some((one) => isWithin(folder, one))) return false;
  return !folder.toLowerCase().split('/').includes(PI);
}

/** No file with secrets and none that changes what the guards do, directly in it. */
async function holdsNothingSpecial(folder: string): Promise<boolean> {
  try {
    return !(await readdir(folder)).map((name) => name.toLowerCase())
      .some((name) => SETTINGS.has(name) || ANYWHERE.some(({ secret, except }) => secret.test(name) && !except?.test(name)));
  } catch (error) {
    // One that is still to be made holds nothing. What else cannot be read may hold anything.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
