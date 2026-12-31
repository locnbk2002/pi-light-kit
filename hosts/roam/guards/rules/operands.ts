// What a program such as `xargs` adds to the command it runs: the names in its input. Pure.
//
// Only a text that stands in the command itself is known: a here-document or here-string, or plain words that `echo` or
// `printf '%s\n'` prints before a pipe. How `xargs` groups and places the names is not looked at: each counts as an operand.

import { type Command, COMPUTED, isComputed, type Word } from './shell.ts';

type Fed = Pick<Command, 'words' | 'input' | 'redirects'>;

/** What `command` gets as its input when `before` stands in front of its pipe; `undefined` when only the run knows it. */
export function inputOf({ input, redirects }: Fed, before: Fed | undefined): string | undefined {
  const text = input ?? (before === undefined || redirects.some(({ operator }) => /^<[&>]?$/.test(operator)) ? undefined : printedBy(before));
  return text?.includes(COMPUTED) === true ? undefined : text;
}

function printedBy({ words, input }: Fed): string | undefined {
  const [program, ...args] = words.map(({ text }) => text);
  const [format, ...values] = args;
  const plain = (all: readonly string[]) => all.every((text) => !text.includes('\\'));
  // A here-document that is only passed on.
  if (program === 'cat' && args.length === 0) return input;
  if (program === 'echo') return plain(args) && !/^-[neE]+$/.test(format ?? '') ? args.join(' ') : undefined;
  if (program === 'printf' && (format === '%s\\n' || format === '%s')) return plain(values) ? values.join(format === '%s' ? '' : '\n') : undefined;
  return undefined;
}

const ONE_NAME = /(?:"[^"\n]*"|'[^'\n]*'|\\[^]|[^\s"'\\])+/g;

/** The names in `text`, as `xargs` reads them: a quote or a `\` keeps a space in a name. */
export function namesIn(text: string): readonly Word[] {
  const names = (text.match(ONE_NAME) ?? []).map((name) => name.replace(/"([^"\n]*)"|'([^'\n]*)'|\\([^])/g, (_all, one = '', two = '', three = '') => `${one}${two}${three}`));
  // Other programs take a whole line, or a quote as it stands. Where that makes a difference, each reading counts.
  const others = /["'\\]/.test(text) ? text.replace(/["'\\]/g, '').split(/\s+/) : [];
  return [...new Set([...names, ...others])].filter((name) => name !== '').map((name) => ({ text: name, quoted: true }));
}

/** The lines of `text`, as `parallel` reads them. */
export const linesIn = (text: string): readonly string[] => text.split('\n').filter((line) => line.trim() !== '');

/**
 * Programs that only read, whatever words they get: none has an option or a second name with which it writes a file or
 * runs a program. Not here for that reason: sort, uniq, sed, awk, find, fd, diff, file.
 */
const ONLY_READ = new Set([
  'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'ls', 'stat', 'du', 'basename', 'dirname', 'realpath', 'readlink', 'echo',
  'cksum', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'b2sum', 'cut', 'tac', 'nl',
]);

/** Whether `command` only reads, whatever else it is given. */
export function readsAnything([program, ...args]: readonly Word[]): boolean {
  // Two options of `rg` run a program.
  if (program?.text === 'rg') return !args.some((word) => isComputed(word) || /^--(?:pre|hostname-bin)(?:=|$)/.test(word.text));
  return ONLY_READ.has(program?.text ?? '');
}
