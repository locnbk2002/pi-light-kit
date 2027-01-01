// Reads a shell command into the simple commands it runs, and how they hang together: chains, pipes, branches, loops,
// subshells, functions, substitutions and here-documents. Pure, no import of Pi Roam.
//
// It reads bash as far as agents write it. What it does not know for sure, it does not guess: `unclear` then says why,
// and the rules ask a person.

import { namesSetOnce, onlySets, runsNoTexts, setsFixed } from './fixed-variables.ts';

/** One word as the program gets it. */
export type Word = {
  /** Without its quotes. A part only the shell can know (`$x`, `$(…)`) is `COMPUTED`. */
  readonly text: string;
  /** Some of it stood in quotes or after a backslash. */
  readonly quoted: boolean;
  /** The names of the variables in it whose values only the shell knows. */
  readonly uses?: readonly string[];
  /** `NAME=$(…)`: the substitution that is all of its value, as its place in `inside` and as it is written. */
  readonly printedBy?: { readonly index: number; readonly text: string };
  /** `$'…'` is in it: which signs that knows depends on the version of the shell. */
  readonly decoded?: true;
};

/** Stands for a part of a word that is known only when the command runs. */
export const COMPUTED = '\uFFFF';
export const isComputed = (word: Word | undefined): boolean => word?.text.includes(COMPUTED) === true;

export type Redirect = { readonly operator: string; readonly target: Word };

export type Command = {
  readonly kind: 'command';
  /** `NAME=value` before the program. */
  readonly assignments: readonly Word[];
  readonly words: readonly Word[];
  readonly redirects: readonly Redirect[];
  /** Commands in substitutions of its words, which run first. */
  readonly inside: readonly (readonly Step[])[];
  /** What it reads as its input, where that stands in the command: a here-document or here-string. */
  readonly input?: string;
};
/** What a pipeline is made of. */
export type Part =
  | Command
  /** `(…)`, or a list that ends in `&`: a folder it changes to counts only inside. */
  | { readonly kind: 'subshell'; readonly steps: readonly Step[] }
  /** `{ …; }`. */
  | { readonly kind: 'group'; readonly steps: readonly Step[] }
  /** `if`: its condition and branches; nobody knows which of them run. */
  | { readonly kind: 'branches'; readonly lists: readonly (readonly Step[])[] }
  /** `for`, `while`, `until`: its head and body, which run any number of times. */
  | { readonly kind: 'loop'; readonly lists: readonly (readonly Step[])[] }
  /** `name() …`: runs when it is called. */
  | { readonly kind: 'function'; readonly name: string; readonly steps: readonly Step[] };
/** One pipeline. It runs after the one before it: always, only when that one worked, or only when it did not. */
export type Step = { readonly after: 'any' | 'success' | 'failure'; readonly parts: readonly Part[]; readonly negated: boolean };

export type Parsed = { readonly steps: readonly Step[]; readonly unclear?: string };

const MAX_LENGTH = 100_000;
const MAX_DEPTH = 20;

class Unclear extends Error {}

/** A changed HOME makes `~` something else than the agent's home folder. */
const MOVES_HOME = /\bHOME=|\b(?:read|unset|export|declare|local|typeset)\b[^\n;|&]*\bHOME\b/;

/**
 * Reads `text`; `home` is what `~` and `$HOME` stand for. With `unclear`, the steps are what was read until then.
 * `follows`: a variable that the text sets to a fixed value stands for that value from there on.
 */
export function parseShell(text: string, home: string, follows = false): Parsed {
  if (text.length > MAX_LENGTH) return { steps: [], unclear: 'it is too long to check' };
  if (text.includes(COMPUTED)) return { steps: [], unclear: 'it has a character that is none' };
  const first = read(text, home, NO_NAMES);
  // Until all of it can be read, nobody knows what of it is only a text.
  if (first.unclear !== undefined) return MOVES_HOME.test(text) ? read(text, undefined, NO_NAMES) : first;
  // Where this shell may run a text, such a text may be a here-document.
  const code = (runsNoTexts(first.steps) ? first.literal : []).reduceRight((rest, [from, to]) => rest.slice(0, from) + rest.slice(to), text);
  const known = MOVES_HOME.test(code) ? undefined : home;
  const names = follows ? namesSetOnce(first.steps, code) : NO_NAMES;
  return known === home && names.size === 0 ? { steps: first.steps } : read(text, known, names);
}

