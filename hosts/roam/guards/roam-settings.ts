// Finds calls that would change Pi Roam's own settings, plugins or data, or the guards' settings: these ask.
//
// Files (`write`, `edit`) and the paths a command names are compared by their real place, links followed. Otherwise a
// command is only read as text, and in doubt it asks: a rule for accidents, not a sandbox. A command that puts such a
// path together while it runs is not found.

import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';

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

const PI_ROAM_OWN = "Pi Roam's settings, plugins or data";
const GUARDS_OWN = 'the guards themselves';

/** Where things are on this machine, as full paths. */
export type Places = {
  readonly home: string;
  /** The folder the guards run from. */
  readonly kit: string;
  /** Folders the running Pi uses, wherever it was told to keep them. */
  readonly pi: readonly string[];
};

/** What a call would change, in words for a person; `undefined` when it touches none of this. */
export type Finding = string | undefined;

/** Lower case: macOS finds `MCP.json` and `~/.Config/Pi` too. */
const fold = (path: string) => path.normalize('NFC').toLowerCase();

const isWithin = (path: string, folder: string) => {
  const [at, root] = [fold(path), fold(folder).replace(/\/+$/, '')];
  return at === root || at.startsWith(`${root}/`);
};

type Protected = { readonly folder: string; readonly owner: string; readonly parentsUpTo?: string };

/** The one list of protected folders, for files and commands. */
const protectedFolders = ({ home, kit, pi }: Places): readonly Protected[] => [
  { folder: `${home}/${KIT_SETTINGS}`, owner: GUARDS_OWN },
  { folder: kit, owner: GUARDS_OWN },
  ...HOME_FOLDERS.map(({ folder, parents }) => ({ folder: `${home}/${folder}`, owner: PI_ROAM_OWN, ...(parents ? { parentsUpTo: home } : {}) })),
  ...[...FIXED_FOLDERS, ...pi].map((folder) => ({ folder, owner: PI_ROAM_OWN })),
];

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

/** `path` with its links followed, also when its last parts do not exist yet; `undefined` for a link that leads nowhere. */
async function realPlace(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
  const missing: string[] = [];
  for (let at = path; ; ) {
    const real = await env.canonicalPath(at, context);
    if (real.ok) return [real.value.replace(/\/+$/, ''), ...missing].join('/') || '/';
    if (real.error.code !== 'not_found' && real.error.code !== 'not_directory') throw real.error;
    // A write follows such a link and makes the file it names.
    const info = await env.fileInfo(at, context);
    if (info.ok && info.value.kind === 'symlink') return undefined;
    const cut = at.lastIndexOf('/');
    if (cut < 0 || at === '/') return path;
    missing.unshift(at.slice(cut + 1));
    at = at.slice(0, cut) || '/';
  }
}

/** As `realPlace`; a path that may not be looked at, or is none, counts as written. */
async function placeSeen(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
  try {
    return await realPlace(env, path, context);
  } catch {
    context.abortSignal?.throwIfAborted();
    return path;
  }
}

/** The protected folders, each also with its links followed: a folder may itself be a link. */
async function realFolders(env: ExecutionEnv, places: Places, context: Context): Promise<readonly Protected[]> {
  const folders = protectedFolders(places);
  const real = await Promise.all(folders.map(async (one) => {
    const folder = await placeSeen(env, one.folder, context);
    return folder === undefined || folder === one.folder ? [] : [{ folder, owner: one.owner }];
  }));
  return [...folders, ...real.flat()];
}

/** What writing `path`, the full path the tool will write, would change. */
export async function settingsFile(env: ExecutionEnv, path: string, places: Places, context: Context): Promise<Finding> {
  const folders = await realFolders(env, places, context);
  const judge = (target: string): Finding => {
    if (fold(target).endsWith('/mcp.json')) return `writes ${path}, which can start programs`;
    const owner = folders.find(({ folder }) => isWithin(target, folder))?.owner;
    return owner === undefined ? undefined : `writes ${path}, which belongs to ${owner}`;
  };
  // As written and with links followed: a link may point into a folder.
  const found = judge(path);
  if (found !== undefined) return found;
  const real = await realPlace(env, path, context);
  return real === undefined ? `writes ${path}, a link that leads nowhere yet` : judge(real);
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
  const parts = partsOf(command);
  const lookup = await placeLookup(env, foldersOf(env.cwd, parts, places), places, context);
  // Quoted text is what a reader searches for, not a command.
  const unquoted = partsOf(withoutQuotedSigns(command));
  if (lookup.folder !== undefined) {
    const other = unquoted.find((part) => part.program !== '' && !onlyReads(part));
    if (other !== undefined) return `runs ${other.program} inside ${lookup.folder}, which belongs to Pi Roam or its guards`;
  }
  const reads = unquoted.every((part) => part.words.length === 0 || (onlyReads(part, true) && !isLost(part)));
  for (const word of (reads ? unquoted : parts).flatMap(({ targets }) => targets)) {
    const found = textFinding(word) ?? (await lookup.find(word));
    if (found !== undefined) return `writes to ${found}`;
  }
  if (reads) return undefined;
  const executes = parts.some(({ program }) => EXECUTORS.has(program));
  for (const part of parts) {
    const { program, words } = part;
    if (!executes && !isLost(part) && onlyReads(part, true)) continue;
    // What a runner runs: its first word that is no option.
    const script = RUNNERS.has(program) ? words.findIndex((word, index) => index > 0 && !word.startsWith('-')) : -1;
    for (const [index, word] of words.entries()) {
      if (isPiRoam(word)) return 'names the pi-roam command, which can change plugins, settings and who may sign in';
      const found = textFinding(word) ?? (await lookup.find(word));
      if (found === undefined || (found === SKILLS && (index === script || onlyReads(part)))) continue;
      return `names ${found} in a command that may change it`;
    }
  }
  return undefined;
}

