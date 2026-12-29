// Finds calls that would change Pi Roam's own settings, plugins or data: these ask. Those that would change the guards
// themselves are told apart: they never run.
//
// Files (`write`, `edit`) and the paths a command names are compared by their real place, links followed. Otherwise a
// command is only read as text, and in doubt it asks: a rule for accidents, not a sandbox. A command that puts such a
// path together while it runs is not found.

import { readFile, readlink } from 'node:fs/promises';
import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { commandChangesKit, namesKit } from './kit-itself.ts';

/**
 * Pi Roam's folders below the home folder, on Linux and macOS alike. `parents`: whether what removes or moves the folder
 * above one, up to the home folder, counts too (not for the caches, which are made again).
 */
const HOME_FOLDERS: readonly { readonly folder: string; readonly parents: boolean }[] = [
  { folder: '.config/pi', parents: true },
  { folder: '.local/share/pi', parents: true },
  { folder: '.local/state/pi', parents: true },
  { folder: '.cache/pi', parents: false },
  { folder: 'Library/Application Support/Pi', parents: true },
  { folder: 'Library/Logs/Pi', parents: true },
  { folder: 'Library/Caches/Pi', parents: false },
];
/** The device policy's. */
const FIXED_FOLDERS = ['/etc/pi', '/Library/Application Support/Pi'];
/** The kit's own settings, which can switch a guard off, and what its guards remember. */
const KIT_SETTINGS = '.pi/agent/pi-light-kit';
/** Agents read their skills here and run the skills' scripts. */
const SKILLS = '.config/pi/skills';
/**
 * The files of a plugin in one of the Pi's plugin folders, which agents may write. Pi Roam runs none of it before an
 * apply, an install or a restart, and those ask. The plugin's folder as a whole is not meant: that adds or removes one.
 */
const PLUGIN_FILE = /^\/plugins\/[^/]+\/[^/]|^\/server\/[^/]+\/plugins\/[^/]+\/[^/]/;

const PI_ROAM_OWN = "Pi Roam's settings, plugins or data";
const GUARDS_OWN = 'the guards of pi-light-kit';

/** Where things are on this machine, as full paths. */
export type Places = {
  readonly home: string;
  /** The folder the guards run from. */
  readonly kit: string;
  /** The plugins the kit does not work without. */
  readonly requires: readonly string[];
  /** Folders the running Pi uses, wherever it was told to keep them. */
  readonly pi: readonly string[];
};

/** What a call would change; `undefined` when it touches none of this. */
export type Finding = {
  /** In words for a person, after "it". */
  readonly what: string;
  /** Whether it would change the guards themselves. */
  readonly guards: boolean;
} | undefined;

/** Something protected that a word of a command names. */
type Named = { readonly name: string; readonly guards: boolean };
const ofPi = (name: string): Named => ({ name, guards: false });
const ofGuards = (name: string): Named => ({ name, guards: true });
/** A skill's files. */
const IN_SKILLS = ofPi(SKILLS);

/** Lower case: macOS finds `MCP.json` and `~/.Config/Pi` too. */
const fold = (path: string) => path.normalize('NFC').toLowerCase();

export const isWithin = (path: string, folder: string) => {
  const [at, root] = [fold(path), fold(folder).replace(/\/+$/, '')];
  return at === root || at.startsWith(`${root}/`);
};

type Protected = { readonly folder: string; readonly owner: string; readonly parentsUpTo?: string };

/** The one list of protected folders, for files and commands. */
const protectedFolders = ({ home, kit, pi }: Places): readonly Protected[] => [
  { folder: `${home}/${KIT_SETTINGS}`, owner: GUARDS_OWN },
  { folder: kit, owner: GUARDS_OWN },
  ...HOME_FOLDERS.map(({ folder, parents }) => ({ folder: `${home}/${folder}`, owner: PI_ROAM_OWN, ...(parents ? { parentsUpTo: home } : {}) })),
  ...FIXED_FOLDERS.map((folder) => ({ folder, owner: GUARDS_OWN })),
  ...pi.map((folder) => ({ folder, owner: PI_ROAM_OWN })),
];

/** The protected folder that holds `path`, unless it is a plugin's file there. */
function holding(path: string, folders: readonly Protected[]): Protected | undefined {
  const found = folders.filter(({ folder }) => isWithin(path, folder));
  return found.find(({ owner }) => owner === GUARDS_OWN)
    ?? (found.some(({ folder }) => PLUGIN_FILE.test(path.slice(folder.length))) ? undefined : found[0]);
}