const NO_NAMES: ReadonlySet<string> = new Set();
/** Where a part of the text begins and ends. */
type Range = readonly [from: number, to: number];

/** `literal`: the here-documents that `cat` and `tee` only pass on, and in which the shell replaces nothing. `names`: the variables whose values count. */
function read(text: string, home: string | undefined, names: ReadonlySet<string>): Parsed & { readonly literal: readonly Range[] } {
  const tokens: Token[] = [];
  const literal: Range[] = [];
  try {
    new Reader(text, home, 0, { names, values: new Map(), literal }).list(tokens, undefined);
    return { steps: stepsOf(tokens, true), literal };
  } catch (error) {
    if (error instanceof Unclear) return { steps: stepsOf(tokens, false), unclear: error.message, literal };
    throw error;
  }
}

/** What the reader makes of a text, before its parts are put together. */
type Token =
  | { readonly kind: 'sign'; readonly sign: string }
  | { readonly kind: 'function'; readonly name: string }
  | { readonly kind: 'command'; readonly command: RawCommand }
  | { readonly kind: 'subshell'; readonly tokens: readonly Token[] };
type RawCommand = Omit<Command, 'inside'> & { readonly inside: readonly (readonly Token[])[] };

const BRANCHES = new Set(['then', 'elif', 'else', 'fi']);
const NO_SIGNS: ReadonlySet<string> = new Set();

/** The steps of `tokens`. `whole`: the text was read to its end, so what does not fit is an error; else it is passed over. */
function stepsOf(tokens: readonly Token[], whole: boolean, nesting = 0): readonly Step[] {
  let at = 0;
  const skip = (...signs: readonly string[]) => {
    for (let token = tokens[at]; token?.kind === 'sign' && signs.includes(token.sign); token = tokens[at]) at++;
  };
  const wrong = (why: string) => {
    if (whole) throw new Unclear(why);
  };
  /** The steps up to one of `ends`, which it takes too and returns. */
  const until = (ends: ReadonlySet<string>, depth: number): { readonly steps: readonly Step[]; readonly end?: string } => {
    const steps: Step[] = [];
    let after: Step['after'] = 'any';
    /** Where the chain of `&&` and `||` begins that a `&` would put into the background as a whole. */
    let chain = 0;
    for (;;) {
      const token = tokens[at];
      if (token === undefined) {
        if (ends.size > 0) wrong('a part of it never ends');
        return { steps };
      }
      if (token.kind === 'sign') {
        const { sign } = token;
        if (ends.has(sign)) {
          at++;
          return { steps, end: sign };
        }
        if (sign === '&&' || sign === '||') {
          at++;
          after = sign === '&&' ? 'success' : 'failure';
          skip('\n');
          continue;
        }
        if (sign === ';' || sign === '\n' || sign === '&' || sign === '|') {
          at++;
          if (sign === '&' && steps.length > chain) steps.push({ after: 'any', parts: [{ kind: 'subshell', steps: steps.splice(chain) }], negated: false });
          after = 'any';
          chain = steps.length;
          continue;
        }
      }
      const parts: Part[] = [];
      const negated = token.kind === 'sign' && token.sign === '!';
      for (;;) {
        skip('!');
        const part = one(depth + 1);
        if (part !== undefined) parts.push(part);
        const next = tokens[at];
        if (next?.kind !== 'sign' || next.sign !== '|') break;
        at++;
        skip('\n');
      }
      if (after === 'any') chain = steps.length;
      if (parts.length > 0) steps.push({ after, parts, negated });
      after = 'any';
    }
  };
  /** One command, simple or compound, with the redirections behind it. */
  const one = (depth: number): Part | undefined => {
    const token = tokens[at];
    if (token === undefined) return undefined;
    at++;
    const part = compound(token, depth);
    const next = tokens[at];
    if (part === undefined || part.kind === 'command' || next?.kind !== 'command' || next.command.words.length > 0) return part;
    // The files are opened before anything inside runs.
    at++;
    return { kind: 'group', steps: [commandOf(next.command), part].map((each) => ({ after: 'any', parts: [each], negated: false })) };
  };
  const compound = (token: Token, depth: number): Part | undefined => {
    if (token.kind === 'command') return commandOf(token.command);
    if (nesting + depth > MAX_DEPTH) {
      // Without the brackets, everything inside is still read.
      wrong('it is nested too deeply to check');
      if (token.kind === 'subshell') return { kind: 'subshell', steps: flat(token.tokens) };
      return undefined;
    }
    if (token.kind === 'subshell') return { kind: 'subshell', steps: stepsOf(token.tokens, whole, nesting + depth) };
    if (token.kind === 'function') {
      skip('\n');
      const body = one(depth + 1);
      return { kind: 'function', name: token.name, steps: body === undefined ? [] : [{ after: 'any', parts: [body], negated: false }] };
    }
    switch (token.sign) {
      case '{': return { kind: 'group', steps: until(new Set(['}']), depth).steps };
      case 'if': {
        const lists: (readonly Step[])[] = [];
        for (;;) {
          const { steps, end } = until(BRANCHES, depth);
          lists.push(steps);
          if (end === undefined || end === 'fi') return { kind: 'branches', lists };
        }
      }
      case 'loop': return { kind: 'loop', lists: [until(new Set(['do']), depth).steps, until(new Set(['done']), depth).steps] };
      default:
        wrong('its parts do not fit together');
        return undefined;
    }
  };
  const commandOf = ({ inside, ...rest }: RawCommand): Command => ({ ...rest, inside: inside.map((each) => stepsOf(each, whole, nesting + 1)) });
  /** Every command, whatever it stands in. */
  const flat = (all: readonly Token[]): readonly Step[] => {
    const steps: Step[] = [];
    const left = [...all];
    for (let token = left.shift(); token !== undefined; token = left.shift()) {
      if (token.kind === 'subshell') left.unshift(...token.tokens);
      else if (token.kind === 'command') steps.push({ after: 'any', parts: [{ ...token.command, inside: token.command.inside.map(flat) }], negated: false });
    }
    return steps;
  };
  return until(NO_SIGNS, 0).steps;
}

