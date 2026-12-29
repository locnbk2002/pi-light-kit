// Reads a shell command into the simple commands it runs: also those in substitutions, subshells, loops, function
// bodies and here-documents. Pure, no import of Pi Roam.
//
// It reads bash as far as agents write it. What it does not know for sure, it does not guess: `unclear` then says why,
// and the rules ask a person.

/** One word as the program gets it. */
export type Word = {
  /** Without its quotes. A part only the shell can know (`$x`, `$(…)`) is `COMPUTED`. */
  readonly text: string;
  /** Some of it stood in quotes or after a backslash. */
  readonly quoted: boolean;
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
  readonly inside: readonly (readonly Item[])[];
  /** What it reads as its input, where that stands in the command: a here-document or here-string. */
  readonly input?: string;
  /** Its input is the output of the command before it. */
  readonly piped: boolean;
};
/** `(…)`: a folder it changes to counts only inside. */
export type Subshell = { readonly kind: 'subshell'; readonly items: readonly Item[] };
export type Item = Command | Subshell;

export type Parsed = { readonly items: readonly Item[]; readonly unclear?: string };

const MAX_LENGTH = 100_000;
const MAX_DEPTH = 20;

class Unclear extends Error {}

/** Reads `text`; `home` is what `~` and `$HOME` stand for. With `unclear`, the items are what was read until then. */
export function parseShell(text: string, home: string): Parsed {
  if (text.length > MAX_LENGTH) return { items: [], unclear: 'it is too long to check' };
  if (text.includes(COMPUTED)) return { items: [], unclear: 'it has a character that is none' };
  const items: Item[] = [];
  try {
    // A changed HOME makes `~` something else than the agent's home folder.
    const known = /\bHOME=|\b(?:read|unset|export|declare|local|typeset)\b[^\n;|&]*\bHOME\b/.test(text) ? undefined : home;
    new Reader(text, known, 0).list(items, undefined);
    return { items };
  } catch (error) {
    if (error instanceof Unclear) return { items, unclear: error.message };
    throw error;
  }
}

/** Words that only build a compound command: what follows is a command again. */
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', '!', '{', '}', 'coproc']);
const BLANK = /[ \t]/;
/** Ends a word that stands outside quotes. */
const BREAKS = /[ \t\n;&|()<>]/;
const NAME = /[A-Za-z_][A-Za-z0-9_]*/y;

type Open = {
  assignments: Word[];
  words: Word[];
  redirects: Redirect[];
  inside: Item[][];
  input: string | undefined;
  piped: boolean;
};
type Heredoc = { readonly delimiter: string; readonly strip: boolean; readonly expand: boolean; readonly command: Open };

class Reader {
  readonly #text: string;
  readonly #home: string | undefined;
  readonly #depth: number;
  #at = 0;
  #heredocs: Heredoc[] = [];

  // A plain field for each: this file runs with its types stripped only.
  constructor(text: string, home: string | undefined, depth: number) {
    if (depth > MAX_DEPTH) throw new Unclear('it is nested too deeply to check');
    this.#text = text;
    this.#home = home;
    this.#depth = depth;
  }

