// Which variables of a command have one value that stands in its text, so that `W=~/code/work; cd $W` can be judged as
// `cd ~/code/work`. Pure.
//
// A wrong value would let a dangerous command pass as a harmless one. So this knows few cases and gives up in all others:
// the text sets the variable once, in a command of its own that certainly runs, and has nothing in it that could set one
// in another way. Nothing here follows branches, loops or functions.

import { type Command, isComputed, type Step, type Word } from './shell.ts';

/** They set variables that are not named, or not in a way this reads, or give a program another meaning. */
const CHANGERS = new Set(['eval', 'source', 'trap', 'alias', 'readarray', 'mapfile', 'getopts', 'let', 'enable', 'coproc', 'fc', 'bind', 'complete', 'compgen']);
/** They set the variables they name. */
const SETTERS = new Set(['read', 'unset', 'export', 'declare', 'typeset', 'local', 'readonly', 'for', 'select', 'wait']);
/** Run the command behind them in this shell. */
const IN_FRONT = new Set(['command', 'builtin', 'time', 'exec']);

/** The shell, or a program it starts, gives these a meaning or a value of its own. */
const SPECIAL = new RegExp(`^(?:${[
  'HOME', 'PATH', 'PWD', 'OLDPWD', 'CDPATH', 'IFS', 'ENV', 'SHELL', 'SHELLOPTS', 'RANDOM', 'SRANDOM', 'SECONDS', 'LINENO', 'EPOCH\\w*', 'PIPESTATUS', 'UID', 'EUID', 'PPID',
  'GROUPS', 'DIRSTACK', 'FUNC\\w*', 'HOST\\w*', 'HIST\\w*', 'MACHTYPE', 'OSTYPE', 'OPT\\w*', 'REPLY', 'MAPFILE', 'COPROC', 'COLUMNS', 'LINES', 'SHLVL', 'POSIXLY_CORRECT', 'GLOB\\w*',
  'BASH\\w*', 'COMP\\w*', 'READLINE\\w*', 'PROMPT\\w*', 'PS\\d', 'TMOUT', 'TIMEFORMAT', 'LC_\\w+', 'LANG\\w*', 'XDG_\\w+', 'LD_\\w+', 'DYLD_\\w+', '_',
].join('|')})$`);

/** A value the shell neither splits into words nor takes for a pattern or a list, and that means the same wherever it stands. */
const PLAIN = /^[\w./@%+:-]+$/;

/** Signs that can set a variable: arithmetic, tests that count, a list, a redirection into a variable. */
const SETS_SILENTLY = /\(\(|\$\[|\[\[|\b[A-Za-z_]\w*\+?=\(|\{\w+\}[<>]/;
/** What `${…}` may say without setting a variable or running something. */
const ONLY_USES = /^\$\{#?[A-Za-z_]\w*(?:(?:[%#]|:?-)[^{}$`]*)?\}/;

/** `NAME=value` with a name and a value this can follow; `undefined` for anything else. */
export function setsFixed({ text }: Word): { readonly name: string; readonly value: string } | undefined {
  const [, name, value] = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(text) ?? [];
  return name === undefined || value === undefined || SPECIAL.test(name) || !PLAIN.test(value) ? undefined : { name, value };
}

/** Whether `command` only sets variables. */
export const onlySets = ({ words, redirects, inside, assignments }: { readonly [Part in 'words' | 'redirects' | 'inside' | 'assignments']: readonly unknown[] }): boolean =>
  assignments.length > 0 && words.length + redirects.length + inside.length === 0;

/** The names whose one value holds from where it is set to the end. `text` is what was read as `steps`. */
export function namesSetOnce(steps: readonly Step[], text: string): ReadonlySet<string> {
  const none = new Set<string>();
  // The shell joins lines before it looks for signs.
  const joined = text.replaceAll('\\\n', '');
  if (SETS_SILENTLY.test(joined)) return none;
  for (const { index } of joined.matchAll(/\$\{/g)) if (!ONLY_USES.test(joined.slice(index))) return none;

  /** How often each is set, wherever that is. */
  const times = new Map<string, number>();
  const sets = (word: string) => {
    const name = /^[A-Za-z_]\w*/.exec(word)?.[0];
    if (name !== undefined) times.set(name, (times.get(name) ?? 0) + 1);
  };
  for (const { assignments, words } of commandsIn(steps)) {
    for (const { text: set } of assignments) {
      // With another IFS the shell splits values elsewhere. In front of a command it holds for that one alone.
      if (/^\w+\[/.test(set) || (set.startsWith('IFS') && words.length === 0)) return none;
      sets(set);
    }
    if (!isFollowed(words)) return none;
    if (!words.some(({ text: word }) => SETTERS.has(word))) continue;
    if (words.some(({ text: word }) => word.startsWith('IFS'))) return none;
    // Twice: one of them is never the only one.
    for (const { text: word } of words) for (let more = 0; more < 2; more++) sets(word);
  }

  return new Set(steps.flatMap(({ after, parts, negated }) => {
    const [part, ...others] = parts;
    if (after !== 'any' || negated || others.length > 0 || part?.kind !== 'command' || !onlySets(part)) return [];
    // Whether the value is a fixed one shows when it is read again: it may hold another of these names.
    return part.assignments.flatMap(({ text: set }) => /^[A-Za-z_]\w*(?==)/.exec(set)?.[0] ?? []).filter((name) => times.get(name) === 1);
  }));
}

/** Whether it is known which variables a command with these words can set. */
function isFollowed(words: readonly Word[]): boolean {
  const start = words.findIndex(({ text }, index) => !IN_FRONT.has(text) && (index === 0 || !text.startsWith('-')));
  const [program, ...args] = start < 0 ? [] : words.slice(start);
  if (program === undefined) return true;
  // Also as a later word: a program nobody listed may run it in this shell.
  if (isComputed(program) || program.text === '.' || words.some(({ text }) => CHANGERS.has(text))) return false;
  if (program.text === 'printf') return !isComputed(args[0]) && args[0]?.text.startsWith('-') !== true;
  // `read -ra name` and `read -aname` set a name in their options.
  const setter = words.findIndex(({ text }) => SETTERS.has(text));
  return setter < 0 || words[setter]!.text === 'for' || words.slice(setter + 1).every((word) => !isComputed(word) && (!word.text.startsWith('-') || /^-[rs]+$/.test(word.text)));
}

/** Every command of `steps`, whatever it stands in. */
function commandsIn(steps: readonly Step[]): readonly Command[] {
  return steps.flatMap(({ parts }) => parts.flatMap((part): readonly Command[] => {
    if (part.kind === 'command') return [part, ...part.inside.flatMap(commandsIn)];
    return 'steps' in part ? commandsIn(part.steps) : part.lists.flatMap(commandsIn);
  }));
}