/** Words that only build a compound command: what follows is a command again. */
const KEYWORDS: ReadonlyMap<string, string> = new Map([
  ...['if', 'then', 'elif', 'else', 'fi', 'do', 'done', '!', '{', '}'].map((word) => [word, word] as const),
  ...['while', 'until', 'for', 'select'].map((word) => [word, 'loop'] as const),
]);
/** Commands the check follows by what they do: with another meaning, nothing after them is certain. */
const MEANT = new Set(['cd', 'pushd', 'popd', 'exit', 'builtin', 'command', 'eval', 'exec', 'source', '.', 'export']);
const BLANK = /[ \t]/;
/** Ends a word that stands outside quotes. */
const BREAKS = /[ \t\n;&|()<>]/;
const NAME = /[A-Za-z_][A-Za-z0-9_]*/y;

type Open = {
  assignments: Word[];
  words: Word[];
  redirects: Redirect[];
  inside: Token[][];
  input: string | undefined;
};
/** What all readers of one text share. */
type Shared = {
  readonly names: ReadonlySet<string>;
  /** The values of `names`, each from where it is set. */
  readonly values: Map<string, string>;
  readonly literal: Range[];
};
type Heredoc = { readonly delimiter: string; readonly strip: boolean; readonly expand: boolean; readonly command: Open };

class Reader {
  readonly #text: string;
  readonly #home: string | undefined;
  readonly #depth: number;
  readonly #shared: Shared;
  #at = 0;
  /** How many round brackets stand open here. */
  #brackets = 0;
  /** The variables of the word that is being read. */
  #uses: string[] = [];
  /** The word that is being read has a known value of a variable in it: then it is no keyword, whatever it says. */
  #replaced = false;
  /** The signs of a list in braces in that word that stand outside quotes, as they follow each other. */
  #braces = '';
  #heredocs: Heredoc[] = [];
  /** It reads the whole text, where its places are those of the text, and not a part that was taken out. */
  #inText: boolean;

