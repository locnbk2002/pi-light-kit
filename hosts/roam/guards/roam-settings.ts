// Finds calls that would change Pi Roam's own settings, plugins or data, or the guards' settings: these ask.
//
// Files (`write`, `edit`) are compared by their real place, links followed. A command is only read as text, and in
// doubt it asks: a rule for accidents, not a sandbox. A command that builds such a path at run time is not found.

import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';

/** Pi Roam's folders below the home folder and at fixed places, on Linux and macOS alike. */
const HOME_FOLDERS = ['.config/pi', '.local/share/pi', '.local/state/pi', '.cache/pi', 'Library/Application Support/Pi'];
const FIXED_FOLDERS = ['/etc/pi', '/Library/Application Support/Pi'];
/** The kit's own settings, which can switch a guard off, and what its guards remember. */
const KIT_SETTINGS = '.pi/agent/pi-light-kit';
/** Agents read their skills here and run the skills' scripts. */
const SKILLS = '.config/pi/skills';

/** What a call would change, in words for a person; `undefined` when it touches none of this. */
export type Finding = string | undefined;

/** Lower case: macOS finds `MCP.json` and `~/.Config/Pi` too. */
const fold = (path: string) => path.normalize('NFC').toLowerCase();

const isWithin = (path: string, folder: string) => {
  const [at, root] = [fold(path), fold(folder).replace(/\/+$/, '')];
  return at === root || at.startsWith(`${root}/`);
};

/** `path` with its links followed, also when its last parts do not exist yet; `undefined` for a link that leads nowhere. */
export async function realPlace(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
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

/**
 * What writing `path` would change of Pi Roam's. `path` is where the tool will write, in full; `kit` is the folder the
 * guards run from; `extra` holds folders this Pi was told to use instead of the usual ones.
 */
export async function settingsFile(
  env: ExecutionEnv,
  path: string,
  places: { readonly home: string; readonly kit: string; readonly extra: readonly string[] },
  context: Context,
): Promise<Finding> {
  const real = await realPlace(env, path, context);
  if (real === undefined) return `writes ${path}, a link that leads nowhere yet`;
  // As written and with links followed, on both sides: a link may point into a folder, and a folder may be a link.
  const targets = [path, real];
  if (targets.some((target) => fold(target).endsWith('/mcp.json'))) return `writes ${path}, which can start programs`;
  const reaches = async (folders: readonly string[]) => {
    const all = await Promise.all(folders.map(async (folder) => [folder, (await realPlace(env, folder, context)) ?? folder]));
    return all.flat().some((folder) => targets.some((target) => isWithin(target, folder)));
  };
  if (await reaches([`${places.home}/${KIT_SETTINGS}`, places.kit])) return `writes ${path}, which belongs to the guards themselves`;
  const folders = [...HOME_FOLDERS.map((folder) => `${places.home}/${folder}`), ...FIXED_FOLDERS, ...places.extra];
  if (await reaches(folders)) return `writes ${path}, which belongs to Pi Roam's settings, plugins or data`;
  return undefined;
}

/** Programs that only print or search what they name, whatever their options are. */
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'wc', 'stat', 'file',
  'diff', 'cmp', 'echo', 'printf', 'readlink', 'realpath', 'basename', 'dirname', 'test', '[', 'jq', 'md5sum', 'sha256sum']);
/** `git` commands that only name a path or carry a message. */
const GIT_READERS = new Set(['commit', 'log', 'grep', 'show', 'diff', 'status', 'blame', 'add']);
/** Programs that run a skill's script. */
const RUNNERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'tsx']);
/** Programs that run what another program prints: then printing a command is no longer harmless. */
const EXECUTORS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'source', '.', 'xargs', 'parallel', 'tee',
  'node', 'python', 'python3', 'perl', 'ruby']);

/** One part of a command: its program, all its words, and the files its output goes to. */
type Part = { readonly program: string; readonly words: readonly string[]; readonly targets: readonly string[] };

/** What running `command` in folder `cwd` would change of Pi Roam's, read as text. */
export function settingsCommand(command: string, cwd: string, kit: string): Finding {
  if (settingsWord(`${cwd}/`, kit) !== undefined) return `runs a command inside ${cwd}, which belongs to Pi Roam or its guards`;
  const parts = partsOf(command);
  const executes = parts.some(({ program }) => EXECUTORS.has(program));
  for (const { program, words, targets } of parts) {
    for (const word of targets) {
      const found = settingsWord(word, kit);
      if (found !== undefined) return `writes to ${found}`;
    }
    if (!executes && (READERS.has(program) || (program === 'git' && GIT_READERS.has(words[1] ?? '')))) continue;
    // What a runner runs: its first word that is no option.
    const script = RUNNERS.has(program) ? words.findIndex((word, index) => index > 0 && !word.startsWith('-')) : -1;
    for (const [index, word] of words.entries()) {
      if (isPiRoam(word)) return 'names the pi-roam command, which can change plugins, settings and who may sign in';
      const found = settingsWord(word, kit);
      if (found === undefined || (found === SKILLS && (index === script || READERS.has(program)))) continue;
      return `names ${found} in a command that may change it`;
    }
  }
  return undefined;
}

