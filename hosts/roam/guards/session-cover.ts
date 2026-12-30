// What a yes for a whole session would cover ("Allow in this session"), and what tells of a later call whether one covers
// it. Only for ordinary questions of `bash`, `read`, `write` and `edit`: gate.ts decides that. Nothing here lets a call
// run: the server keeps what people allowed and compares (../approvals).

import { readdir } from 'node:fs/promises';
import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import type { Cover, CoveredCall } from '../approvals/contract.ts';
import { digestOf } from '../approvals/digest.ts';
import { isWithin, ownFolders, type Places, placeSeen, realPlace } from './roam-settings.ts';
import { glob } from './rules/check-command.ts';
import { SECRET_FILES, SECRET_FOLDERS } from './rules/command-rules.ts';
import type { GuardedTool } from './tool-rules.ts';

/** `offered`: what the person may allow; left out where a folder is too much to give at once. */
export type SessionCover = { readonly call: CoveredCall; readonly offered?: Cover };

type Call = {
  readonly tool: GuardedTool;
  /** Everything it runs with. */
  readonly arguments: JsonObject;
  /** The folder it works in. */
  readonly cwd: string;
  readonly location: Location;
  /** Where the path of a file tool leads, links followed. */
  readonly target: string | undefined;
  /** The kinds of the reasons it asks for. */
  readonly kinds: readonly string[];
};

export async function sessionCover(
  { tool, arguments: args, cwd, location, target, kinds: given }: Call, places: () => Promise<Places>, context: Context,
): Promise<SessionCover> {
  const machine = String(location.machine);
  const kinds = [...given];
  if (tool === 'bash' || target === undefined) {
    // The folder by its name and by where that leads: a link on the way may be turned.
    const call = { key: digestOf({ tool, arguments: args, machine, folder: location.folder, real: await realPlace(cwd, context) }), kinds };
    return { call, offered: call };
  }
  const changes = tool !== 'read';
  const key = digestOf({ files: changes ? 'change' : 'read', machine });
  const call = { key, kinds, file: target };
  const folder = target.slice(0, target.lastIndexOf('/')) || '/';
  return (await mayBeGiven(folder, await places(), context)) ? { call, offered: { key, kinds, files: { folder, changes } } } : { call };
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

/** Whether one yes may cover all files in `folder` and below it. A secret file below asks for itself in any case. */
async function mayBeGiven(folder: string, places: Places, context: Context): Promise<boolean> {
  const { home } = places;
  if (folder === '/' || isWithin(home, folder) || isWithin(await placeSeen(home, context), folder)) return false;
  if (SYSTEM.some((one) => isWithin(folder, one)) && !NOT_SYSTEM.some((one) => isWithin(folder, one))) return false;
  if (folder.toLowerCase().split('/').includes(PI)) return false;
  const own = [`${home}/${PI}`, ...FIXED.map((path) => path.replace(/^~/, home))];
  const others = [...own, ...(await Promise.all(own.map((path) => placeSeen(path, context)))), ...(await ownFolders(places, context))];
  if (others.some((other) => isWithin(folder, other) || isWithin(other, folder))) return false;
  try {
    return !(await readdir(folder)).map((name) => name.toLowerCase())
      .some((name) => SETTINGS.has(name) || ANYWHERE.some(({ secret, except }) => secret.test(name) && !except?.test(name)));
  } catch (error) {
    // One that is still to be made holds nothing. What else cannot be read may hold anything.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
