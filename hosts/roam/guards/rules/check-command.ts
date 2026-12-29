// Holds a shell command against the rules. Pure: what depends on the disk comes back as `touches`.
//
// Every command it runs counts, wherever it stands: after `;`, `&&` and `|`, in substitutions, loops and functions,
// behind `env`, `xargs`, `find -exec` or `timeout`, and in the text given to another shell. What cannot be known
// beforehand (a program named by a variable, a text that cannot be read) asks.

import { posix } from 'node:path';
import {
  COMMAND_RULES, type CommandRule, CURL_DETOURS, CURL_HOSTS, FILE_WRITERS, READERS, WGET_HOSTS,
} from './command-rules.ts';
import type { Risk } from './risks.ts';
import { type Command, COMPUTED, isComputed, type Item, parseShell, type Word } from './shell.ts';

/** `reason` completes "it …". */
export type Finding = { readonly verdict: 'ask' | 'deny'; readonly reason: string; readonly risk?: Risk };

/** A file a command names, in full. */
export type Touch = {
  readonly path: string;
  /** Its program may write there: everything but the known readers. */
  readonly writes: boolean;
  /** `false`: the word may be something else, so it counts only when there is such a file. */
  readonly sure: boolean;
  /** Its program can read what is in it, not only its name. */
  readonly contents: boolean;
};

export type Checked = { readonly findings: readonly Finding[]; readonly touches: readonly Touch[] };

export function checkCommand(command: string, cwd: string, home: string): Checked {
  const check = new Check(home);
  check.text(command, { folder: cwd }, 0);
  return { findings: check.findings, touches: check.touches };
}

/** Where the next command runs; `undefined` once nobody can know. */
type State = { folder: string | undefined };

