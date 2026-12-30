// What a program such as `xargs` makes of its input: the words it adds to the command it runs. Pure.
//
// Only a text that stands in the command itself is known: a here-document, a here-string, or what `echo`, `printf` or
// `cat` prints from such a text in front of a pipe. Everything else is known only when it runs.

import { type Command, COMPUTED, type Word } from './shell.ts';

/** More than this many commands of one `xargs` are not looked at one by one. */
export const MAX_ROUNDS = 100;

/** What `command` prints when it only repeats a text of its own; `undefined` for all others. */
export function printedBy({ words, input, redirects }: Command): string | undefined {
  const [program, ...args] = words.map(({ text }) => text);
  switch (program?.slice(program.lastIndexOf('/') + 1)) {
    case 'cat': return args.every((text) => text === '-') && !readsFile(redirects) ? input : undefined;
    case 'echo': return echoed(args);
    case 'printf': return printed(args[0] === '--' ? args.slice(1) : args);
    default: return undefined;
  }
}

/** Whether a file is read as the input. */
export const readsFile = (redirects: Command['redirects']): boolean => redirects.some(({ operator }) => /^<[&>]?$/.test(operator));

function echoed(args: readonly string[]): string {
  const start = args.findIndex((text) => !/^-[neE]+$/.test(text));
  const text = start < 0 ? '' : args.slice(start).join(' ');
  if (!text.includes('\\')) return text;
  // Whether it understands a backslash depends on the shell.
  return args.slice(0, Math.max(start, 0)).some((option) => option.includes('e')) ? unescaped(text) : `${text}\n${unescaped(text)}`;
}