/**
 * Whether the file `path` is one where Pi Roam reads which plugins it runs, and names the kit now or would with `text`:
 * then a change may switch the kit off, or put another plugin in its place.
 */
async function decidesOnKit(path: string, text: string, places: Places): Promise<boolean> {
  const name = fold(path).replace(/^.*\//, '');
  if (name === 'plugin.json') return namesKit(text, places.kit);
  if (name !== 'pi.json') return false;
  return namesKit(text, places.kit) || namesKit(await readFile(path, 'utf8').catch(() => ''), places.kit);
}

/**
 * The folders the running Pi uses beyond the usual ones: `workerFolder` is this session's own, two levels below the
 * Pi's data folder, and a Pi started with `--dir` has its settings and logs in there too. The variables are those
 * Pi Roam reads on Linux; a worker has the server's.
 */
export function runningPi(workerFolder: string, variables: Readonly<Record<string, string | undefined>>): readonly string[] {
  const above = workerFolder.split('/').slice(0, -2).join('/');
  const moved = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']
    .flatMap((name) => (variables[name]?.startsWith('/') ? [`${variables[name]}/pi`] : []));
  return [above === '' ? workerFolder : above, ...moved];
}

/** As Linux counts: with more links or characters it opens nothing. */
const MAX_LINKS = 40;
const MAX_PATH = 4096;

/**
 * Where the full path `path` leads on this machine, name by name as the file system goes: a link first, then the `..`
 * behind it. Also when the last parts do not exist yet, and through a link to a file that is still to be made.
 */
export async function realPlace(path: string, context: Context): Promise<string> {
  if (path.length > MAX_PATH) throw new Error('its path is too long');
  const left = path.split('/');
  let at = '';
  let links = 0;
  /** The first name that is not there: nothing below it can be a link. */
  let missing: string | undefined;
  for (let name = left.shift(); name !== undefined; name = left.shift()) {
    if (name === '' || name === '.') continue;
    if (name === '..') {
      at = at.slice(0, Math.max(0, at.lastIndexOf('/')));
      if (missing !== undefined && at.length < missing.length) missing = undefined;
      continue;
    }
    const next = `${at}/${name}`;
    context.abortSignal?.throwIfAborted();
    const target = missing === undefined ? await linkAt(next) : null;
    if (target === null) missing ??= next;
    if (target === null || target === undefined) {
      at = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error(`${path} leads through too many links`);
    if (target.startsWith('/')) at = '';
    left.unshift(...target.split('/'));
  }
  return at || '/';
}

/** What the link `path` says; `undefined` when it is none, `null` when nothing is there. */
async function linkAt(path: string): Promise<string | undefined | null> {
  try {
    return await readlink(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EINVAL') return undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** As `realPlace`; a path that may not be looked at, or is none, counts as written. */
async function placeSeen(path: string, context: Context): Promise<string> {
  try {
    return await realPlace(path, context);
  } catch {
    context.abortSignal?.throwIfAborted();
    return withoutDots(path);
  }
}

/** The protected folders, each also with its links followed: a folder may itself be a link. */
async function realFolders(places: Places, context: Context): Promise<readonly Protected[]> {
  const folders = protectedFolders(places);
  const real = await Promise.all(folders.map(async (one) => {
    const folder = await placeSeen(one.folder, context);
    return folder === one.folder ? [] : [{ folder, owner: one.owner }];
  }));
  return [...folders, ...real.flat()];
}

/** What writing `text` to `path`, the full path the tool will write, would change; `real` is where it leads. */
export async function settingsFile(path: string, real: string, text: string, places: Places, context: Context): Promise<Finding> {
  const folders = await realFolders(places, context);
  const targets = [...new Set([path, real])];
  const owners = targets.flatMap((target) => holding(target, folders) ?? []);
  const inPi = targets.some((target) => folders.some(({ folder }) => isWithin(target, folder)));
  if (owners.some(({ owner }) => owner === GUARDS_OWN) || (inPi && (await decidesOnKit(real, text, places)))) {
    return { what: `writes ${path}, which decides on ${GUARDS_OWN}`, guards: true };
  }
  if (targets.some((target) => fold(target).endsWith('/mcp.json'))) return { what: `writes ${path}, which can start programs`, guards: false };
  return owners[0] === undefined ? undefined : { what: `writes ${path}, which belongs to ${owners[0].owner}`, guards: false };
}

/**
 * Programs that only print or search what they name. With an option that matches the pattern they write a file or run
 * a program, and then count as any other. `less` and `more` are missing on purpose: they can start programs.
 */
const READERS: Readonly<Record<string, RegExp | null>> = {
  basename: null, cat: null, cd: null, cmp: null, cut: null, diff: null, dirname: null, du: null, echo: null, egrep: null, fgrep: null,
  file: /^-[^-]*C|^--c/,
  find: /^-(?:exec|ok|delete|fprint|fls)/,
  grep: null, head: null, jq: null, ls: null, md5sum: null, nl: null, printf: null, pwd: null, readlink: null, realpath: null,
  rg: /^--(?:pre$|hostname-bin)/,
  sha256sum: null,
  sort: /^-[^-]*[oT]|^--(?:o|co|te)/,
  stat: null, tail: null, test: null, '[': null, tr: null, true: null, wc: null,
};
/** `git` commands that only print, with the options that write a file or run a program. */
const GIT_READERS = new Set(['log', 'grep', 'show', 'diff', 'status', 'blame']);
const GIT_OPTIONS = /^--(?:ou|ext|textc|op)|^-O/;
/** `git` commands that write only git's own data: naming a protected path in their message changes nothing there. */
const GIT_KEEPERS = new Set(['commit', 'add']);
/** Programs that run a skill's script. */
const RUNNERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'tsx']);
/** Programs that run what another program prints: then printing a command is no longer harmless. */
const EXECUTORS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'source', '.', 'xargs', 'parallel', 'tee',
  'node', 'python', 'python3', 'perl', 'ruby']);

/** One part of a command: its program, all its words, the files its output goes to, and the variables set for it. */
type Part = {
  readonly program: string;
  readonly words: readonly string[];
  readonly targets: readonly string[];
  readonly variables: readonly string[];
};

/** Whether `part` only reads, whatever it names. A program by an unusual path or with changed variables may be another. */
function onlyReads({ program, words, variables }: Part, keepers = false): boolean {
  if (/\//.test(words[0]?.replace(/^(?:\/usr)?\/bin\//, '') ?? '')) return false;
  if (variables.some((variable) => !/^(?:LC_\w+|LANG|TZ)=/.test(variable))) return false;
  if (program === 'git') {
    const command = words[1] ?? '';
    return (GIT_READERS.has(command) || (keepers && GIT_KEEPERS.has(command))) && !words.some((word) => GIT_OPTIONS.test(word));
  }
  if (!Object.hasOwn(READERS, program)) return false;
  const options = READERS[program];
  return options === null || options === undefined || !words.some((word) => options.test(word));
}

/** Whether `part` changes to a folder that only the shell knows. */
const isLost = ({ program, words }: Part) => program === 'cd' && words.some((word) => word.replace(HOME, '').includes('$'));

/** What running `command` in the folder of `env` would change. */
export async function settingsCommand(env: ExecutionEnv, command: string, places: Places, context: Context): Promise<Finding> {
  const { parts, unquoted } = partsOf(command, places);
  const lookup = await placeLookup(env, await foldersOf(env.cwd, parts, places, context), command, places, context);
  const nameOf = async (word: string, removes = false): Promise<Named | undefined> => {
    const byText = textFinding(word);
    const onDisk = byText?.guards === true ? undefined : await lookup.find(word, removes);
    return onDisk?.guards === true ? onDisk : (byText ?? onDisk);
  };
  if (lookup.folder !== undefined) {
    const { name, guards } = lookup.folder;
    const other = unquoted.find((part) => part.program !== '' && !onlyReads(part));
    if (other !== undefined) return { what: `runs ${other.program} inside ${name}, which belongs to ${guards ? GUARDS_OWN : PI_ROAM_OWN}`, guards };
  }
  const reads = unquoted.every((part) => part.words.length === 0 || (onlyReads(part, true) && !isLost(part)));
  let first: Finding;
  /** Keeps the most serious finding: one about the guards, else the first. Whether it is one about the guards. */
  const found = (what: string, guards: boolean): boolean => {
    if (guards || first === undefined) first = { what, guards };
    return guards;
  };
  for (const word of (reads ? unquoted : parts).flatMap(({ targets }) => targets)) {
    const named = await nameOf(word);
    if (named !== undefined && found(`writes to ${named.name}`, named.guards)) return first;
  }
  if (reads) return first;
  const executes = parts.some(({ program }) => EXECUTORS.has(program));
  for (const part of parts) {
    const { program, words } = part;
    if (!executes && !isLost(part) && onlyReads(part, true)) continue;
    // What a runner runs: its first word that is no option.
    const script = RUNNERS.has(program) ? words.findIndex((word, index) => index > 0 && !word.startsWith('-')) : -1;
    for (const [index, word] of words.entries()) {
      if (isPiRoam(word)) {
        const changesKit = commandChangesKit(words, { folder: places.kit, requires: places.requires });
        if (found('names the pi-roam command, which can change plugins, settings and who may sign in', changesKit)) return first;
        continue;
      }
      const named = await nameOf(word, program === 'rm' || program === 'rmdir' || (program === 'mv' && index < words.length - 1));
      if (named === undefined || (named === IN_SKILLS && (index === script || onlyReads(part)))) continue;
      if (found(`names ${named.name} in a command that may change it`, named.guards)) return first;
    }
  }
  return first;
}

/** The folders the parts of a command may run in: the call's own, and each one a `cd` names. */
async function foldersOf(cwd: string, parts: readonly Part[], places: Places, context: Context): Promise<readonly string[]> {
  const folders = [cwd];
  for (const { program, words } of parts) {
    if (program !== 'cd' && program !== 'pushd') continue;
    const named = words.slice(1).find((word) => !word.startsWith('-')) ?? '~';
    for (const from of [...folders]) {
      const folder = literalPath(named, from, places.home);
      if (folder === undefined) continue;
      // `cd link/..` goes back to where the link stands, but with `-P` to the folder above the one it leads to.
      for (const one of folder.includes('/..') ? [withoutDots(folder), await placeSeen(folder, context)] : [folder]) {
        if (!folders.includes(one) && folders.length < 16) folders.push(one);
      }
    }
  }
  return folders;
}

/** The ways a command names the home folder. */
const HOME = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/** `word` as a full path, its dots kept, or `undefined` when only the shell knows it. */
function literalPath(word: string, folder: string, home: string): string | undefined {
  const text = word.replace(HOME, () => home);
  if (text === '' || text.startsWith('~') || /[$\0]/.test(text)) return undefined;
  return text.startsWith('/') ? text : `${folder}/${text}`;
}

/** `path` with its dots taken out of the text alone, as a shell's `cd` and Pi Roam's file tools do. */
function withoutDots(path: string): string {
  const names: string[] = [];
  for (const name of path.split('/')) {
    if (name === '..') names.pop();
    else if (name !== '' && name !== '.') names.push(name);
  }
  return `/${names.join('/')}`;
}

/** Looks up which protected place a word of `command` names, seen from any of `folders`. */
async function placeLookup(env: ExecutionEnv, folders: readonly string[], command: string, places: Places, context: Context) {
  const all = await realFolders(places, context);
  /** What stands in each folder, so that only words that name something there are looked up on the disk. */
  const listings = new Map<string, Promise<ReadonlySet<string>>>();
  const namesIn = (folder: string) => {
    const known = listings.get(folder) ?? env.listDir(folder, context)
      .then((list) => new Set(list.ok ? list.value.map(({ name }) => fold(name)) : []));
    listings.set(folder, known);
    return known;
  };
  const ownerOf = (at: string) => {
    const found = holding(at, all);
    return found?.owner === GUARDS_OWN && isWithin(at, `${places.kit}/skills`) ? undefined : found;
  };
  const judge = async (path: string, removes: boolean): Promise<Named | undefined> => {
    const skills = `${places.home}/${SKILLS}`;
    for (const at of new Set([withoutDots(path), await placeSeen(path, context)])) {
      if (isWithin(at, skills) && !isWithin(skills, at)) return IN_SKILLS;
      // In a protected folder, or a folder above one.
      const found = ownerOf(at) ?? all.find(({ folder, owner, parentsUpTo: top }) => isWithin(folder, at)
        && ((removes && owner === GUARDS_OWN) || (top !== undefined && isWithin(at, top) && !isWithin(top, at))));
      if (found?.owner === GUARDS_OWN) return ofGuards(found.folder);
      if (all.some(({ folder }) => isWithin(at, folder)) && (await decidesOnKit(at, command, places))) return ofGuards(at);
      if (found !== undefined) return ofPi(found.folder);
    }
    return undefined;
  };
  const inside = await Promise.all(folders.map(async (folder) => {
    // Inside a plugin's folder its files are meant.
    const owner = ownerOf(`${folder}/.`) ?? ownerOf(`${await placeSeen(folder, context)}/.`);
    return owner === undefined ? undefined : { name: folder, guards: owner.owner === GUARDS_OWN };
  }));
  const find = async (named: string, removes: boolean): Promise<Named | undefined> => {
    const isFull = named.startsWith('/') || HOME.test(named);
    for (const folder of isFull ? folders.slice(0, 1) : folders) {
      const path = literalPath(named, folder, places.home);
      if (path === undefined) return undefined;
      if (!isFull) {
        // Most words of a command name no file. One that does not exist here cannot lead away through a link.
        const first = named.split('/').find((name) => name !== '' && name !== '.');
        const at = withoutDots(path);
        const within = all.some((one) => isWithin(at, one.folder) || isWithin(one.folder, at));
        if (!within && first !== undefined && first !== '..' && !(await namesIn(folder)).has(fold(first))) continue;
      }
      const found = await judge(path, removes);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  /** What each word names: a long command says the same again and again. */
  const known = new Map<string, Promise<Named | undefined>>();
  const findOnce = (word: string, removes: boolean) => {
    const key = `${removes} ${word}`;
    const answer = known.get(key) ?? find(word, removes);
    known.set(key, answer);
    return answer;
  };
  return {
    folder: inside.find((folder) => folder !== undefined),
    find: async (word: string, removes = false): Promise<Named | undefined> => {
      // A pattern counts as the folder it stands in; in quotes it is a name like any other.
      const cut = word.search(/[*?[]/);
      if (cut < 0) return findOnce(word, removes);
      return (await findOnce(word.slice(0, word.lastIndexOf('/', cut) + 1) || '.', false)) ?? findOnce(word, removes);
    },
  };
}

/** A pattern for exactly `text`. */
const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern for any of `folders`, in the spelling `textFinding` compares. */
const anyOf = (folders: readonly string[]) =>
  folders.map((folder) => literally(fold(folder).replaceAll(' ', '_'))).join('|');
/** Protected folders below a home folder, also behind a variable only the shell knows. */
const NAMED = new RegExp(`(?:^|/)(?:${anyOf(HOME_FOLDERS.map(({ folder }) => folder))})(?:/|$)`);
/** A folder above one, or a pattern in there. `Library` alone is too common a name. */
const NAMED_ABOVE = new RegExp(`(?:^|/)(?:${anyOf(['.config', '.local', '.local/share', '.local/state', 'Library/Application Support', 'Library/Logs'])})(?:/?$|/[^/]*[*?[])`);

/** What `word` names by its text alone, wherever its beginning leads. */
function textFinding(word: string): Named | undefined {
  const text = fold(word).replace(/\/(?:\.?\/)+/g, '/').replaceAll('application support', 'application_support');
  if (/(?:^|\/)mcp\.json$/.test(text)) return ofPi('mcp.json');
  if (/xdg_(?:config|data|state|cache)_home/.test(text)) return ofPi("a folder of Pi Roam's settings or data");
  if (/^~|\$/.test(word.replace(HOME, '')) && text.includes('/..') && /\.config|\.local|\.pi\//.test(text)) return ofPi('a path that leaves the folder it names');
  if (/(?:^|\/)\.config\/pi\/skills\/./.test(text)) return IN_SKILLS;
  // The place on the disk decides.
  if (/(?:^|\/)\.config\/pi\/(?:server\/[^/]+\/)?plugins\/[^/]+\/[^/]/.test(text)) return undefined;
  if (NAMED.test(text) || NAMED_ABOVE.test(text)) return ofPi(word);
  if (/^\/(?:private\/)?etc\/pi(?:\/|$)/.test(text)) return ofGuards("Pi Roam's device policy");
  if (/(?:^|\/)pi-light-kit(?:\/\.pikit|\/state|\/?$)/.test(text) && text.includes('.pi/agent')) return ofGuards("the guards' settings");
  if (/(?:^|\/)\.pikit(?:\.json|ignore)$/.test(text) || text.includes('pi_kit_home')) return ofGuards("the guards' settings");
  return undefined;
}

/** Whether `word` names the `pi-roam` program or package. */
const isPiRoam = (word: string) => /(?:^|[/@])pi-roam(?:\.(?:js|cmd|exe|ps1))?(?:@[^/]*)?$/.test(fold(word));

/**
 * Signs in quotes are characters of a name, not the shell's. They pass through the splitting as characters of Unicode's
 * private area, and come back in the finished words.
 */
const hide = (text: string) => text.replace(/[\s;&|(){}`<>=,:#"'\\]/g, (sign) => String.fromCharCode(0xe000 + sign.charCodeAt(0)));
const shown = (text: string) => text.replace(/[\ue000-\ue07f]/g, (sign) => String.fromCharCode(sign.charCodeAt(0) - 0xe000));

/** `text` as the shell reads it, without comments and with what is quoted hidden; `undefined` when a quote stays open. */
function unquote(text: string): string | undefined {
  // Pieces, because looking at the end of a long text again and again is slow.
  const out: string[] = [];
  for (let at = 0; at < text.length; at++) {
    const sign = text[at]!;
    if (sign === '\\') out.push(hide(text[++at] ?? ''));
    else if (sign === '#' && /^$|[\s;&|(]$/.test(out.at(-1) ?? '')) at = nextOr(text.indexOf('\n', at), text.length) - 1;
    else if (sign !== "'" && sign !== '"') out.push(sign);
    else {
      const quoted = sign === "'" ? /[^']*'/y : /[^"\\]*(?:\\[\s\S][^"\\]*)*"/y;
      quoted.lastIndex = at + 1;
      const inner = quoted.exec(text)?.[0].slice(0, -1);
      if (inner === undefined) return undefined;
      at = quoted.lastIndex - 1;
      // `$'…'` and `$"…"` are quotes too.
      if (out.at(-1) === '$') out.pop();
      // Between double quotes a command still runs.
      const plain = sign === "'" ? inner : inner.replace(/\\([$`"\\])/g, '$1');
      out.push(sign === '"' && /\$\(|`/.test(inner) ? plain : hide(plain));
    }
  }
  return out.join('');
}

const nextOr = (index: number, end: number) => (index < 0 ? end : index);

/**
 * The parts of a command between `;`, `&`, `|`, line ends and brackets. `unquoted`: as the shell reads it. `parts`: also
 * those inside quotes, because text in quotes may be another shell's command, and a part too many only asks once more.
 */
function partsOf(command: string, places: Places): { readonly parts: readonly Part[]; readonly unquoted: readonly Part[] } {
  const joined = command.replace(/\\\r?\n/g, '');
  // The text of a here-document may have quotes that never close: then each line counts by itself, and nothing is sure.
  const whole = joined.includes('<<') ? undefined : unquote(joined);
  const lines = whole === undefined ? joined.split('\n').map((line) => ({ line, read: unquote(line) })) : [];
  const read = whole ?? lines.map((one) => one.read ?? one.line.replace(/["']/g, '')).join('\n');
  // A quote next to other text joins it (`~/.config/"pi"`); two readings, as one word and as separate ones.
  const text = [...protectedFolders(places).map(({ folder }) => folder), 'application support']
    .filter((name) => hide(name) !== name)
    .reduce((all, name) => all.replace(new RegExp(literally(name), 'gi'), hide), joined.replace(/\\(.)/g, '$1'));
  const unquoted = split(read);
  const parts = [...unquoted, ...[...new Set([text.replace(/["']/g, ''), text.replace(/["']/g, ' ')])].filter((one) => one !== read).flatMap(split)];
  return { parts, unquoted: lines.some((one) => one.read === undefined) ? parts : unquoted };
}

function split(text: string): Part[] {
  // `2>&1` names no file.
  return text.replace(/\d*[<>]&\d+-?/g, ' ').split(/[;&|\n\r(){}`]+/).map((piece) => {
    const all = piece.replace(/[<>]+\|?/g, (sign) => ` ${sign[0]} `).split(/\s+/).filter((word) => word !== '' && word !== '$');
    const afterSign = (index: number) => all[index - 1] === '>' || all[index - 1] === '<';
    const targets = all.filter((_, index) => all[index - 1] === '>').map(shown);
    const plain = all.filter((word, index) => word !== '>' && word !== '<' && !afterSign(index));
    // `NAME=value` before the program sets a variable for it.
    const start = plain.findIndex((word) => !/^\w+=/.test(word));
    const variables = start < 0 ? plain : plain.slice(0, start);
    // A name may hold any of these signs, and any of them may stand before one.
    const words = [...plain.slice(variables.length), ...variables]
      .flatMap((word) => [...new Set([word, word.slice(word.indexOf('=') + 1), ...word.split(/[=,:]/)])]).filter(Boolean).map(shown);
    return { program: start < 0 ? '' : programOf(words), words, targets, variables: variables.map(shown) };
  });
}

/** The program a part runs: its first word, by its name alone. */
const programOf = (words: readonly string[]) => (words[0] ?? '').replace(/^.*\//, '');