/** Run what stands behind them as it is: decided as that command. The options that take a word, and how many words come before the command. */
const MODIFIERS: Readonly<Record<string, { readonly valued: readonly string[]; readonly skip?: number }>> = {
  time: { valued: ['-f', '-o'] }, timeout: { valued: ['-k', '-s', '--signal', '--kill-after'], skip: 1 }, nice: { valued: ['-n', '--adjustment'] },
  ionice: { valued: ['-c', '-n', '-p'] }, stdbuf: { valued: ['-i', '-o', '-e'] }, setsid: { valued: [] }, command: { valued: [] },
  builtin: { valued: [] }, exec: { valued: ['-a'] }, caffeinate: { valued: ['-t', '-w'] },
  npx: { valued: ['-p', '--package'] }, bunx: { valued: [] }, uvx: { valued: ['--from', '--with'] },
};
/** The same for programs with several commands of their own. */
const RUNNERS: readonly (readonly string[])[] = [['npm', 'exec'], ['npm', 'x'], ['pnpm', 'exec'], ['pnpm', 'dlx'], ['yarn', 'dlx'], ['yarn', 'exec'], ['bun', 'x']];
/** Run what stands behind them in another way: these ask, except in front of a program that only reads. */
const WRAPPERS: Readonly<Record<string, { readonly valued: readonly string[]; readonly skip?: number }>> = {
  env: { valued: ['-u', '--unset', '-C', '--chdir'] }, nohup: { valued: [] },
  xargs: { valued: ['-I', '-n', '-P', '-L', '-s', '-d', '-a', '-E', '-J', '-R', '-S', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--replace'] },
  sudo: { valued: ['-u', '-g', '-h', '-p', '-C', '-T', '-U', '-D', '-R', '--user', '--group'] }, doas: { valued: ['-u', '-C'] }, pkexec: { valued: ['--user'] },
  flock: { valued: ['-w', '-E', '--timeout'], skip: 1 }, watch: { valued: ['-n', '--interval'] },
  parallel: { valued: ['-j', '-N', '-n', '-I', '--jobs'] }, 'rust-parallel': { valued: ['-j'] }, rush: { valued: ['-j', '-i'] },
};
/** These hand their words to a shell once more, so nothing about them is certain. */
const REPARSE = new Set(['watch', 'parallel', 'rust-parallel', 'rush', 'flock']);
/** Say something about a file or folder, and nothing of what is in it. */
const NAMERS = new Set(['ls', 'cd', 'pushd', 'stat', 'mkdir', 'touch', 'test', '[', '[[', 'chmod', 'chown', 'basename', 'dirname', 'realpath', 'echo', 'which']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish']);

/** Options in front of a program's own command that take a word. */
const VALUED: Readonly<Record<string, readonly string[]>> = {
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path'],
  gh: ['-R', '--repo', '--hostname'], glab: ['-R', '--repo'],
  npm: ['--prefix', '-C', '-w', '--workspace', '--registry'], pnpm: ['-C', '--dir', '-F', '--filter', '--registry'], yarn: ['--cwd'],
  docker: ['-H', '--host', '-c', '--context', '--config', '-l'], kubectl: ['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '-s', '--server'],
  helm: ['-n', '--namespace', '--kube-context', '--kubeconfig'], aws: ['--profile', '--region', '--output', '--endpoint-url'], cargo: ['--config', '-Z', '-C', '--color'],
};

const MAX_NESTING = 10;

class Check {
  readonly findings: Finding[] = [];
  readonly touches: Touch[] = [];
  readonly #home: string;

  constructor(home: string) {
    this.#home = home;
  }

  #ask(reason: string, risk?: Risk): void {
    this.findings.push({ verdict: 'ask', reason, ...(risk === undefined ? {} : { risk }) });
  }

  /** A whole text for a shell. */
  text(text: string, state: State, depth: number): void {
    if (depth > MAX_NESTING) return this.#ask('is nested too deeply to check', 'unknown');
    const { items, unclear } = parseShell(text, this.#home);
    if (unclear !== undefined) this.#doubt(`cannot be read for sure, because ${unclear}`, text);
    this.#items(items, state, depth);
  }

  /** Asks about something nobody can read for sure; the words in it decide who may answer. */
  #doubt(reason: string, text: string): void {
    const risks = risksIn(text);
    if (risks.length === 0) this.#ask(reason);
    for (const risk of risks) this.#ask(reason, risk);
  }

  #items(items: readonly Item[], state: State, depth: number): void {
    for (const item of items) {
      if (item.kind === 'subshell') this.#items(item.items, { ...state }, depth);
      else this.#command(item, state, depth);
    }
  }

  #command(command: Command, state: State, depth: number): void {
    for (const items of command.inside) this.#items(items, { ...state }, depth);
    for (const { operator, target } of command.redirects) this.#touch(target.text, state, { writes: !/^<&?$/.test(operator), sure: true, contents: true });
    for (const { text } of command.assignments) {
      if (/^GIT_(?:SSH|SSH_COMMAND|EXTERNAL_DIFF|PAGER|EDITOR|ASKPASS|CONFIG\w*)=|^(?:LD_PRELOAD|DYLD_\w+|BASH_ENV|ENV|PROMPT_COMMAND)=/.test(text)) {
        this.#ask(`sets ${text.slice(0, text.indexOf('='))}, which can run another program`);
      }
    }
    this.#words(command.words, command, state, depth);
  }

  /** One program with its words, also one behind a wrapper. */
  #words(words: readonly Word[], command: Command, state: State, depth: number): void {
    const [program] = words;
    if (program === undefined) return;
    if (depth > MAX_NESTING) return this.#ask('is nested too deeply to check', 'unknown');
    if (isComputed(program)) return this.#ask('runs a program that is known only when it runs', 'unknown');
    const name = nameOf(program);

    if (SHELLS.has(name)) this.#shell(name, words, command, state, depth);
    if (name === 'eval') {
      const text = words.slice(1).map((word) => word.text).join(' ');
      if (text.includes(COMPUTED)) this.#ask('runs a text that is known only when it runs', 'unknown');
      else this.#doubt('runs a text as a command', text);
      this.text(text.replaceAll(COMPUTED, '$x'), state, depth + 1);
    }
    if ((name === 'source' || name === '.') && isComputed(words[1])) this.#ask('runs a script that is known only when it runs', 'unknown');

    const modifier = own(MODIFIERS, name) ?? (RUNNERS.some(([first, second]) => first === name && words[1]?.text === second) ? { valued: ['-p', '--package'] } : undefined);
    if (modifier !== undefined) {
      // `command -v x` only says where a program is.
      if (name === 'command' && /^-[vV]+$/.test(words[1]?.text ?? '')) return;
      const inner = behind(words, modifier, RUNNERS.some(([first]) => first === name) ? 2 : 1);
      if (inner === undefined) return this.#ask(`runs something through ${name} that nobody can know beforehand`, 'unknown');
      if (inner.length > 0) return this.#words(inner, command, state, depth + 1);
    }
    const wrapper = own(WRAPPERS, name);
    if (wrapper !== undefined) this.#wrapped(name, words, wrapper, command, state, depth);
    if (name === 'find' || name === 'fd') this.#searchRuns(name, words, command, state, depth);

    this.#rules(words, name);
    if (name === 'cd' || name === 'pushd' || name === 'popd') this.#cd(name, words, state);
    if (name === 'rm') this.#rm(words, state);
    if (name === 'curl') this.#curl(words, command);
    if (name === 'wget') this.#wget(words);
    if (name === 'ssh') this.#ask('runs something on another machine (ssh)', 'unknown');
    if (name === 'rsync' && words.slice(1).some(({ text }) => text.includes(':'))) this.#ask('copies files to or from another machine (rsync)');
    if (name === 'git') this.#gitConfig(words);
    this.#files(name, words, state);
  }

  #shell(name: string, words: readonly Word[], command: Command, state: State, depth: number): void {
    const args = words.slice(1);
    const flags = args.findIndex(({ text }) => /^-[A-Za-z]*c[A-Za-z]*$/.test(text));
    if (flags >= 0) {
      const text = args.slice(flags + 1).find((word) => !word.text.startsWith('-'));
      if (text === undefined || isComputed(text)) {
        this.#ask(`gives ${name} a text that is known only when it runs`, 'unknown');
        if (text !== undefined) this.text(text.text.replaceAll(COMPUTED, '$x'), { ...state }, depth + 1);
        return;
      }
      this.#doubt(`runs a text as a command (${name} -c)`, text.text);
      return this.text(text.text, { ...state }, depth + 1);
    }
    if (args[0]?.text === '-n' && args.length > 1) return;
    const script = args.find(({ text }) => !/^[-+]/.test(text));
    if (script === undefined || args.some(({ text }) => text === '-s' || text === '-')) {
      if (args.some(({ text }) => text === '--version' || text === '--help')) return;
      this.#ask(command.input === undefined ? `runs what ${name} reads from elsewhere` : `gives ${name} a text to run`, command.input === undefined ? 'unknown' : undefined);
      if (command.input !== undefined) this.text(command.input.replaceAll(COMPUTED, '$x'), { ...state }, depth + 1);
      return;
    }
    if (isComputed(script)) this.#ask(`runs a script with ${name} that is known only when it runs`, 'unknown');
    else if (args[0]!.text.startsWith('-')) this.#ask(`runs ${name} with options`);
  }

  #wrapped(name: string, words: readonly Word[], wrapper: { valued: readonly string[]; skip?: number }, command: Command, state: State, depth: number): void {
    if (name === 'env' && words.some(({ text }) => /^(?:-S|--split-string)/.test(text))) return this.#ask('gives env a text to run', 'unknown');
    let inner = behind(words, wrapper);
    if (inner === undefined) return this.#ask(`runs something through ${name} that nobody can know beforehand`, 'unknown');
    if (name === 'env' || name === 'sudo') {
      const start = inner.findIndex(({ text }) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text));
      inner = start < 0 ? [] : inner.slice(start);
    }
    if (inner.length === 0) return;
    if (REPARSE.has(name)) {
      const text = inner.map((word) => word.text).join(' ');
      this.#ask(`runs another command through ${name}`);
      return this.text(text.replaceAll(COMPUTED, '$x'), { ...state }, depth + 1);
    }
    if (!isReader(inner)) this.#ask(`runs another command through ${name}`);
    this.#words(inner, command, state, depth + 1);
  }

  /** `find … -exec` and `fd … -x`. */
  #searchRuns(name: string, words: readonly Word[], command: Command, state: State, depth: number): void {
    const starts = name === 'find' ? /^-(?:exec|execdir|ok|okdir)$/ : /^(?:-[A-Za-z]*[xX]|--exec|--exec-batch)$/;
    for (let index = 1; index < words.length; index++) {
      if (!starts.test(words[index]!.text)) continue;
      const rest = words.slice(index + 1);
      const end = rest.findIndex(({ text }) => text === ';' || text === '+');
      const inner = end < 0 ? rest : rest.slice(0, end);
      if (inner.length === 0) continue;
      if (!isReader(inner)) this.#ask(`runs another command through ${name}`);
      this.#words(inner, command, { folder: undefined }, depth + 1);
      index += inner.length;
    }
  }

  #rules(words: readonly Word[], name: string): void {
    for (const rule of COMMAND_RULES) {
      const [program, ...path] = rule.run.split(' ') as [string, ...string[]];
      if (!glob(program).test(name)) continue;
      const after = follow(words, 1, path, own(VALUED, name) ?? []);
      if (after === undefined) continue;
      if (after === 'doubt') {
        this.#ask(`runs ${name} with a part that is known only when it runs`, 'unknown');
        return;
      }
      if (rule.except?.some((except) => except.split(' ').every((word, index) => glob(word).test(words[after + index]?.text ?? '')))) continue;
      const found = rule.with === undefined ? 'yes' : withOption(rule.with, words.slice(1));
      if (found === undefined) continue;
      this.findings.push({ verdict: rule.deny === true ? 'deny' : 'ask', reason: `${rule.why} (${said(rule)})`, ...(rule.risk === undefined ? {} : { risk: rule.risk }) });
    }
  }

  /** `git -c` and `git config` can name a program that git then runs. */
  #gitConfig(words: readonly Word[]): void {
    const risky = /^(?:alias\.|core\.(?:sshcommand|pager|editor|hookspath|fsmonitor)|diff\.external|.*\.(?:command|cmd|textconv|helper|driver)\b)/i;
    const set = words.flatMap(({ text }, index) => (text === '-c' ? [words[index + 1]?.text ?? ''] : []));
    if (words[1]?.text === 'config') set.push(...words.slice(2).map(({ text }) => text).filter((text) => !text.startsWith('-')).slice(0, 1).filter(() => words.length > 3));
    if (set.some((text) => risky.test(text) || text.startsWith(COMPUTED))) this.#ask('tells git to run another program', 'unknown');
  }

  #cd(name: string, words: readonly Word[], state: State): void {
    const target = words.slice(1).find(({ text }) => !/^-[A-Za-z@]/.test(text));
    if (name === 'popd' || target?.text === '-') state.folder = undefined;
    else if (target === undefined) state.folder = name === 'cd' ? this.#home : undefined;
    else if (isComputed(target)) {
      this.#ask('changes to a folder that is known only when it runs');
      state.folder = undefined;
    } else if (posix.isAbsolute(target.text)) state.folder = posix.normalize(target.text);
    else state.folder = state.folder === undefined ? undefined : posix.join(state.folder, target.text);
  }

  #rm(words: readonly Word[], state: State): void {
    const args = words.slice(1);
    if (args.some(({ text }) => text.startsWith('--no-p'))) return void this.findings.push({ verdict: 'deny', reason: 'deletes the whole system (rm --no-preserve-root)' });
    if (args.some(isComputed)) this.#ask('deletes files whose names are known only when it runs (rm)');
    for (const { text } of args) {
      const path = this.#full(text.replace(/\/\*+$/, '/'), state)?.replace(/(.)\/+$/, '$1');
      if (path === '/' || path === this.#home) this.findings.push({ verdict: 'deny', reason: `deletes ${path === '/' ? 'the whole system' : 'the home folder'} (rm)` });
    }
  }

  #curl(words: readonly Word[], command: Command): void {
    const why = 'reaches the network (curl)';
    const args = words.slice(1).map(({ text }) => text);
    if (withOption(CURL_DETOURS, words.slice(1)) !== undefined || command.assignments.some(({ text }) => /^\w*_proxy=/i.test(text))) return this.#ask(why);
    const addresses = args.filter((text) => text.includes('://'));
    const [address] = addresses;
    if (addresses.length !== 1 || address!.split('://').length !== 2 || args.slice(args.indexOf(address!)).some((text) => text.includes('@'))) return this.#ask(why);
    // A second address without its `http://`.
    if (args.some((text, index) => text !== address && !text.startsWith('-') && !(args[index - 1] ?? '').startsWith('-'))) return this.#ask(why);
    const host = /^[a-z]+:\/\/(\[[^\]]+\]|[^/:?#]+)(?::\d+)?(?:\/|$)/i.exec(address!)?.[1]?.toLowerCase();
    if (host === undefined || !(CURL_HOSTS as readonly string[]).includes(host)) this.#ask(why);
  }

  #wget(words: readonly Word[]): void {
    const operands = words.slice(1).filter(({ text }) => !text.startsWith('-'));
    const local = (text: string) => WGET_HOSTS.includes(/^[a-z]+:\/\/([^/:?#@]+):\d+(?:\/|$)/i.exec(text)?.[1] as never);
    if (operands.length !== 1 || !local(operands[0]!.text)) this.#ask('reaches the network (wget)');
  }

  /** The files the words name. */
  #files(name: string, words: readonly Word[], state: State): void {
    const writes = !isReader(words);
    const files = FILE_WRITERS.has(name);
    const contents = !NAMERS.has(name);
    for (const { text } of words.slice(1)) {
      if (text === '' || text.includes('://') || /[\n(){};|<>]/.test(text)) continue;
      const value = /^--?[\w-]+=(.+)$/.exec(text)?.[1] ?? /^-[A-Za-z]((?:\/|~|\.\.\/).*)$/.exec(text)?.[1] ?? (text.startsWith('-') ? undefined : text);
      if (value === undefined) continue;
      const path = /^(?:\/|~|\.\.?(?:\/|$))|\//.test(value);
      if (path || files || /^\./.test(value)) this.#touch(value, state, { writes, sure: true, contents });
      else if (!/\s/.test(value)) this.#touch(value, state, { writes, sure: false, contents });
    }
    if (words[0]!.text.includes('/')) this.#touch(words[0]!.text, state, { writes: false, sure: true, contents: true });
  }

  #touch(text: string, state: State, how: Omit<Touch, 'path'>): void {
    // Up to the part that only the shell knows.
    const known = text.split(COMPUTED, 1)[0]!;
    if (known === '') return;
    const path = this.#full(known, state);
    if (path !== undefined) this.touches.push({ path, ...how });
  }

  #full(text: string, { folder }: State): string | undefined {
    // Another person's home folder: outside, whatever its name is.
    if (/^~[\w.-]/.test(text)) return `/${text}`;
    if (posix.isAbsolute(text)) return posix.normalize(text);
    return folder === undefined ? undefined : posix.join(folder, text);
  }
}

