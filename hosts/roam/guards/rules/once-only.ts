// Whether a command that nobody can read for sure names anything that is asked about every time. Such a command is never
// allowed for a whole session: what it runs may be made of these very words.
//
// Nothing is understood here, only found, wherever it stands: in a text whose commands cannot be told apart, and for files
// in a folder nobody knows. A word too many costs a button, one too few would let a push go with an earlier yes. So the
// names come from the rules themselves, and a rule that is added counts here at once.

import { INSTALLS_ELSEWHERE, risksIn, withOption } from './check-command.ts';
import { COMMAND_RULES, KIT_SCRIPTS, SECRET_FILES, SECRET_FOLDERS } from './command-rules.ts';
import { COMPUTED } from './shell.ts';

const escaped = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
/** A name as it stands in a text; `*` in it is any sign but a space or the next folder. */
const named = (name: string) => `(?<![\\w-])${name.split('*').map((part) => escaped(part).replaceAll(' ', '\\s+')).join('[^\\s/]*')}(?![\\w-])`;

/** Where the first of `names` stands in a text that has all of them in this order, whatever stands between them; `-1` without. */
function inOrder(names: readonly string[]): (text: string) => number {
  const each = names.map((name) => new RegExp(name, 'gi'));
  return (text) => {
    let start = -1;
    let at = 0;
    for (const name of each) {
      name.lastIndex = at;
      const found = name.exec(text);
      if (found === null) return -1;
      if (start < 0) start = found.index;
      at = name.lastIndex;
    }
    return start;
  };
}

/** The commands with a risk: their words, and one of their options if they need one. */
const COMMANDS = [
  ...COMMAND_RULES.filter(({ risk }) => risk !== undefined).map(({ run, with: options }) => ({ find: inOrder(run.split(' ').map(named)), options })),
  // These have rules of their own.
  ...[[String.raw`\bpip[\d.]*\b`, String.raw`\b(?:un)?install\b`], [String.raw`\buv\b`, String.raw`\bpip\b`]].map((names) => ({ find: inOrder(names), options: undefined })),
];

/** What the same commands say after their program, for one whose program the shell fills in. */
const ACTIONS = COMMAND_RULES.flatMap(({ risk, run, with: options }) => {
  const [, ...action] = run.split(' ');
  return risk === undefined || action.length === 0 ? [] : [{ find: inOrder(action.map(named)), options }];
});

/** What tells of a risk also without its program, which may be the part nobody knows, and the kit's scripts. */
const WORDS = new RegExp([
  String.raw`\b(?:push|merge|releases?|publish|deploy\w*|apply|destroy|ssh|scp|sftp|login|logout|auth|tokens?|secrets?|passwords?|credentials?|keychain|pi-roam)\b`,
  ...Object.entries(KIT_SCRIPTS).filter(([, { risk }]) => risk !== undefined).map(([name]) => named(name)),
].join('|'), 'i');

/** The last name of each secret file and folder; of a folder whose every file is one, the folder's. */
const SECRET_NAMES = [...SECRET_FILES.map(({ path }) => path.replace(/\/\*$/, '')), ...SECRET_FOLDERS].map((path) => path.slice(path.lastIndexOf('/') + 1));
const SECRETS = new RegExp(SECRET_NAMES.map(named).join('|'), 'i');

export function namesOnceOnly(command: string): boolean {
  // A text with letters written as numbers can name anything.
  if (/\$'[^']*\\/.test(command)) return true;
  // As the shell puts words together: lines joined, without quotes.
  const joined = command.replace(/\\\n/g, '');
  const text = unquoted(joined);
  const words = wordsOf(text);
  // With other rules for patterns, `*` may stand for a dot at the start too.
  if (/shopt|dotglob|globignore|bashopts/i.test(text)) return true;
  if (risksIn(text).length > 0 || WORDS.test(text) || SECRETS.test(text)) return true;
  if (words.some((word) => word.includes('=') && INSTALLS_ELSEWHERE.test(word.slice(0, word.indexOf('='))))) return true;
  if (COMMANDS.some(({ find, options }) => {
    const start = find(text);
    return start >= 0 && (options === undefined || withOption(options, asOptions(text.slice(start))) !== undefined);
  })) return true;
  // Before the quotes go, which may end a variable's name.
  const filled = filledIn(joined);
  if (filled === undefined || [text, ...filled.map(unquoted)].some(hidesProgram)) return true;
  return wordsOf(unquoted(filled.at(-1)!)).some((word) => word.split(/[/=:]/).some(mayBeSecret));
}