  /** Reads commands into `items` until `end`, which it takes too, or the end of the text. */
  list(items: Item[], end: ')' | undefined): void {
    let open = emptyCommand();
    /** Commands stay open until their line ends: a here-document's text comes after it. */
    const finish = (piped = false) => {
      if (open.words.length + open.assignments.length + open.redirects.length + open.inside.length > 0) {
        const { input, ...rest } = open;
        const done = { kind: 'command' as const, ...rest, ...(input === undefined ? {} : { input }) };
        // The text of its here-document may still follow.
        if (this.#heredocs.some(({ command }) => command === open)) waiting.push([open, items.length]);
        items.push(done);
      }
      open = emptyCommand();
      open.piped = piped;
    };
    const waiting: [Open, number][] = [];
    const lineEnds = () => {
      this.#readHeredocs();
      settle();
    };
    const settle = () => {
      for (const [command, index] of waiting.splice(0)) items[index] = { ...(items[index] as Command), input: command.input ?? '', inside: command.inside };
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
        const { piped } = open;
        const empty = open.words.length === 0;
        finish();
        // A pipe at the end of a line goes on in the next one.
        if (empty) open.piped = piped;
        lineEnds();
      } else if (next === ';') {
        this.#at++;
        finish();
      } else if (next === '&' && this.#text[this.#at + 1] !== '>') {
        this.#at += this.#text[this.#at + 1] === '&' ? 2 : 1;
        finish();
      } else if (next === '|') {
        const double = this.#text[this.#at + 1] === '|';
        this.#at += double || this.#text[this.#at + 1] === '&' ? 2 : 1;
        finish(!double);
      } else if (next === ')') {
        if (end !== ')') throw new Unclear('its brackets do not match');
        this.#at++;
        finish();
        if (this.#heredocs.length > 0) throw new Unclear('a here-document never ends');
        settle();
        return;
      } else if (next === '(') this.#bracket(open, items);
      else if (next === '<' || next === '>' || next === '&') this.#redirect(open);
      else this.#next(open);
    }
  }

  /** An opening bracket outside a word: a subshell, arithmetic, or the brackets of a function's name. */
  #bracket(open: Open, items: Item[]): void {
    if (this.#text.startsWith('((', this.#at)) return this.#arithmetic(open, 2);
    if (open.words.length > 0) {
      const empty = /\([ \t]*\)/y;
      empty.lastIndex = this.#at;
      if (open.words.length === 1 && empty.test(this.#text)) {
        // `name() { …; }`: its body is read as if it ran at once.
        this.#at = empty.lastIndex;
        open.words.length = 0;
        return;
      }
      throw new Unclear('it has a bracket where none is expected');
    }
    this.#at++;
    const inner: Item[] = [];
    items.push({ kind: 'subshell', items: inner });
    this.list(inner, ')');
  }

  /** One word of the open command, or a keyword that starts no command. */
  #next(open: Open): void {
    const start = this.#at;
    const word = this.#word(open);
    const raw = this.#text.slice(start, this.#at);
    // The number of a redirection: `2>&1`.
    if (/^\d+$/.test(raw) && /[<>]/.test(this.#text[this.#at] ?? '')) return;
    if (open.words.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(raw)) {
      // `list=(a b)`: the values are words, not commands.
      if (this.#text[this.#at] === '(' && raw.endsWith('=')) return this.#array(open);
      open.assignments.push(word);
      return;
    }
    if (open.words.length === 0 && !word.quoted) {
      if (KEYWORDS.has(word.text)) return;
      if (word.text === 'case') throw new Unclear('it uses `case`');
      if (word.text === 'function') {
        while (BLANK.test(this.#text[this.#at] ?? '')) this.#at++;
        this.#word(open);
        return;
      }
      if (word.text === '[[') return this.#test(open);
    }
    if (word.quoted || !/[{]/.test(word.text)) open.words.push(word);
    else open.words.push(...expandBraces(word.text).map((text) => ({ text, quoted: false })));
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
      this.#heredocs.push({ delimiter: raw.replace(/["'\\]/g, ''), strip: operator === '<<-', expand: !target.quoted, command: open });
      open.input = '';
    } else if (operator === '<<<') open.input = target.text;
    else if (!(/&$/.test(operator) && /^(?:\d+|-|\d+-)$/.test(target.text))) open.redirects.push({ operator, target });
  }

  #readHeredocs(): void {
    for (const { delimiter, strip, expand, command } of this.#heredocs.splice(0)) {
      const lines: string[] = [];
      for (;;) {
        if (this.#at >= this.#text.length) throw new Unclear('a here-document never ends');
        const end = endOfLine(this.#text, this.#at);
        const line = this.#text.slice(this.#at, end);
        this.#at = Math.min(end + 1, this.#text.length);
        if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      command.input = body;
      if (expand) new Reader(body, this.#home, this.#depth + 1).#expandAll(command);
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
        text += next;
        this.#at++;
      }
    }
    // `~` after `=` or `:` in an assignment stands for the home folder too.
    if (!quoted && this.#home !== undefined) text = text.replace(/^([A-Za-z_][A-Za-z0-9_]*=)~(?=\/|$)/, (_all, name: string) => name + this.#home);
    return { text, quoted };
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
    return name === 'HOME' ? (this.#home ?? COMPUTED) : COMPUTED;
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
    return this.#text.slice(start, this.#at - 1) === 'HOME' ? this.#variable('HOME') : COMPUTED;
  }

  #substitution(open: Open): string {
    if (this.#text[this.#at] === '`') {
      const body = /`((?:[^`\\]|\\[\s\S])*)`/y;
      body.lastIndex = this.#at;
      const found = body.exec(this.#text);
      if (found === null) throw new Unclear('a backtick is never closed');
      this.#at = body.lastIndex;
      const items: Item[] = [];
      open.inside.push(items);
      new Reader(found[1]!.replace(/\\([`\\$])/g, '$1'), this.#home, this.#depth + 1).list(items, undefined);
    } else if (this.#text.startsWith('$((', this.#at)) this.#arithmetic(open, 3);
    else {
      this.#at += 2;
      this.#nested(open);
    }
    return COMPUTED;
  }

  /** The commands from here to the closing bracket. */
  #nested(open: Open): void {
    const rest = new Reader(this.#text, this.#home, this.#depth + 1);
    rest.#at = this.#at;
    const items: Item[] = [];
    open.inside.push(items);
    rest.list(items, ')');
    this.#at = rest.#at;
  }
}

const emptyCommand = (): Open => ({ assignments: [], words: [], redirects: [], inside: [], input: undefined, piped: false });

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