/** A program by its name alone, as macOS finds it too: `/usr/bin/Git` is `git`. */
const nameOf = ({ text }: Word) => text.slice(text.lastIndexOf('/') + 1).toLowerCase();

const own = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

/** The command behind a wrapper's options; `undefined` when a computed word stands before it. */
function behind(words: readonly Word[], { valued, skip = 0 }: { readonly valued: readonly string[]; readonly skip?: number }, from = 1): readonly Word[] | undefined {
  let index = from;
  for (; index < words.length; index++) {
    const word = words[index]!;
    if (word.text === '--') {
      index++;
      break;
    }
    if (!word.text.startsWith('-')) break;
    if (valued.includes(word.text)) index++;
  }
  for (let left = skip; left > 0; left--) index++;
  return isComputed(words[index]) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!.text) ? undefined : words.slice(index);
}

/**
 * Where the words after `path` begin when `words` from `at` on say `path`, with options between them; `doubt` when a
 * computed word stands where the path would go on.
 */
function follow(words: readonly Word[], at: number, path: readonly string[], valued: readonly string[]): number | 'doubt' | undefined {
  const [expected, ...rest] = path;
  if (expected === undefined) return at;
  const word = words[at];
  if (word === undefined) return undefined;
  if (word.text.startsWith('-') && !expected.startsWith('-')) {
    if (valued.includes(word.text)) return follow(words, at + 2, path, valued);
    // An option nobody listed may take the next word, or not: both are tried.
    return follow(words, at + 1, path, valued) ?? (words[at + 1]?.text.startsWith('-') === false && !isComputed(words[at + 1]) ? follow(words, at + 2, path, valued) : undefined);
  }
  if (isComputed(word)) return 'doubt';
  return glob(expected).test(word.text.toLowerCase()) ? follow(words, at + 1, rest, valued) : undefined;
}