function printed([format, ...args]: readonly string[]): string | undefined {
  if (format === undefined || /^-./.test(format)) return undefined;
  const parts = format.split(/(%[-#0 +]*\d*(?:\.\d+)?[A-Za-z%])/);
  let next = 0;
  let text = '';
  do {
    const before = next;
    text += parts.map((part, index) => {
      if (index % 2 === 0) return unescaped(part);
      if (part.endsWith('%')) return '%';
      const value = args[next++] ?? '';
      if (/^%[-\d]*s$/.test(part) || part === '%d') return value;
      return part === '%b' ? unescaped(value) : COMPUTED;
    }).join('');
    if (next === before) break;
  } while (next < args.length);
  return text;
}

const SIGNS: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', '\\': '\\', '"': '"', "'": "'" };
const unescaped = (text: string): string => text.replace(/\\(?:x([\da-fA-F]{1,2})|0?([0-7]{1,3})|(.))/gs, (all, hex?: string, octal?: string, sign?: string) => {
  if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
  if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
  return SIGNS[sign!] ?? (/[cuUx]/.test(sign!) ? COMPUTED : all);
});

/** `words` of an `xargs` with each option that takes a word apart from those joined before it: `-0I {}` is `-0 -I {}`. */
export function apart(words: readonly Word[]): readonly Word[] {
  const end = words.findIndex(({ text }, index) => index > 0 && !text.startsWith('-'));
  return words.flatMap((word, index) => {
    const [, flags, rest] = /^-([0oprtx]+)([A-Za-z].*)$/s.exec(word.text) ?? [];
    return flags === undefined || (end >= 0 && index > end) ? [word] : [{ ...word, text: `-${flags}` }, { ...word, text: `-${rest}` }];
  });
}

/** The commands one `xargs` runs, as far as they are known. */
export type Rounds = {
  readonly commands: readonly (readonly Word[])[];
  /** Some words, or how they come together, are known only when it runs. */
  readonly unknown: boolean;
};

/** What `xargs` with `options` runs of `command` for the input `text`; `undefined`: nobody knows the input. */
export function roundsOf(options: readonly Word[], command: readonly Word[], text: string | undefined): Rounds {
  const { sign, delimiter, count, lines, file } = optionsOf(options.map((word) => word.text));
  const known = text !== undefined && !file && delimiter !== null;
  const operands = !known ? [COMPUTED]
    : delimiter !== undefined ? text.split(delimiter).map((each) => each.replace(/\n$/, '')).filter((each) => each !== '')
      : sign !== undefined ? text.split('\n').map((line) => wordsOf(line, false).join(' ')).filter((line) => line !== '') : wordsOf(text, true);
  const unknown = operands.some((each) => each.includes(COMPUTED));
  const word = (each: string): Word => ({ text: each, quoted: true });
  if (operands.length === 0) return { commands: [command], unknown };
  if (sign !== undefined) {
    const put = (each: string) => command.map((one) => (one.text.includes(sign) ? { ...one, text: one.text.replaceAll(sign, () => each), quoted: true } : one));
    return { commands: operands.slice(0, MAX_ROUNDS).map(put), unknown: unknown || operands.length > MAX_ROUNDS };
  }
  // How many go into one command depends on their length too, so all of them together count in any case.
  const commands = [[...command, ...operands.map(word)]];
  const groups = lines ? text!.split('\n').map((line) => wordsOf(line, true)).filter((line) => line.length > 0)
    : count === undefined ? [] : Array.from({ length: Math.ceil(operands.length / count) }, (_, index) => operands.slice(index * count, (index + 1) * count));
  if (known) commands.push(...groups.slice(0, MAX_ROUNDS).map((group) => [...command, ...group.map(word)]));
  return { commands, unknown: unknown || groups.length > MAX_ROUNDS };
}

type Options = {
  /** What stands for an operand in the command. */
  readonly sign: string | undefined;
  /** What stands between two operands; `null` when it is not known. */
  readonly delimiter: string | null | undefined;
  readonly count: number | undefined;
  /** One command for each line, or a few of them. */
  readonly lines: boolean;
  /** The operands come from a file. */
  readonly file: boolean;
};

function optionsOf(words: readonly string[]): Options {
  /** The value of the last such option: joined to it, or the next word where it has to have one. */
  const last = (short: string, long: string, optional = false): string | undefined => {
    let value: string | undefined;
    words.forEach((word, index) => {
      if (word === `-${short}` || word === `--${long}`) value = optional ? '' : (words[index + 1] ?? '');
      else if (word.startsWith(`--${long}=`)) value = word.slice(long.length + 3);
      else if (word.startsWith(`-${short}`) && !word.startsWith('--')) value = word.slice(2);
    });
    return value;
  };
  const sign = last('I', 'replace', true);
  const separate = words.findLast((_word, index) => words[index - 1] === '-I');
  const old = last('i', 'replace', true) ?? last('J', 'replace', true);
  const delimiter = words.some((word) => word === '--null' || /^-[oprtx]*0/.test(word)) ? '\0' : last('d', 'delimiter');
  const count = last('n', 'max-args');
  return {
    sign: separate ?? (sign === undefined ? (old === undefined ? undefined : old || '{}') : sign || '{}'),
    delimiter: delimiter === undefined ? undefined : unescaped(delimiter).length === 1 && !delimiter.includes(COMPUTED) ? unescaped(delimiter) : null,
    count: count === undefined ? undefined : Math.max(1, Number.parseInt(count, 10) || 1),
    lines: last('L', 'max-lines') !== undefined || last('l', 'max-lines', true) !== undefined,
    file: last('a', 'arg-file') !== undefined,
  };
}

/** `text` in words as `xargs` reads them, without quotes and backslashes; without `split` a line is one word. */
function wordsOf(text: string, split: boolean): readonly string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (const [, single, double, escaped, space, plain] of text.trim().matchAll(/'([^']*)'?|"([^"]*)"?|\\([\s\S]?)|(\s)|([^\s'"\\]+)/g)) {
    if (space !== undefined && split) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? '') + (single ?? double ?? escaped ?? space ?? plain ?? '');
  }
  return word === undefined ? words : [...words, word];
}