/** Which of Pi Roam's or the guards' places `word` names, if any. */
function settingsWord(word: string, kit: string): Finding {
  const text = fold(word).replace(/\/(?:\.?\/)+/g, '/').replaceAll('application support', 'application_support');
  if (/(?:^|\/)mcp\.json$/.test(text)) return 'mcp.json';
  if (text.includes('xdg_config_home') || text.includes('xdg_data_home') || text.includes('xdg_state_home')) return 'the settings folder';
  if (text.includes('/..') && /\.config|\.local|\.pi\//.test(text)) return 'a path that leaves the folder it names';
  if (/(?:^|\/)\.config\/pi\/skills\/./.test(text)) return SKILLS;
  // The folder itself, what is in it, a pattern that may match it, and the folder above it alone (`cd ~/.config`).
  if (/(?:^|\/)\.config(?:\/?$|\/(?:pi(?:\/|$)|[^/]*[*?[]))/.test(text)) return '~/.config/pi';
  if (/(?:^|\/)\.local(?:\/(?:share|state))?\/?$|(?:^|\/)\.local\/(?:share|state)\/(?:pi(?:\/|$)|[^/]*[*?[])/.test(text)) return "Pi Roam's data";
  if (/(?:^|\/)\.cache\/pi(?:\/|$)/.test(text)) return "Pi Roam's data";
  if (/^\/(?:private\/)?etc\/pi(?:\/|$)/.test(text) || /\/library\/application_support(?:\/pi(?:\/|$)|\/?$)/.test(text)) return "Pi Roam's device policy";
  if (/(?:^|\/)pi-light-kit(?:\/\.pikit|\/state|\/?$)/.test(text) && text.includes('.pi/agent')) return "the guards' settings";
  if (/(?:^|\/)\.pikit(?:\.json|ignore)$/.test(text) || text.includes('pi_kit_home')) return "the guards' settings";
  if (kit !== '' && isWithin(word, kit) && !isWithin(word, `${kit}/skills`)) return "the guards' own files";
  return undefined;
}

/** Whether `word` names the `pi-roam` program or package. */
const isPiRoam = (word: string) => /(?:^|[/@])pi-roam(?:\.(?:js|cmd|exe|ps1))?(?:@[^/]*)?$/.test(fold(word));

/**
 * The parts of a command between `;`, `&`, `|`, line ends and brackets, also those inside quotes: text in quotes may be
 * another shell's command, and a part too many only asks once more.
 */
function partsOf(command: string): readonly Part[] {
  // The one folder with a space in its name stays one word.
  const text = command.replace(/\\\r?\n/g, '').replace(/\\(.)/g, '$1').replace(/application support/gi, 'application_support');
  const parts: Part[] = [];
  for (const piece of text.split(/[;&|\n\r(){}`]+/)) {
    // A quote next to other text joins it (`~/.config/"pi"`); two readings, as one word and as separate ones.
    for (const reading of new Set([piece.replace(/["']/g, ''), piece.replace(/["']/g, ' ')])) {
      const all = reading.replace(/[<>]+\|?/g, (sign) => ` ${sign[0]} `).split(/\s+/).filter((word) => word !== '' && word !== '$');
      const afterSign = (index: number) => all[index - 1] === '>' || all[index - 1] === '<';
      const targets = all.filter((_, index) => all[index - 1] === '>');
      const plain = all.filter((word, index) => word !== '>' && word !== '<' && !afterSign(index));
      // `NAME=value` before the program sets a variable for it.
      const start = plain.findIndex((word) => !/^\w+=/.test(word));
      const words = start < 0 ? plain : [...plain.slice(start), ...plain.slice(0, start)];
      parts.push({ program: programOf(words), words: words.flatMap((word) => word.split(/[=,]/)).filter(Boolean), targets });
    }
  }
  return parts;
}

/** The program a part runs: its first word, by its name alone. */
const programOf = (words: readonly string[]) => (words[0] ?? '').replace(/^.*\//, '');