/** Whether one of the options is among `words`: whole, with a value, shortened, or in a group of letters. */
function withOption(options: readonly string[], words: readonly Word[]): 'yes' | 'doubt' | undefined {
  let doubt = false;
  for (const word of words) {
    const { text } = word;
    // Unquoted, a variable can become any number of words.
    if (text.startsWith(COMPUTED) && !word.quoted) doubt = true;
    for (const option of options) {
      if (option.includes('*') ? glob(option).test(text) : text === option || text.startsWith(`${option}=`)) return 'yes';
      if (option.startsWith('--') && option.length > 2 && text.length >= 4 && option.startsWith(text)) return 'yes';
      if (/^-[A-Za-z]$/.test(option) && /^-[A-Za-z]/.test(text) && (text.startsWith(option) || (/^-[A-Za-z]+$/.test(text) && text.includes(option[1]!)))) return 'yes';
    }
  }
  return doubt ? 'doubt' : undefined;
}

const globs = new Map<string, RegExp>();
/** `*` stands for any text. */
export function glob(pattern: string): RegExp {
  const known = globs.get(pattern);
  if (known !== undefined) return known;
  const made = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
  globs.set(pattern, made);
  return made;
}

const said = ({ run, with: options }: CommandRule) => (options?.length === 1 && options[0]!.startsWith('-') ? `${run} ${options[0]}` : run.replaceAll('*', ''));

