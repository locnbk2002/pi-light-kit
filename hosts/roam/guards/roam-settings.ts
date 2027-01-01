// Finds calls that would change Pi Roam's own settings, plugins or data: these ask. Those that would change the guards
// themselves, or what a question could not say, are told apart: they never run. All of a command is read before anything
// is decided, so one that asks never hides one that is refused.
//
// Files (`write`, `edit`) and the paths a command names are compared by their real place, links followed. Which programs
// a command runs, with which words and in which folders, says rules/check-command.ts, for this check and for the kit's
// other rules alike. A text in the words of a program that does more than read may be a command or a script, so each name
// in it counts too. It is a rule for accidents, not a sandbox: a path that a program puts together is not found.

import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import type { Context, JsonObject } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { commandChangesKit, commandRunsPlugins, namesKit, ONLY_A_PERSON, textsIn } from './kit-itself.ts';
import { piJsonChange, textAfter } from './pi-json.ts';
import { readsWhileRunning } from './plugin-code.ts';
import { checkCommand, INTERPRETERS, isReader, type Run } from './rules/check-command.ts';
import { COMPUTED } from './rules/shell.ts';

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

/** The folder Pi Roam makes in its data folder for a session without a project: an ordinary working folder. */
const WORK_FOLDER = /^\/scratch\/[^/]+(?:\/(?!$)|$)/;
/** Whether something in one of Pi Roam's folders, at `place` in it, is for agents to change. */
const isForAgents = (place: string) => PLUGIN_FILE.test(place) || WORK_FOLDER.test(place);

const PI_ROAM_OWN = "Pi Roam's settings, plugins or data";
const GUARDS_OWN = 'the guards of pi-light-kit';

/** What to do instead of a refused call. */
const USE_EDIT = 'A command cannot do that, because nobody could tell what it changes. Use `edit`';
const USE_TOOLS = 'A command cannot do that, because its question could not say which code runs. Use the plugin tools, which ask a person: '
  + 'pi__control__plugins__apply, __restart, __install, __new, __update, __retry or __switch';

/** Where things are on this machine, as full paths. */
export type Places = {
  readonly home: string;
  /** The folder the guards run from. */
  readonly kit: string;
  /** The plugins the kit does not work without. */
  readonly requires: readonly string[];
  /** Folders the running Pi uses, wherever it was told to keep them. */
  readonly pi: readonly string[];
  /** The plugins that are switched on, each with its folder. */
  readonly running?: readonly { readonly name: string; readonly folder: string }[];
  /** The plugin sources from a `pi.json` that are not installed: any change of that file makes Pi Roam try them again. */
  readonly waiting?: readonly string[];
};

/** Something a call would change. */
export type Finding = {
  /** In words for a person, after "it". */
  readonly what: string;
  /** The call never runs; this says what to do instead. Without it a person decides. */
  readonly refused?: string;
  /** One yes holds for this whole folder and session. */
  readonly folder?: string;
};

/** Something protected that a word of a command names. */
type Named = {
  readonly name: string;
  readonly refused?: string;
  /** The folder of a plugin that is switched on. */
  readonly plugin?: string;
  /** Whether a `pi.json` of Pi Roam is in this folder. */
  readonly hasPiJson?: boolean;
};
const ofPi = (name: string): Named => ({ name });
const ofGuards = (name: string): Named => ({ name, refused: ONLY_A_PERSON });
const ofPiJson = (name: string): Named => ({ name, refused: USE_EDIT });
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

/** The protected folder that holds `path`, unless it is for agents there. */
function holding(path: string, folders: readonly Protected[]): Protected | undefined {
  const found = folders.filter(({ folder }) => isWithin(path, folder));
  return found.find(({ owner }) => owner === GUARDS_OWN)
    ?? (found.some(({ folder }) => isForAgents(path.slice(folder.length))) ? undefined : found[0]);
}

/** Whether `path` is a plugin's manifest and `text` would give it the kit's name, so that it takes the kit's place. */
const takesKitsName = (path: string, text: string, { kit }: Places): boolean => fold(path).endsWith('/plugin.json') && namesKit(text, kit);