/** The folders the parts of a command may run in: the call's own, and each one a `cd` names. */
function foldersOf(cwd: string, parts: readonly Part[], places: Places): readonly string[] {
  const folders = [cwd];
  for (const { program, words } of parts) {
    if (program !== 'cd' && program !== 'pushd') continue;
    const named = words.slice(1).find((word) => !word.startsWith('-')) ?? '~';
    for (const from of [...folders]) {
      const folder = literalPath(named, from, places.home);
      if (folder !== undefined && !folders.includes(folder) && folders.length < 16) folders.push(folder);
    }
  }
  return folders;
}

/** The ways a command names the home folder. */
const HOME = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/** `word` as a full path, or `undefined` when only the shell knows it. */
function literalPath(word: string, folder: string, home: string): string | undefined {
  const text = word.replace(HOME, () => home);
  if (text === '' || text.startsWith('~') || /[$\0]/.test(text)) return undefined;
  return withoutDots(text.startsWith('/') ? text : `${folder}/${text}`);
}

function withoutDots(path: string): string {
  const names: string[] = [];
  for (const name of path.split('/')) {
    if (name === '..') names.pop();
    else if (name !== '' && name !== '.') names.push(name);
  }
  return `/${names.join('/')}`;
}

/** Looks up which protected place a word names, seen from any of `folders`. */
async function placeLookup(env: ExecutionEnv, folders: readonly string[], places: Places, context: Context) {
  const all = await realFolders(env, places, context);
  /** What stands in each folder, so that only words that name something there are looked up on the disk. */
  const listings = new Map<string, Promise<ReadonlySet<string>>>();
  const namesIn = (folder: string) => {
    const known = listings.get(folder) ?? env.listDir(folder, context)
      .then((list) => new Set(list.ok ? list.value.map(({ name }) => fold(name)) : []));
    listings.set(folder, known);
    return known;
  };
  const ownerOf = (at: string) =>
    all.find(({ folder, owner }) => isWithin(at, folder) && !(owner === GUARDS_OWN && isWithin(at, `${places.kit}/skills`)));
  const judge = async (path: string): Promise<Finding> => {
    const seen = await placeSeen(env, path, context);
    if (seen === undefined) return `${path} (a link that leads nowhere yet)`;
    const skills = `${places.home}/${SKILLS}`;
    for (const at of [path, seen]) {
      if (isWithin(at, skills) && !isWithin(skills, at)) return SKILLS;
      // In a protected folder, or a folder above one.
      const found = ownerOf(at) ?? all.find(({ folder, parentsUpTo: top }) =>
        top !== undefined && isWithin(folder, at) && isWithin(at, top) && !isWithin(top, at));
      if (found !== undefined) return found.folder;
    }
    return undefined;
  };
  const inside = await Promise.all(folders.map(async (folder) => {
    const seen = (await placeSeen(env, folder, context)) ?? folder;
    return (ownerOf(folder) ?? ownerOf(seen)) === undefined ? undefined : folder;
  }));
  return {
    folder: inside.find((folder) => folder !== undefined),
    find: async (word: string): Promise<Finding> => {
      // A pattern counts as the folder it stands in.
      const cut = word.search(/[*?[]/);
      const named = cut < 0 ? word : word.slice(0, word.lastIndexOf('/', cut) + 1) || '.';
      const isFull = named.startsWith('/') || HOME.test(named);
      for (const folder of isFull ? folders.slice(0, 1) : folders) {
        const path = literalPath(named, folder, places.home);
        if (path === undefined) return undefined;
        if (!isFull) {
          // Most words of a command name no file. One that does not exist here cannot lead away through a link.
          const first = named.split('/').find((name) => name !== '' && name !== '.');
          const within = all.some((one) => isWithin(path, one.folder) || isWithin(one.folder, path));
          if (!within && first !== undefined && first !== '..' && !(await namesIn(folder)).has(fold(first))) continue;
        }
        const found = await judge(path);
        if (found !== undefined) return found;
      }
      return undefined;
    },
  };
}

/** A pattern for any of `folders`, in the spelling `textFinding` compares. */
const anyOf = (folders: readonly string[]) =>
  folders.map((folder) => fold(folder).replaceAll(' ', '_').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
/** Protected folders below a home folder, also behind a variable only the shell knows. */
const NAMED = new RegExp(`(?:^|/)(?:${anyOf(HOME_FOLDERS.map(({ folder }) => folder))})(?:/|$)`);
/** A folder above one, or a pattern in there. `Library` alone is too common a name. */
const NAMED_ABOVE = new RegExp(`(?:^|/)(?:${anyOf(['.config', '.local', '.local/share', '.local/state', 'Library/Application Support', 'Library/Logs'])})(?:/?$|/[^/]*[*?[])`);

/** What `word` names by its text alone, wherever its beginning leads. */
function textFinding(word: string): Finding {
  const text = fold(word).replace(/\/(?:\.?\/)+/g, '/').replaceAll('application support', 'application_support');
  if (/(?:^|\/)mcp\.json$/.test(text)) return 'mcp.json';
  if (/xdg_(?:config|data|state|cache)_home/.test(text)) return "a folder of Pi Roam's settings or data";
  if (text.includes('/..') && /\.config|\.local|\.pi\//.test(text)) return 'a path that leaves the folder it names';
  if (/(?:^|\/)\.config\/pi\/skills\/./.test(text)) return SKILLS;
  if (NAMED.test(text) || NAMED_ABOVE.test(text)) return word;
  if (/^\/(?:private\/)?etc\/pi(?:\/|$)/.test(text)) return "Pi Roam's device policy";
  if (/(?:^|\/)pi-light-kit(?:\/\.pikit|\/state|\/?$)/.test(text) && text.includes('.pi/agent')) return "the guards' settings";
  if (/(?:^|\/)\.pikit(?:\.json|ignore)$/.test(text) || text.includes('pi_kit_home')) return "the guards' settings";
  return undefined;
}

/** Whether `word` names the `pi-roam` program or package. */
const isPiRoam = (word: string) => /(?:^|[/@])pi-roam(?:\.(?:js|cmd|exe|ps1))?(?:@[^/]*)?$/.test(fold(word));

/** `command` without comments, and with the shell's signs taken out of quoted text that the shell leaves alone. */
const withoutQuotedSigns = (command: string) =>
  command.replace(/\\[\s\S]|(?<=^|\s)#[^\n]*|'[^'\n]*'|"(?:\\.|[^"\\$`\n])*"/g, (text) =>
    text.startsWith('#') ? '' : text.startsWith('\\') ? text : text.replace(/[;&|\n\r(){}`<>]/g, '_'));

/**
 * The parts of a command between `;`, `&`, `|`, line ends and brackets, also those inside quotes: text in quotes may be
 * another shell's command, and a part too many only asks once more.
 */
function partsOf(command: string): readonly Part[] {
  const text = command
    .replace(/\\\r?\n/g, '').replace(/\\(.)/g, '$1')
    // The one folder with a space in its name stays one word.
    .replace(/application support/gi, 'application_support')
    // `2>&1` names no file.
    .replace(/\d*[<>]&\d+-?/g, ' ');
  const parts: Part[] = [];
  for (const piece of text.split(/[;&|\n\r(){}`]+/)) {
    // A quote next to other text joins it (`~/.config/"pi"`); two readings, as one word and as separate ones.
    for (const reading of new Set([piece.replace(/["']/g, ''), piece.replace(/["']/g, ' ')])) {
      const all = reading.replace(/[<>]+\|?/g, (sign) => ` ${sign[0]} `).split(/\s+/)
        .filter((word) => word !== '' && word !== '$')
        .map((word) => word.replace(/application_support/gi, 'Application Support'));
      const afterSign = (index: number) => all[index - 1] === '>' || all[index - 1] === '<';
      const targets = all.filter((_, index) => all[index - 1] === '>');
      const plain = all.filter((word, index) => word !== '>' && word !== '<' && !afterSign(index));
      // `NAME=value` before the program sets a variable for it.
      const start = plain.findIndex((word) => !/^\w+=/.test(word));
      const variables = start < 0 ? plain : plain.slice(0, start);
      const words = [...plain.slice(variables.length), ...variables].flatMap((word) => word.split(/[=,:]/)).filter(Boolean);
      parts.push({ program: start < 0 ? '' : programOf(words), words, targets, variables });
    }
  }
  return parts;
}

/** The program a part runs: its first word, by its name alone. */
const programOf = (words: readonly string[]) => (words[0] ?? '').replace(/^.*\//, '');