/** Whether a program only reads, as far as its words say. */
export function isReader(words: readonly Word[]): boolean {
  const name = words[0]?.text ?? '';
  if (!READERS.has(name)) return false;
  const args = words.slice(1);
  const texts = args.map(({ text }) => text);
  // A computed word may be one of the options below.
  const opaque = args.some(({ text, quoted }) => text.startsWith(COMPUTED) && !quoted);
  switch (name) {
    case 'find': return !opaque && !texts.some((text) => /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(text));
    case 'fd': return !opaque && !texts.some((text) => /^-[A-Za-z]*[xX]|^--exec/.test(text));
    case 'sort': return !opaque && !texts.some((text) => /^-[A-Za-z]*o|^--o/.test(text));
    case 'sed': return !opaque && sedReads(texts);
    case 'awk': return !opaque && !texts.some((text) => /^-[fiEl]|^--(?:file|include|exec|load|source)/.test(text) || /[|>]|system|getline|close|printf?\s*>|@/.test(text));
    default: return true;
  }
}

function sedReads(texts: readonly string[]): boolean {
  if (texts.some((text) => /^-[A-Za-z]*[if]|^--(?:in-place|file|i|f)/.test(text))) return false;
  const simple = /^(?:(?:\d+|\$|\/[^/]*\/)(?:,(?:\d+|\$|\/[^/]*\/))?)?!?(?:[pdq=]|s([^\w\s\\])(?:(?!\1).)*\1(?:(?!\1).)*\1[gpI\d]*)$/;
  const scripts = texts.flatMap((text, index) => (/^-[A-Za-z]*e$|^--expression$/.test(texts[index - 1] ?? '') ? [text] : []));
  const script = scripts.length > 0 ? scripts : texts.filter((text) => !text.startsWith('-')).slice(0, 1);
  return script.every((text) => text.split(/[;\n]/).every((part) => part.trim() === '' || simple.test(part.trim())));
}

/** High-risk actions a text may hold, by its words alone. For what cannot be read for sure. */
export function risksIn(text: string): readonly Risk[] {
  const found: Risk[] = [];
  const add = (risk: Risk, pattern: RegExp) => { if (pattern.test(text)) found.push(risk); };
  add('push', /\bgit\b[\s\S]*\bpush\b/i);
  add('merge', /\b(?:gh|glab)\b[\s\S]*\bmerge\b/i);
  add('release', /\b(?:gh|glab|git)\b[\s\S]*\breleases?\b/i);
  add('publish', /\bpublish\b|\b(?:docker|podman|helm|gem)\b[\s\S]*\bpush\b/i);
  add('deploy', /\bdeploy|\b(?:terraform|tofu|kubectl|helm|pulumi|ansible-playbook|wrangler|vercel|netlify)\b/i);
  add('root', /\b(?:sudo|doas|pkexec)\b/);
  return found;
}
