// Whether a command that nobody can read for sure names anything that is asked about every time. Such a command is never
// allowed for a whole session: what it runs may be made of these very words.
//
// Nothing is understood here, only found, wherever it stands: in a text whose commands cannot be told apart, and for files
// in a folder nobody knows. A word too many costs a button, one too few would let a push go with an earlier yes. So the
// names come from the rules themselves, and a rule that is added counts here at once.

import { glob, INSTALLS_ELSEWHERE, risksIn } from './check-command.ts';
import { COMMAND_RULES, KIT_SCRIPTS, SECRET_FILES, SECRET_FOLDERS } from './command-rules.ts';

const escaped = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
/** A name as it stands in a text; `*` in it is any sign but a space or the next folder. */
const named = (name: string) => `(?<![\\w-])${name.split('*').map((part) => escaped(part).replaceAll(' ', '\\s+')).join('[^\\s/]*')}(?![\\w-])`;

/** The commands with a risk: their words in this order, whatever stands between them, and one of their options if they need one. */
const COMMANDS = COMMAND_RULES.filter(({ risk }) => risk !== undefined).map(({ run, with: options }) => ({ words: new RegExp(run.split(' ').map(named).join('[\\s\\S]*'), 'i'), options }));

/** What tells of a risk also without its program, which may be the part nobody knows, and what has rules of its own. */
const WORDS = new RegExp([
  String.raw`\b(?:push|merge|releases?|publish|deploy\w*|apply|destroy|ssh|scp|sftp|login|logout|auth|tokens?|secrets?|passwords?|credentials?|keychain|pi-roam)\b`,
  String.raw`\bpip[\d.]*\b[\s\S]*\b(?:un)?install\b`, String.raw`\buv\b[\s\S]*\bpip\b`,
  ...Object.entries(KIT_SCRIPTS).filter(([, { risk }]) => risk !== undefined).map(([name]) => named(name)),
].join('|'), 'i');

/** The last name of each secret file and folder; of a folder whose every file is one, the folder's. */
const SECRET_NAMES = [...SECRET_FILES.map(({ path }) => path.replace(/\/\*$/, '')), ...SECRET_FOLDERS].map((path) => path.slice(path.lastIndexOf('/') + 1));
const SECRETS = new RegExp(SECRET_NAMES.map(named).join('|'), 'i');
/** Names that a pattern in the text may stand for. */
const SAMPLES = [...SECRET_NAMES.map((name) => name.replaceAll('*', 'x').toLowerCase()), '.env', '.env.local', 'id_ed25519', 'id_rsa'];

export function namesOnceOnly(command: string): boolean {
  // As the shell puts words together: lines joined, without quotes.
  const text = command.replace(/\\\n/g, '').replace(/["'\\]/g, '');
  const words = text.split(/[\s;&|()<>`]+/);
  if (risksIn(text).length > 0 || WORDS.test(text) || SECRETS.test(text)) return true;
  if (words.some((word) => word.includes('=') && INSTALLS_ELSEWHERE.test(word.slice(0, word.indexOf('='))))) return true;
  if (COMMANDS.some(({ words: run, options }) => run.test(text) && (options === undefined || options.some((option) => words.some((word) => word.startsWith(option) || glob(option).test(word)))))) return true;
  return words.some(mayBeSecret);
}

/** Whether a part of `word` that the shell fills in may make a secret file's name of it. One that is nothing else names nothing. */
function mayBeSecret(word: string): boolean {
  return word.replace(/\$\{[^{}]*\}|\$\w+|\{[^{}]*\}|\[[^[\]]*\]|\?/g, '*').toLowerCase().split(/[/=:]/)
    .some((name) => name.includes('*') && /[^*]/.test(name) && SAMPLES.some((sample) => glob(name).test(sample)));
}