/** The words of `text` for the same look at options as in a command that can be read: one that the shell fills in may be any. */
const asOptions = (text: string) => [...wordsOf(text).map((word) => (/^[${\uFFFE]|^-.*[${[*?\uFFFE]/.test(word) ? COMPUTED : word)), ...(text.includes('`') ? [COMPUTED] : [])]
  .map((word) => ({ text: word, quoted: false }));
const unquoted = (text: string) => text.replace(/["'\\]/g, '');
const wordsOf = (text: string) => text.split(/[\s;&|()<>`]+/);

/** Whether a word that the shell fills in, which may be a program, stands before the action of a command with a risk. */
function hidesProgram(text: string): boolean {
  return text.split(/[;&|()\n]+/).some((command) => {
    const start = command.search(/[$`{*?[\uFFFE]/);
    if (start < 0) return false;
    // After that whole word.
    const rest = /\s[\s\S]*$/.exec(command.slice(start))?.[0] ?? '';
    return rest !== '' && ACTIONS.some(({ find, options }) => find(rest) >= 0 && (options === undefined || withOption(options, asOptions(rest)) !== undefined));
  });
}

/** Stands for a part that the shell fills in and that may start with a dot; `*` for one that may not. */
const ANY = '\uFFFE';

/**
 * `text` with a sign in place of each part that the shell fills in: from the inside out, as they stand in each other, and
 * at last without any. `undefined` when they stand in each other too deeply.
 */
function filledIn(text: string): readonly string[] | undefined {
  let now = text.replace(/`[^`]*`/g, ANY);
  const steps: string[] = [];
  for (let before = ''; before !== now;) {
    if (steps.push(now) > MAX_STEPS) return undefined;
    before = now;
    now = now.replace(/\$\{[^{}]*\}|\$\([^()]*\)|[@+?!*]\([^()]*\)|\{[^{}\s]*\}/g, ANY);
  }
  return [...steps, now.replace(/\$(?:[A-Za-z_]\w*|[\d@*#?!$-])/g, ANY).replace(/\[[^[\]\s]*\]|\?/g, '*')];
}
const MAX_STEPS = 20;

/** Dotenv files by what stands from the dot on. */
const DOTENVS = SECRET_FILES.flatMap(({ path }) => (path.startsWith('*.') ? [path.slice(1)] : []));
const OTHERS = SECRET_NAMES.filter((name) => !name.startsWith('*.'));

/**
 * Whether the shell may make a secret file's name of `name`, one part of a path. A part that is filled in as a whole
 * names nothing, and neither does one in which only the filled-in part could tell, such as `b*` for a dotenv file.
 */
function mayBeSecret(given: string): boolean {
  const name = given.toLowerCase();
  if (!/[*\uFFFE]/.test(name) || !/[^*\uFFFE]/.test(name)) return false;
  // In a pattern of the shell, a dot at the start has to be written.
  if (DOTENVS.some((secret) => overlaps(name, secret).some((fits, at) => fits && (name[at] === '.' || (at === 0 && name[0] === ANY))))) return true;
  // `*.ts` is no name of a key, although one could be called that.
  const start = /^[*\uFFFE]/.test(name) ? NO_DOT : '*';
  return OTHERS.some((secret) => !(name.startsWith('*') && secret.startsWith('.')) && overlaps(name, secret.toLowerCase().replaceAll('*', start))[0]!);
}

/** Any text without a dot. */
const NO_DOT = '\uFFFD';

const standsForAny = (sign: string | undefined) => sign === '*' || sign === ANY || sign === NO_DOT;

/** For each place in the pattern `one`, and its end: whether some text fits both the rest from there and all of `other`. */
function overlaps(one: string, other: string): readonly boolean[] {
  const whole: boolean[] = [];
  /** The same for the next place in `one`, by the place in `other`. */
  let next: readonly boolean[] = [];
  for (let i = one.length; i >= 0; i--) {
    const row = new Array<boolean>(other.length + 1).fill(false);
    for (let j = other.length; j >= 0; j--) {
      const [a, b] = [one[i], other[j]];
      // A sign stands for nothing, or for one more letter of the other.
      if (a === undefined && b === undefined) row[j] = true;
      else if (standsForAny(a)) row[j] = next[j]! || (b !== undefined && row[j + 1]!);
      else if (standsForAny(b)) row[j] = row[j + 1]! || (a !== undefined && !(b === NO_DOT && a === '.') && next[j]!);
      else row[j] = a !== undefined && a === b && next[j + 1]!;
    }
    whole[i] = row[0]!;
    next = row;
  }
  return whole;
}