  // A plain field for each: this file runs with its types stripped only.
  constructor(text: string, home: string | undefined, depth: number, shared: Shared) {
    if (depth > MAX_DEPTH) throw new Unclear('it is nested too deeply to check');
    this.#text = text;
    this.#home = home;
    this.#depth = depth;
    this.#shared = shared;
    this.#inText = depth === 0;
  }

  /** Reads commands into `tokens` until `end`, which it takes too, or the end of the text. */
  list(tokens: Token[], end: ')' | undefined): void {
    let open = emptyCommand();
    /** Commands stay open until their line ends: a here-document's text comes after it. */
    const finish = (sign?: string) => {
      if (open.words.length + open.assignments.length + open.redirects.length + open.inside.length > 0) {
        const { input, ...rest } = open;
        // What a here-document of this line replaces still comes before this, although it is read after it.
        if (this.#heredocs.length === 0 && onlySets(open)) this.#learn(open.assignments);
        // The text of its here-document may still follow.
        if (this.#heredocs.some(({ command }) => command === open)) waiting.push([open, tokens.length]);
        tokens.push({ kind: 'command', command: { kind: 'command', ...rest, ...(input === undefined ? {} : { input }) } });
      }
      if (sign !== undefined) tokens.push({ kind: 'sign', sign });
      open = emptyCommand();
    };
    const waiting: [Open, number][] = [];
    const lineEnds = () => {
      this.#readHeredocs();
      settle();
    };
    const settle = () => {
      for (const [{ assignments, words, redirects, inside, input = '' }, index] of waiting.splice(0)) {
        tokens[index] = { kind: 'command', command: { kind: 'command', assignments, words, redirects, inside, input } };
      }
    };
    for (;;) {
      const next = this.#text[this.#at];
      if (next === undefined) {
        if (end !== undefined) throw new Unclear('a bracket is never closed');
        finish();
        if (this.#heredocs.length > 0) throw new Unclear('a here-document never ends');
        settle();
        return;
      }
      if (BLANK.test(next)) this.#at++;
      else if (next === '\\' && this.#text[this.#at + 1] === '\n') this.#at += 2;
      else if (next === '#') this.#at = endOfLine(this.#text, this.#at);
      else if (next === '\n') {
        this.#at++;
        finish('\n');
        lineEnds();
      } else if (next === ';') {
        this.#at++;
        finish(';');
      } else if (next === '&' && this.#text[this.#at + 1] !== '>') {
        const double = this.#text[this.#at + 1] === '&';
        this.#at += double ? 2 : 1;
        finish(double ? '&&' : '&');
      } else if (next === '|') {
        const double = this.#text[this.#at + 1] === '|';
        this.#at += double || this.#text[this.#at + 1] === '&' ? 2 : 1;
        finish(double ? '||' : '|');
      } else if (next === ')') {
        if (end !== ')') throw new Unclear('its brackets do not match');
        this.#at++;
        finish();
        if (this.#heredocs.length > 0) throw new Unclear('a here-document never ends');
        settle();
        return;
      } else if (next === '(') this.#bracket(open, tokens);
      else if (next === '<' || next === '>' || next === '&') this.#redirect(open);
      else this.#next(open, tokens);
    }
  }

  /** Notes the values that hold from here on. */
  #learn(assignments: readonly Word[]): void {
    for (const word of assignments) {
      const set = setsFixed(word);
      if (set !== undefined && word.decoded !== true && this.#shared.names.has(set.name)) this.#shared.values.set(set.name, set.value);
    }
  }

  /** An opening bracket outside a word: a subshell, arithmetic, or the brackets of a function's name. */
  #bracket(open: Open, tokens: Token[]): void {
    if (this.#text.startsWith('((', this.#at)) return this.#arithmetic(open, 2);
    if (open.words.length > 0) {
      const empty = /\([ \t]*\)/y;
      empty.lastIndex = this.#at;
      if (open.words.length === 1 && empty.test(this.#text)) {
        // `name() { …; }`.
        this.#at = empty.lastIndex;
        this.#function(open.words.splice(0)[0]!.text, tokens);
        return;
      }
      throw new Unclear('it has a bracket where none is expected');
    }
    this.#at++;
    if (++this.#brackets > MAX_DEPTH) throw new Unclear('it is nested too deeply to check');
    const inner: Token[] = [];
    tokens.push({ kind: 'subshell', tokens: inner });
    this.list(inner, ')');
    this.#brackets--;
  }

  #function(name: string, tokens: Token[]): void {
    if (MEANT.has(name)) throw new Unclear(`it gives \`${name}\` another meaning`);
    tokens.push({ kind: 'function', name });
  }

  /** One word of the open command, or a keyword that starts no command. */
  #next(open: Open, tokens: Token[]): void {
    const start = this.#at;
    const before = open.inside.length;
    const word = this.#word(open);
    const replaced = this.#replaced;
    const braces = this.#braces;
    const raw = this.#text.slice(start, this.#at);
    // The number of a redirection: `2>&1`.
    if (/^\d+$/.test(raw) && /[<>]/.test(this.#text[this.#at] ?? '')) return;
    if (open.words.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(raw)) {
      // `list=(a b)`: the values are words, not commands.
      if (this.#text[this.#at] === '(' && raw.endsWith('=')) return this.#array(open);
      const [, printed] = /^\w+=(?:\$\(([^()]*)\)|"\$\(([^()]*)\)")$/.exec(raw)?.filter((part) => part !== undefined) ?? [];
      open.assignments.push(printed === undefined || open.inside.length !== before + 1 ? { ...word, ...(raw.includes("$'") ? { decoded: true } : {}) } : { ...word, printedBy: { index: before, text: printed } });
      return;
    }
    if (open.words.length === 0 && !word.quoted && !replaced) {
      const keyword = KEYWORDS.get(word.text);
      if (keyword !== undefined) {
        tokens.push({ kind: 'sign', sign: keyword });
        // `for x in a b`: its words are read as a command that does nothing.
        if (/^(?:for|select)$/.test(word.text)) open.words.push(word);
        return;
      }
      // In front of brackets it is no program: `time { …; }`.
      if (word.text === 'time' && /^[ \t]+(?:-p[ \t]+)?[({]/.test(this.#text.slice(this.#at, this.#at + 40))) {
        this.#at = this.#text.slice(this.#at).search(/[({]/) + this.#at;
        return;
      }
      if (word.text === 'coproc') throw new Unclear('it uses `coproc`');
      if (word.text === 'case') throw new Unclear('it uses `case`');
      if (word.text === 'function') {
        while (BLANK.test(this.#text[this.#at] ?? '')) this.#at++;
        this.#function(this.#word(open).text, tokens);
        const brackets = /[ \t]*\([ \t]*\)/y;
        brackets.lastIndex = this.#at;
        if (brackets.test(this.#text)) this.#at = brackets.lastIndex;
        return;
      }
      if (word.text === '[[') return this.#test(open);
    }
    // Braces outside quotes make a list also where another part of the word stands in quotes: `"$d"/{a,b}`.
    if (word.quoted && /\{.*\}/.test(braces) && /,|\.\./.test(word.text)) {
      const isPlain = word.text.replace(/[^{},]/g, '') === braces && /^[^{}]*\{[^{}]*\}[^{}]*$/.test(word.text);
      // Which signs stand in quotes is not told apart, so what follows the first brace stays unknown.
      const texts = isPlain ? expandBraces(word.text) : [word.text.slice(0, word.text.indexOf('{')) + COMPUTED];
      open.words.push(...texts.map((text) => ({ ...word, text })));
    } else if (word.quoted || !/[{]/.test(word.text)) open.words.push(word);
    else open.words.push(...expandBraces(word.text).map((text) => ({ ...word, text })));
  }

  #array(open: Open): void {
    this.#at++;
    for (;;) {
      const next = this.#text[this.#at];
      if (next === undefined) throw new Unclear('a bracket is never closed');
      if (next === ')') return void this.#at++;
      if (BLANK.test(next) || next === '\n') this.#at++;
      else if (next === '#') this.#at = endOfLine(this.#text, this.#at);
      else if (BREAKS.test(next)) throw new Unclear('its brackets do not match');
      else this.#word(open);
    }
  }

  /** `[[ … ]]`: a test, whose signs are no operators of the shell. */
  #test(open: Open): void {
    open.words.push({ text: '[[', quoted: false });
    for (;;) {
      const next = this.#text[this.#at];
      if (next === undefined) throw new Unclear('a test is never closed');
      if (BLANK.test(next) || /[\n&|()<>]/.test(next)) this.#at++;
      else if (next === ';') throw new Unclear('a test is never closed');
      else {
        const word = this.#word(open);
        open.words.push(word);
        if (word.text === ']]' && !word.quoted) return;
      }
    }
  }

  /** `((…))` and `$((…))`: numbers only, unless something is substituted into them. */
  #arithmetic(open: Open, brackets: number): void {
    this.#at += brackets;
    let depth = 2;
    while (depth > 0) {
      const next = this.#text[this.#at];
      if (next === undefined) throw new Unclear('a bracket is never closed');
      if (next === '`' || (next === '$' && this.#text[this.#at + 1] === '(')) {
        this.#substitution(open);
        continue;
      }
      if (next === '(') depth++;
      if (next === ')') {
        depth--;
        // `((a); b)` is a subshell in a subshell, not arithmetic: the last two brackets stand together.
        if (depth === 1 && this.#text[this.#at + 1] !== ')') throw new Unclear('its brackets can be read in two ways');
      }
      this.#at++;
    }
  }

  #redirect(open: Open): void {
    const sign = /&>>|&>|<<<|<<-|<<|<>|<&|>>|>\||>&|<|>/y;
    sign.lastIndex = this.#at;
    const operator = sign.exec(this.#text)?.[0];
    if (operator === undefined) throw new Unclear('it has a sign where none is expected');
    if ((operator === '<' || operator === '>') && this.#text[this.#at + 1] === '(') {
      open.words.push(this.#word(open));
      return;
    }
    this.#at = sign.lastIndex;
    while (BLANK.test(this.#text[this.#at] ?? '')) this.#at++;
    if (this.#text[this.#at] === undefined || this.#text[this.#at] === '\n') throw new Unclear('a redirection names nothing');
    const start = this.#at;
    const target = this.#word(open);
    if (operator === '<<' || operator === '<<-') {
      const raw = this.#text.slice(start, this.#at);
      const delimiter = delimiterOf(raw);
      if (delimiter === undefined) throw new Unclear('a here-document has an unusual end');
      this.#heredocs.push({ delimiter, strip: operator === '<<-', expand: !target.quoted, command: open });
      open.input = '';
    } else if (operator === '<<<') open.input = target.text;
    else if (!(/&$/.test(operator) && /^(?:\d+|-|\d+-)$/.test(target.text))) open.redirects.push({ operator, target });
  }

  #readHeredocs(): void {
    for (const { delimiter, strip, expand, command } of this.#heredocs.splice(0)) {
      const lines: string[] = [];
      const start = this.#at;
      for (;;) {
        if (this.#at >= this.#text.length) throw new Unclear('a here-document never ends');
        const end = endOfLine(this.#text, this.#at);
        let line = this.#text.slice(this.#at, end);
        this.#at = Math.min(end + 1, this.#text.length);
        // Where the shell fills something in, it first joins a line that ends with a backslash and the next one.
        while (expand && /(?<!\\)(?:\\\\)*\\$/.test(line) && this.#at < this.#text.length) {
          const next = endOfLine(this.#text, this.#at);
          line += `\n${this.#text.slice(this.#at, next)}`;
          this.#at = Math.min(next + 1, this.#text.length);
        }
        const joined = expand ? line.replaceAll('\\\n', '') : line;
        if ((strip ? joined.replace(/^\t+/, '') : joined) === delimiter) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      command.input = body;
      if (expand) new Reader(body, this.#home, this.#depth + 1, this.#shared).#expandAll(command);
      else if (this.#inText && /^(?:cat|tee)$/.test(command.words[0]?.text ?? '')) this.#shared.literal.push([start, this.#at]);
    }
  }

  /** Reads the substitutions in the text of a here-document, where nothing else is special. */
  #expandAll(open: Open): void {
    while (this.#at < this.#text.length) {
      const next = this.#text[this.#at];
      if (next === '\\') this.#at += 2;
      else if (next === '$' || next === '`') this.#dollar(open);
      else this.#at++;
    }
  }

  /** One word, from here to the next break outside quotes. */
  #word(open: Open): Word {
    let text = '';
    let quoted = false;
    const start = this.#at;
    this.#uses = [];
    this.#replaced = false;
    this.#braces = '';
    for (;;) {
      const next = this.#text[this.#at];
      if (next === undefined) break;
      if (next === '\\') {
        const after = this.#text[this.#at + 1];
        if (after === undefined) throw new Unclear('it ends in the middle of a word');
        this.#at += 2;
        if (after === '\n') continue;
        text += after;
        quoted = true;
      } else if (next === "'") {
        const end = this.#text.indexOf("'", this.#at + 1);
        if (end < 0) throw new Unclear('a quote is never closed');
        text += this.#text.slice(this.#at + 1, end);
        this.#at = end + 1;
        quoted = true;
      } else if (next === '"') {
        text += this.#doubleQuoted(open);
        quoted = true;
      } else if (next === '$' && this.#text[this.#at + 1] === "'") {
        text += this.#ansiQuoted();
        quoted = true;
      } else if (next === '$' && this.#text[this.#at + 1] === '"') this.#at++;
      else if (next === '$' || next === '`') text += this.#dollar(open);
      else if ((next === '<' || next === '>') && this.#text[this.#at + 1] === '(' && this.#at === start) {
        this.#at += 2;
        this.#nested(open);
        text += COMPUTED;
      } else if (next === '~' && this.#at === start && /^~(?:[/ \t\n;&|()<>]|$)/.test(this.#text.slice(start, start + 2))) {
        text += this.#home ?? COMPUTED;
        this.#at++;
      } else if (next === '(' && /[@?*+!]$/.test(text) && !quoted) throw new Unclear('it uses a pattern with brackets');
      else if (BREAKS.test(next)) break;
      else {
        if (/[{},]/.test(next)) this.#braces += next;
        text += next;
        this.#at++;
      }
    }
    // `~` after `=` or `:` in an assignment stands for the home folder too.
    if (!quoted && this.#home !== undefined) text = text.replace(/^([A-Za-z_][A-Za-z0-9_]*=)~(?=\/|$)/, (_all, name: string) => name + this.#home);
    return { text, quoted, ...(this.#uses.length === 0 ? {} : { uses: this.#uses }) };
  }

  #doubleQuoted(open: Open): string {
    let text = '';
    this.#at++;
    for (;;) {
      const next = this.#text[this.#at];
      if (next === undefined) throw new Unclear('a quote is never closed');
      if (next === '"') {
        this.#at++;
        return text;
      }
      if (next === '\\') {
        const after = this.#text[this.#at + 1] ?? '';
        this.#at += 2;
        if (after !== '\n') text += /[$`"\\]/.test(after) ? after : `\\${after}`;
      } else if (next === '$' || next === '`') text += this.#dollar(open);
      else {
        text += next;
        this.#at++;
      }
    }
  }

  #ansiQuoted(): string {
    const body = /\$'((?:[^'\\]|\\[\s\S])*)'/y;
    body.lastIndex = this.#at;
    const found = body.exec(this.#text);
    if (found === null) throw new Unclear('a quote is never closed');
    this.#at = body.lastIndex;
    return found[1]!.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g, (_all, x, u, big, octal, plain) => {
      const code = x ?? u ?? big;
      if (code !== undefined || octal !== undefined) return String.fromCodePoint(Math.min(parseInt(code ?? octal, code === undefined ? 8 : 16), 0x10ffff));
      const known: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
      if (plain === 'c') throw new Unclear('it uses a control character');
      return known[plain as string] ?? (plain as string);
    });
  }

  /** `$name`, `${…}`, `$(…)`, `$((…))` or a backtick: what the word gets for it. */
  #dollar(open: Open): string {
    if (this.#text[this.#at] === '`' || this.#text.startsWith('$(', this.#at)) return this.#substitution(open);
    if (this.#text.startsWith('${', this.#at)) return this.#parameter(open);
    NAME.lastIndex = this.#at + 1;
    const name = NAME.exec(this.#text)?.[0];
    if (name !== undefined) {
      this.#at = NAME.lastIndex;
      return this.#variable(name);
    }
    if (/[0-9@*#?$!-]/.test(this.#text[this.#at + 1] ?? '')) {
      this.#at += 2;
      return COMPUTED;
    }
    this.#at++;
    return '$';
  }

  #variable(name: string): string {
    if (name === 'HOME' && this.#home !== undefined) return this.#home;
    const value = this.#shared.values.get(name);
    if (value !== undefined) {
      this.#replaced = true;
      return value;
    }
    this.#uses.push(name);
    return COMPUTED;
  }

  /** `${…}`, with the substitutions in it. */
  #parameter(open: Open): string {
    const start = this.#at + 2;
    this.#at = start;
    for (let depth = 1; ; ) {
      const next = this.#text[this.#at];
      if (next === undefined) throw new Unclear('a bracket is never closed');
      if (next === '\\') this.#at += 2;
      else if (next === "'") {
        // Inside double quotes a single quote is only a character; either way nothing runs in it.
        this.#at++;
      } else if (next === '`' || (next === '$' && this.#text[this.#at + 1] === '(')) this.#substitution(open);
      else {
        if (next === '{') depth++;
        if (next === '}') depth--;
        this.#at++;
        if (depth === 0) break;
      }
    }
    const inner = this.#text.slice(start, this.#at - 1);
    if (inner === 'HOME' || this.#shared.values.has(inner)) return this.#variable(inner);
    this.#uses.push(...(/^[A-Za-z_]\w*/.exec(inner) ?? []));
    return COMPUTED;
  }

  #substitution(open: Open): string {
    if (this.#text[this.#at] === '`') {
      const body = /`((?:[^`\\]|\\[\s\S])*)`/y;
      body.lastIndex = this.#at;
      const found = body.exec(this.#text);
      if (found === null) throw new Unclear('a backtick is never closed');
      this.#at = body.lastIndex;
      const tokens: Token[] = [];
      open.inside.push(tokens);
      new Reader(found[1]!.replace(/\\([`\\$])/g, '$1'), this.#home, this.#depth + 1, this.#shared).list(tokens, undefined);
    } else if (this.#text.startsWith('$((', this.#at)) this.#arithmetic(open, 3);
    else {
      this.#at += 2;
      this.#nested(open);
    }
    return COMPUTED;
  }

  /** The commands from here to the closing bracket. */
  #nested(open: Open): void {
    const rest = new Reader(this.#text, this.#home, this.#depth + 1, this.#shared);
    rest.#at = this.#at;
    rest.#inText = this.#inText;
    const tokens: Token[] = [];
    open.inside.push(tokens);
    rest.list(tokens, ')');
    this.#at = rest.#at;
  }
}

const emptyCommand = (): Open => ({ assignments: [], words: [], redirects: [], inside: [], input: undefined });

/** The line that ends a here-document: the shell only takes the quotes off. `undefined` for anything but the plain ways to write it. */
const delimiterOf = (raw: string): string | undefined => (/^[^'"\\$`]+$/.test(raw) ? raw : /^(?:'([^'\n]*)'|"([^"\\$`\n]*)"|\\([\w.-]+))$/.exec(raw)?.slice(1).find((part) => part !== undefined));

const endOfLine = (text: string, from: number) => {
  const end = text.indexOf('\n', from);
  return end < 0 ? text.length : end;
};

/** `a{b,c}` as `ab` and `ac`. Other uses of braces stay as they are written, except where they could hide a word. */
function expandBraces(text: string): string[] {
  const found = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(text);
  if (found === null) {
    if (/\{[^}]*(?:,|\.\.)/.test(text)) throw new Unclear('it uses nested braces');
    return [text];
  }
  const [, before, middle, after] = found as unknown as [string, string, string, string];
  if (middle.includes(',')) return middle.split(',').map((part) => before + part + after);
  if (middle.includes('..')) return [before + COMPUTED + after];
  return [text];
}