/** The folders below which Pi Roam keeps a `pi.json`: the family's, and those of the running Pi. */
const configFolders = ({ home, pi }: Places) => [`${home}/.config/pi`, ...pi];

/** The folders in which each folder is a plugin, for the Pi with these folders; the first is its data folder. */
export const pluginFolders = (places: Pick<Places, 'home' | 'pi'>): readonly string[] => {
  const name = (places.pi[0] ?? '').replace(/^.*\//, '');
  return configFolders(places as Places).flatMap((folder) => [`${folder}/plugins`, `${folder}/server/${name}/plugins`]);
};

/** Every `pi.json` Pi Roam reads for a Pi of this user, where it is and where it leads. */
async function piJsonFiles(places: Places, context: Context): Promise<readonly string[]> {
  const files = await Promise.all(configFolders(places).map(async (folder) => {
    const names = await readdir(`${folder}/server`).catch(() => []);
    return [`${folder}/pi.json`, ...names.map((name) => `${folder}/server/${name}/pi.json`)];
  }));
  return [...new Set((await Promise.all(files.flat().map(async (file) => [file, await placeSeen(file, context)]))).flat())];
}

/** Whether `path` is one of the `files`, or would be one in a folder of Pi Roam. */
const isPiJson = (path: string, files: readonly string[], folders: readonly Protected[]) =>
  files.some((file) => fold(file) === fold(path))
  || (fold(path).endsWith('/pi.json') && folders.some(({ folder }) => isWithin(path, folder) && !isForAgents(path.slice(folder.length))));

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
export async function placeSeen(path: string, context: Context): Promise<string> {
  try {
    return await realPlace(path, context);
  } catch {
    context.abortSignal?.throwIfAborted();
    return withoutDots(path);
  }
}

/**
 * Whether the full path `path` leads into the skills of the kit in `kit`, to something that only root can change: agents
 * may run that without a question. In a kit that belongs to the user, a program could have changed the script before.
 */
export async function isInKitSkills(path: string, kit: string, context: Context): Promise<boolean> {
  try {
    const skills = `${await realPlace(kit, context)}/skills/`;
    // After a link, a `..` leads a shell and Node to different places.
    for (const way of new Set([path, withoutDots(path)])) {
      const real = await realPlace(way, context);
      if (!`${real}/`.startsWith(skills) || !(await isRootsAlone(real))) return false;
    }
    return true;
  } catch {
    context.abortSignal?.throwIfAborted();
    return false;
  }
}

/** Whether `path`, without links, and every folder above it belong to root, and nobody else may write there. */
async function isRootsAlone(path: string): Promise<boolean> {
  for (let at = path; ; at = at.slice(0, at.lastIndexOf('/'))) {
    const { uid, mode } = await stat(at || '/');
    if (uid !== 0 || (mode & 0o022) !== 0) return false;
    if (at === '') return true;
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

/** All folders of Pi Roam and of the kit, by every name. */
export const ownFolders = async (places: Places, context: Context): Promise<readonly string[]> => (await realFolders(places, context)).map(({ folder }) => folder);

/** A call of a file tool: the full path it names, where that leads, and its arguments. */
export type FileCall = { readonly tool: 'write' | 'edit'; readonly path: string; readonly real: string; readonly args: JsonObject };

/**
 * What a call would change. `content`: the text of the `pi.json` it changes, `''` for one that is not there yet; the
 * finding holds for that text alone.
 */
export async function settingsFile({ tool, path, real, args }: FileCall, places: Places, context: Context): Promise<{ readonly findings: readonly Finding[]; readonly content?: string }> {
  const folders = await realFolders(places, context);
  const targets = [...new Set([path, real])];
  const owners = targets.flatMap((target) => holding(target, folders) ?? []);
  const inPi = targets.some((target) => folders.some(({ folder }) => isWithin(target, folder)));
  if (owners.some(({ owner }) => owner === GUARDS_OWN) || (inPi && takesKitsName(real, textsIn(args).join('\n'), places))) {
    return { findings: [{ what: `writes ${path}, which decides on ${GUARDS_OWN}`, refused: ONLY_A_PERSON }] };
  }
  const files = await piJsonFiles(places, context);
  if (targets.some((target) => isPiJson(target, files, folders))) {
    const content = await contentOf(real);
    const { waiting = [] } = places;
    const { what, refused = waiting.length === 0 ? undefined : `Pi Roam would also try again to install ${waiting.join(', ')} and run it. First do that with pi__control__plugins__retry, which asks about that code` } =
      piJsonChange(path, content, textAfter(tool, args, content), places.kit);
    return { content, findings: [{ what, ...(refused === undefined ? {} : { refused: refused === 'person' ? ONLY_A_PERSON : refused }) }] };
  }
  const starts = targets.some((target) => fold(target).endsWith('/mcp.json'));
  const findings: Finding[] = starts ? [{ what: `writes ${path}, which can start programs` }]
    : owners[0] === undefined ? [] : [{ what: `writes ${path}, which belongs to ${owners[0].owner}` }];
  return { findings: [...findings, ...(await readLive(await pluginsHolding(targets, places, context), targets, context))] };
}

/** The text of the file `path`, `''` when there is none. */
export async function contentOf(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

type Running = NonNullable<Places['running']>;

/** The plugins that are switched on and hold one of the `paths`. */
async function pluginsHolding(paths: readonly string[], { running = [] }: Places, context: Context): Promise<Running> {
  const real = await Promise.all(running.map(async (plugin) => ({ ...plugin, folder: await placeSeen(plugin.folder, context) })));
  return real.filter(({ folder }) => paths.some((path) => isWithin(path, folder)));
}

/** Those of `plugins` that read their files while they run, so that a change works without an apply. `paths`: what changes, if that is known. */
async function readLive(plugins: Running, paths: readonly string[] | undefined, context: Context): Promise<readonly Finding[]> {
  const found = await Promise.all(plugins.map(async ({ name, folder }): Promise<readonly Finding[]> => {
    const reads = await readsWhileRunning(folder, context);
    if (reads === undefined || (reads === 'packages' && paths?.some((path) => path.includes('/node_modules/')) === false)) return [];
    return [{
      what: `changes files of the plugin ${name} (${folder}), which is switched on and reads ${reads === 'packages' ? 'installed packages' : 'files of its own'} while it runs, `
        + 'so a change can work at once, without an apply. A yes holds for this folder for the rest of this session',
      folder,
    }];
  }));
  return found.flat();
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
  rg: /^--(?:pre(?:=|$)|hostname-bin)/,
  sha256sum: null,
  sort: /^-[^-]*[oT]|^--(?:o|co|te)/,
  stat: null, tail: null, test: null, '[': null, tr: null, true: null, wc: null,
};
/** `git` commands that only print, with the options that write a file or run a program. */
const GIT_READERS = new Set(['log', 'grep', 'show', 'diff', 'status', 'blame']);
const GIT_OPTIONS = /^--(?:ou|ext|textc|op)|^-O/;
/** `git` commands that write only git's own data: naming a protected path in their message changes nothing there. */
const GIT_KEEPERS = new Set(['commit', 'add']);
/** Programs that run what another program prints: then printing a command is no longer harmless. */
const EXECUTORS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'source', '.', 'xargs', 'parallel', 'tee',
  'node', 'python', 'python3', 'perl', 'ruby']);

/** Whether `run` only reads, whatever it names. A program by an unusual path or with changed variables may be another. */
function onlyReads({ program, words, variables }: Run, keepers = false): boolean {
  if (isByPath(words)) return false;
  if (variables.some((variable) => !/^(?:LC_\w+|LANG|TZ)=/.test(variable))) return false;
  if (program === 'git') {
    const command = words[1] ?? '';
    return (GIT_READERS.has(command) || (keepers && GIT_KEEPERS.has(command))) && !words.some((word) => GIT_OPTIONS.test(word));
  }
  if (!Object.hasOwn(READERS, program)) return false;
  const options = READERS[program];
  return options === null || options === undefined || !words.some((word) => options.test(word));
}

/** As `onlyReads`, and for `sed` and `awk` in their plain form: known words, and no option that could hold or name a script. */
function readsFiles(run: Run): boolean {
  if (onlyReads(run)) return true;
  const { program, words, variables } = run;
  const plain = program === 'sed' ? /^-[nErsu]+$/ : program === 'awk' ? /^-F/ : undefined;
  return plain !== undefined && !isByPath(words) && variables.length === 0
    && words.every((word) => !word.includes(COMPUTED) && (!word.startsWith('-') || plain.test(word)))
    && isReader(words.map((text) => ({ text, quoted: false })));
}

/** What these do with a package or a word they are given, they never run it. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PACKAGE_COMMANDS = new Set(['search', 'view', 'info', 'show', 'pack', 'install', 'i', 'add', 'ls', 'list', 'outdated', 'why', 'explain']);
const NAMING = new Set(['mkdir', 'curl']);
/** They print the place of a program, which another one may run. */
const FINDERS = new Set(['which', 'type', 'whereis']);

/** Whether a name among the words of `run` is only a name there: what is searched for, looked up, or fetched. */
function onlyNames({ program, words }: Run, executes: boolean): boolean {
  if (isByPath(words)) return false;
  const command = words[1] ?? '';
  if (PACKAGE_MANAGERS.has(program)) return PACKAGE_COMMANDS.has(command);
  if (program === 'gh') return /^(?:search|repo|issue|pr|release|browse)$/.test(command);
  return NAMING.has(program) || (!executes && FINDERS.has(program)) || (program === 'git' && command === 'clone');
}

/** Whether `run` may hand the variable `name` on to every program after it. */
function hands({ program, words }: Run, name: string): boolean {
  const args = words.slice(1);
  if (program === 'set') return args.some((word) => /^-[A-Za-z]*a/.test(word) || word === 'allexport' || word.includes(COMPUTED));
  return /^(?:export|declare|typeset|readonly|local)$/.test(program) && args.some((word) => word === name || word.startsWith(`${name}=`) || word.includes(COMPUTED));
}

/** Whether a program is started by a path of its own, such as a script. */
const isByPath = (words: readonly string[]) => /\//.test(words[0]?.replace(/^(?:\/usr)?\/bin\//, '') ?? '');

/** A part of a text that only the shell knows. */
const UNKNOWN = /[$\uFFFF]/;

/** Whether `run` changes to a folder that only the shell knows. */
const isLost = ({ program, words }: Run) => program === 'cd' && words.some((word) => UNKNOWN.test(word.replace(HOME, '')));

/** The names a word may hold: a name may have any of these signs, and any of them may stand before one. */
const namesOfWord = (word: string): readonly string[] =>
  [...new Set([word, word.slice(word.indexOf('=') + 1), ...word.split(/[=,:]/), /^-[A-Za-z](\/.*)$/s.exec(word)?.[1] ?? ''])].filter(Boolean);

/** The commands that `text` may hold, each with its names. */
function sentencesOf(text: string, spaced: readonly string[]): readonly (readonly string[])[] {
  if (!/[\s;&|(){}`<>"'\\]/.test(text)) return [];
  const plain = text.replace(/application support/gi, (name) => name.replace(' ', '_')).replaceAll('\\', '');
  const words = plain.split(/[;&|\n\r(){}`]+/).map((sentence) => sentence.split(/[\s<>"']+/).filter(Boolean).flatMap(namesOfWord));
  // A quote next to other text joins it: `~/.config/"pi"`.
  const joined = plain.replace(/["']/g, '').split(/[;&|\n\r(){}`]+/).map((sentence) => sentence.split(/[\s<>]+/).filter(Boolean).flatMap(namesOfWord));
  // A folder with a space in its name falls apart above.
  return [...words, ...joined, spaced.filter((folder) => fold(text).includes(fold(folder)))].filter((sentence) => sentence.length > 0);
}

/** Everything running `command` in the folder of `env` would change. */
export async function settingsCommand(env: ExecutionEnv, command: string, places: Places, context: Context): Promise<readonly Finding[]> {
  const cwd = withoutDots(env.cwd);
  const { runs } = checkCommand(command, cwd, places.home, await placeSeen(cwd, context));
  const lookup = await placeLookup(env, command, places, context);
  /** Where a program may run of which nobody knows that: in any folder the command comes to. */
  const everywhere = [...new Set([cwd, ...runs.flatMap(({ folders }) => folders)])];
  const spaced = protectedFolders(places).map(({ folder }) => folder).filter((folder) => /\s/.test(folder));
  const findings: Finding[] = [];
  const plugins = new Set<string>();
  /** Notes that the command would do `what` to the thing `named`. */
  const note = (what: (name: string) => string, { name, refused, plugin }: Named) => {
    if (plugin !== undefined) plugins.add(plugin);
    else findings.push({ what: what(name).replaceAll(COMPUTED, '…'), ...(refused === undefined ? {} : { refused }) });
  };
  const namesOf = async (word: string, folders: readonly string[], removes = false): Promise<readonly Named[]> => {
    const byText = textFinding(word);
    const onDisk = await lookup.find(word, folders, removes);
    // The text says it in the command's own words; the disk may know more, or the same by its full name.
    return byText === undefined || (byText.refused !== undefined && onDisk.some(({ refused }) => refused === byText.refused)) ? onDisk : [byText, ...onDisk.filter((one) => one !== byText && (one.refused !== undefined || one.plugin !== undefined || one.hasPiJson === true))];
  };
  const leadsToSkills = async ({ words, folders, lost }: Run, at: number): Promise<boolean> => {
    const word = words[at] ?? '';
    if (lost && !isFullPath(word)) return false;
    const paths = (isFullPath(word) ? ['/'] : folders).map((folder) => literalPath(word, folder, places.home));
    return paths.length > 0 && (await Promise.all(paths.map((path) => path !== undefined && isInKitSkills(path, places.kit, context)))).every(Boolean);
  };
  /** The one word of a run that only says which script of the kit's skills runs, or in which of their folders. */
  const harmlessWord = new Map<Run, number>();
  for (const run of runs) if (run.script !== undefined && (await leadsToSkills(run, run.script))) harmlessWord.set(run, run.script);
  if (harmlessWord.size > 0 && runs.every((run) => !EXECUTORS.has(run.program) || harmlessWord.has(run))) {
    for (const run of runs) if (run.program === 'cd' && run.words.length === 2 && (await leadsToSkills(run, 1))) harmlessWord.set(run, 1);
  }
  const executes = runs.some(({ program }) => EXECUTORS.has(program));
  /** Whether a text that a reading program gets may run after it. */
  const runsTexts = executes || runs.some(({ words }) => isByPath(words));
  /** Variables that stand somewhere as what only the shell knows. */
  const open = new Set(runs.flatMap(({ uses }) => uses));
  /** What only sets variables does nothing with the value; each place that uses it is looked at with the value in it. */
  const isSeenLater = ({ program, variables }: Run) => program === '' && !executes && variables.every((variable) => {
    const [name] = /^\w*/.exec(variable)!;
    // Some change what programs do by their name alone, and every program gets those that were there before.
    return !open.has(name) && textFinding(name) === undefined && process.env[name] === undefined && !runs.some((run) => hands(run, name));
  });
  /** Whether a word names a file `pi.json`, wherever it is: into which folder it goes another word says. */
  let copies = false;
  let intoPi = false;
  for (const run of runs) {
    const { program, variables, uses, targets, input } = run;
    const words = run.words.filter((_, index) => index !== harmlessWord.get(run));
    const folders = run.lost ? everywhere : run.folders;
    for (const named of program === '' ? [] : (await Promise.all(folders.map(lookup.inside))).flat()) {
      intoPi ||= named.hasPiJson === true;
      if (!onlyReads(run)) note((name) => `runs ${program} inside ${name}, which belongs to ${named.refused === undefined ? PI_ROAM_OWN : GUARDS_OWN}`, named);
    }
    for (const target of targets) for (const named of await namesOf(target, folders)) note((name) => `writes to ${name}`, named);
    // There a plain word such as `info` is an argument; one that is a file there, rules/check.ts finds.
    const worksInSkill = harmlessWord.has(run) && (await Promise.all(folders.map((folder) => isInKitSkills(folder, places.kit, context)))).every(Boolean);
    const harmless = !isLost(run) && onlyReads(run, true);
    /** Looks at names that stand together. `script`: the one that the program runs. */
    const look = async (names: readonly string[], script?: string, last?: string): Promise<void> => {
      copies ||= names.some((name) => /(?:^|\/)pi\.json$/.test(fold(name)));
      for (const name of names) {
        if (isPiRoam(name) && !onlyNames(run, executes) && !isSeenLater(run)) {
          const refused = commandChangesKit(names, { folder: places.kit, requires: places.requires }) ? ONLY_A_PERSON : commandRunsPlugins(names) ? USE_TOOLS : undefined;
          findings.push({ what: 'names the pi-roam command, which can change plugins, settings and who may sign in', ...(refused === undefined ? {} : { refused }) });
          continue;
        }
        for (const named of await namesOf(name, folders, program === 'rm' || program === 'rmdir' || (program === 'mv' && name !== last))) {
          intoPi ||= named.hasPiJson === true;
          if (named === IN_SKILLS && (name === script || (worksInSkill && !name.includes('/')) || readsFiles(run))) continue;
          if (named.refused === undefined && named.plugin === undefined && isSeenLater(run)) continue;
          note((what) => `names ${what} in a command that may change it`, named);
        }
      }
    };
    if (!harmless || executes) {
      // What a runner runs: its first word that is no option.
      const script = INTERPRETERS.has(program) && !harmlessWord.has(run) ? words.slice(1).find((word) => !word.startsWith('-')) : undefined;
      const shell = uses.map((name) => `$${name}`).filter((name) => textFinding(name) !== undefined);
      await look([...[...words, ...variables].flatMap(namesOfWord), ...shell], script, words.at(-1));
      for (const sentence of [...words, ...variables].flatMap((word) => sentencesOf(word, spaced))) await look(sentence);
    }
    if (!harmless || runsTexts) for (const sentence of sentencesOf(input, spaced)) await look(sentence);
  }
  if (copies && intoPi) findings.push({ what: "names a pi.json and a folder where Pi Roam reads one", refused: USE_EDIT });
  const refused = findings.filter((one) => one.refused !== undefined);
  if (refused.length > 0) return distinct(refused);
  const running = (places.running ?? []).filter(({ folder }) => plugins.has(folder));
  // One reason is enough for Pi Roam's own places; a plugin's folder is a question of its own.
  return [...findings.slice(0, 1), ...(await readLive(running, undefined, context))];
}

const distinct = (findings: readonly Finding[]) => [...new Map(findings.map((one) => [one.what, one])).values()];

/** The ways a command names the home folder. */
const HOME = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

/** `word` as a full path, its dots kept, or `undefined` when only the shell knows it. */
function literalPath(word: string, folder: string, home: string): string | undefined {
  const text = word.replace(HOME, () => home);
  if (text === '' || text.startsWith('~') || text.includes('\0') || UNKNOWN.test(text)) return undefined;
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

/** Looks up which protected place a word of `command` names, seen from any of the folders it may be meant in. */
async function placeLookup(env: ExecutionEnv, command: string, places: Places, context: Context) {
  const all = await realFolders(places, context);
  /** What stands in each folder, so that only words that name something there are looked up on the disk. */
  const namesIn = once(async (folder: string) => {
    const list = await env.listDir(folder, context);
    return new Set(list.ok ? list.value.map(({ name }) => fold(name)) : []);
  });
  const files = await piJsonFiles(places, context);
  const running = await Promise.all((places.running ?? []).map(async ({ folder }) => ({ folder, real: await placeSeen(folder, context) })));
  const skills = `${places.home}/${SKILLS}`;
  /** Everything protected at `at`; with `removes` also below it. */
  const ownersOf = (at: string, removes: boolean): readonly Named[] => {
    const owner = holding(at, all);
    const isSkill = isWithin(at, skills) && !isWithin(skills, at);
    // A folder above a protected one.
    const above = all.filter(({ folder, owner: one, parentsUpTo: top }) => isWithin(folder, at)
      && ((removes && one === GUARDS_OWN) || (top !== undefined && isWithin(at, top) && !isWithin(top, at))));
    const guards = owner?.owner === GUARDS_OWN && !isWithin(at, `${places.kit}/skills`) ? owner : above.find((one) => one.owner === GUARDS_OWN);
    const pi = owner?.owner === PI_ROAM_OWN ? owner : above.find((one) => one.owner === PI_ROAM_OWN);
    const plugin = running.find((one) => isWithin(at, one.real) || (removes && isWithin(one.real, at)));
    return [
      ...(guards !== undefined ? [ofGuards(guards.folder)] : []),
      ...(all.some(({ folder }) => isWithin(at, folder)) && takesKitsName(at, command, places) ? [ofGuards(at)] : []),
      ...(isPiJson(at, files, all) || (removes && files.some((file) => existing.has(file) && isWithin(file, at))) ? [ofPiJson(at)] : []),
      ...(isSkill ? [IN_SKILLS] : pi !== undefined ? [{ ...ofPi(pi.folder), hasPiJson: holdsPiJson(at) }] : []),
      ...(plugin === undefined ? [] : [{ name: plugin.folder, plugin: plugin.folder }]),
    ];
  };
  const existing = new Set((await Promise.all(files.map(async (file) => ((await linkAt(file).catch(() => null)) === null ? [] : [file])))).flat());
  const judge = async (path: string, removes: boolean): Promise<readonly Named[]> =>
    [...new Set([withoutDots(path), await placeSeen(path, context)])].flatMap((at) => ownersOf(at, removes));
  /** Whether Pi Roam reads a `pi.json` in the folder `at`. */
  const holdsPiJson = (at: string) => files.some((file) => fold(file).replace(/\/[^/]*$/, '') === fold(at));
  /** What a program that works in `folder` may change. Inside a plugin's folder its files are meant. */
  const inside = once(async (folder: string): Promise<readonly Named[]> =>
    [...new Set([withoutDots(folder), await placeSeen(folder, context)])].flatMap((at) =>
      ownersOf(`${at}/.`, false).filter((one) => one !== IN_SKILLS).map((one) => ({ ...one, name: withoutDots(folder), hasPiJson: holdsPiJson(at) }))));
  const find = async (named: string, folders: readonly string[], removes: boolean): Promise<readonly Named[]> => {
    if (UNKNOWN.test(named.replace(HOME, ''))) return partlyKnown(named, folders);
    const isFull = isFullPath(named);
    const found: Named[] = [];
    for (const folder of isFull ? ['/'] : folders) {
      const path = literalPath(named, folder, places.home);
      if (path === undefined) break;
      if (!isFull) {
        // Most words of a command name no file. One that does not exist here cannot lead away through a link.
        const first = named.split('/').find((name) => name !== '' && name !== '.');
        const at = withoutDots(path);
        const within = [...all, ...running.map(({ real }) => ({ folder: real }))].some((one) => isWithin(at, one.folder) || isWithin(one.folder, at));
        if (!within && first !== undefined && first !== '..' && !(await namesIn(folder)).has(fold(first))) continue;
      }
      found.push(...(await judge(path, removes)));
    }
    return found;
  };
  /** What a name whose end only the shell knows can change for sure or by its last part: something that never runs. */
  const partlyKnown = async (named: string, folders: readonly string[]): Promise<readonly Named[]> => {
    const start = named.lastIndexOf('/', named.replace(HOME, (home) => '~'.repeat(home.length)).search(UNKNOWN)) + 1;
    const rest = new RegExp(`^${literally(fold(named.slice(start)).replace(/\$\w*/g, COMPUTED)).split(COMPUTED).join('.*')}$`, 's');
    return (await Promise.all((start === 0 ? [] : isFullPath(named) ? ['/'] : folders).map(async (folder) => {
      const path = literalPath(named.slice(0, start), folder, places.home);
      if (path === undefined) return [];
      const inFolder = (await judge(path, false)).filter(({ refused }) => refused !== undefined);
      return [...inFolder, ...((await inside(path)).some(({ hasPiJson }) => hasPiJson === true) && rest.test('pi.json') ? [ofPiJson(named)] : [])];
    }))).flat();
  };
  /** What each word names: a long command says the same again and again. */
  const findOnce = once((key: string) => find(...(JSON.parse(key) as Parameters<typeof find>)));
  /** The guards' folders and `pi.json` files that a pattern removes together with what holds them. */
  const matched = async (word: string, folders: readonly string[], cut: number): Promise<readonly Named[]> => {
    const start = word.lastIndexOf('/', cut) + 1;
    const [part = ''] = word.slice(start).split('/');
    const pattern = new RegExp(`^${literally(fold(part)).replaceAll('\\*', '.*').replaceAll('\\?', '.').replace(/\\\[.*?\\\]/g, '.')}$`);
    const kept = [...all.filter(({ owner }) => owner === GUARDS_OWN).map(({ folder }) => ofGuards(folder)), ...[...existing].map(ofPiJson)];
    return (await Promise.all(folders.map(async (folder) => {
      const path = literalPath(word.slice(0, start) || '.', folder, places.home);
      if (path === undefined) return [];
      const at = (await placeSeen(path, context)).replace(/\/$/, '');
      return kept.filter(({ name }) => fold(name).startsWith(`${fold(at)}/`) && pattern.test(fold(name).slice(at.length + 1).split('/')[0]!));
    }))).flat();
  };
  return {
    inside,
    find: async (word: string, folders: readonly string[], removes = false): Promise<readonly Named[]> => {
      const named = (text: string, gone: boolean) => findOnce(JSON.stringify([text, isFullPath(text) ? [] : folders, gone]));
      // A pattern counts as the folder it stands in; in quotes it is a name like any other.
      const cut = word.search(/[*?[]/);
      if (cut < 0) return named(word, removes);
      return [...(await named(word.slice(0, word.lastIndexOf('/', cut) + 1) || '.', false)), ...(await named(word, removes)), ...(removes ? await matched(word, folders, cut) : [])];
    },
  };
}

/** Whether a name means the same in every folder. */
const isFullPath = (named: string) => named.startsWith('/') || HOME.test(named);

/** `work` that is done once for each name. */
function once<T>(work: (name: string) => Promise<T>): (name: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (name) => {
    const answer = known.get(name) ?? work(name);
    known.set(name, answer);
    return answer;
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
  if (/(?:^|\/)\.config\/pi\/(?:server\/[^/]+\/)?pi\.json$/.test(text)) return ofPiJson(word);
  if (/xdg_(?:config|data|state|cache)_home/.test(text)) return ofPi("a folder of Pi Roam's settings or data");
  if (/^~|[$\uFFFF]/.test(word.replace(HOME, '')) && text.includes('/..') && /\.config|\.local|\.pi\//.test(text)) return ofPi('a path that leaves the folder it names');
  if (/(?:^|\/)\.config\/pi\/skills\/./.test(text)) return IN_SKILLS;
  // The place on the disk decides.
  if (/(?:^|\/)\.config\/pi\/(?:server\/[^/]+\/)?plugins\/[^/]+\/[^/]/.test(text)) return undefined;
  if (/(?:^|\/)\.local\/share\/pi\/scratch\/[^/*?[$\uFFFF]+(?:\/|$)/.test(text)) return undefined;
  if (NAMED.test(text) || NAMED_ABOVE.test(text)) return ofPi(word);
  if (/^\/(?:private\/)?etc\/pi(?:\/|$)/.test(text)) return ofGuards("Pi Roam's device policy");
  if (/(?:^|\/)pi-light-kit(?:\/\.pikit|\/state|\/?$)/.test(text) && text.includes('.pi/agent')) return ofGuards("the guards' settings");
  if (/(?:^|\/)\.pikit(?:\.json|ignore)$/.test(text) || text.includes('pi_kit_home')) return ofGuards("the guards' settings");
  return undefined;
}

/** Whether `word` names the `pi-roam` program or package. */
const isPiRoam = (word: string) => /(?:^|[/@])pi-roam(?:\.(?:js|cmd|exe|ps1))?(?:@[^/]*)?$/.test(fold(word));
