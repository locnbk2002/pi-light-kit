// Holds a shell command against the rules. Pure: what depends on the disk comes back as `touches`.
//
// Every command it runs counts, wherever it stands: after `;`, `&&` and `|`, in substitutions, loops and functions,
// behind `env`, `xargs`, `find -exec` or `timeout`, and in the text given to another shell. What cannot be known
// beforehand (a program named by a variable, a text that cannot be read) is for the owner.
//
// Relative names depend on the folder, and whether a `cd` before them ran is often not certain. So a command is judged
// from every folder it may be in, and the strictest answer counts. No limit here ends the search for what never runs:
// where the reading stops, the rest is still searched for it word by word.

import { posix } from 'node:path';
import {
  COMMAND_RULES, type CommandRule, CURL_DETOURS, CURL_HOSTS, FILE_WRITERS, READERS, WGET_HOSTS,
} from './command-rules.ts';
import type { Risk } from './risks.ts';
import { type Command, COMPUTED, isComputed, parseShell, type Part, type Step, type Word } from './shell.ts';

/** `reason` completes "it …". */
export type Finding = { readonly verdict: 'ask' | 'deny'; readonly reason: string; readonly risk?: Risk };

/** A file a command names, in full. */
export type Touch = {
  readonly path: string;
  /** The same as it is written, with its `..`: after a link, one leads out of the folder the link leads to. */
  readonly named: string;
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
  check.text(command, new Set([posix.normalize(cwd)]), 0);
  return { findings: check.findings, touches: check.touches };
}

/** The folders a command may run in; empty where nobody can know. */
type Places = ReadonlySet<string>;
/** The folders after a command: when it worked, and when it did not. */
type After = { readonly ok: Places; readonly failed: Places };
/** What a program gets besides its words. */
type Input = Pick<Command, 'assignments' | 'input'>;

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
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'],
  gh: ['-R', '--repo', '--hostname'], glab: ['-R', '--repo'],
  npm: ['--prefix', '-C', '-w', '--workspace', '--registry'], pnpm: ['-C', '--dir', '-F', '--filter', '--registry'], yarn: ['--cwd'],
  docker: ['-H', '--host', '-c', '--context', '--config', '-l'], kubectl: ['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '-s', '--server'],
  helm: ['-n', '--namespace', '--kube-context', '--kubeconfig'], aws: ['--profile', '--region', '--output', '--endpoint-url'], cargo: ['--config', '-Z', '-C', '--color'],
};

/** Options that make a program work in another folder. */
const FOLDER_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  git: ['-C'], make: ['-C', '--directory'], gmake: ['-C', '--directory'], ninja: ['-C'], meson: ['-C'], just: ['-d', '--working-directory'],
  env: ['-C', '--chdir'], sudo: ['-D', '--chdir'], parallel: ['--workdir', '--wd'],
  npm: ['--prefix', '-C'], pnpm: ['-C', '--dir', '--prefix'], yarn: ['--cwd'], bun: ['--cwd'], cargo: ['-C'], go: ['-C'], uv: ['--directory'], poetry: ['-C', '--directory'],
  tar: ['-C', '--directory', '--cd'], bsdtar: ['-C', '--directory', '--cd'], docker: ['--project-directory'], terraform: ['-chdir'], tofu: ['-chdir'],
};

/** Variables that name a program, a library or a script that something else then runs. */
const RUNS_ANOTHER = /^(?:GIT_(?:SSH|SSH_COMMAND|EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|ASKPASS|PROXY_COMMAND|EXEC_PATH|TEMPLATE_DIR|CONFIG\w*)|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_\w+|BASH_ENV|PROMPT_COMMAND|SHELLOPTS|PS4|EDITOR|VISUAL|PAGER|MANPAGER|GH_PAGER|SSH_ASKPASS|SUDO_ASKPASS|BROWSER|PYTHONSTARTUP|PERL5OPT|RUBYOPT|JAVA_TOOL_OPTIONS|npm_config_script_shell)$/i;
/** Values of those that run nothing of their own. */
const RUNS_NOTHING = /^(?:|true|false|:|cat|none)$/;

const MAX_NESTING = 10;
/** More folders than this are for the owner. */
const MAX_FOLDERS = 8;
/** How many commands are looked at before loops and functions are no longer followed round after round. */
const MAX_COMMANDS = 2_000;

class Check {
  readonly findings: Finding[] = [];
  readonly touches: Touch[] = [];
  readonly #home: string;
  /** The functions the text makes, by name, and those being looked at now. */
  readonly #functions = new Map<string, readonly Step[]>();
  readonly #calling = new Set<string>();
  /** The folders before and after every change so far, which `cd -` and `popd` may lead back to. */
  readonly #visited = new Set<string>();
  #commands = 0;
  /** The text sets HOME, so `cd` alone goes elsewhere. */
  #homeMoved = false;
  /** An environment of Python's own is switched on, so `pip` installs into it. */
  #ownPython = false;

  constructor(home: string) {
    this.#home = posix.normalize(home);
  }

  #ask(reason: string, risk?: Risk): void {
    this.findings.push({ verdict: 'ask', reason, ...(risk === undefined ? {} : { risk }) });
  }

  /** A whole text for a shell. */
  text(text: string, from: Places, depth: number): After {
    if (depth > MAX_NESTING) {
      this.#tooDeep(text, from);
      return same(from);
    }
    const { steps, unclear } = parseShell(text, this.#home);
    const after = this.#steps(steps, from, depth);
    if (unclear !== undefined) {
      const reason = `cannot be read for sure, because ${unclear}`;
      this.#ask(reason, 'unknown');
      for (const risk of risksIn(text)) this.#ask(reason, risk);
      this.#search(text, from);
    }
    return after;
  }

  #tooDeep(text: string, from: Places): void {
    this.#ask('is nested too deeply to check', 'unknown');
    this.#search(text, from);
  }

  /** Looks through a text that could not be read for what never runs: every word may be a program or a file. */
  #search(text: string, from: Places): void {
    const search = new Check(this.#home);
    for (const piece of new Set(text.replace(/["'\\]/g, ' ').split(/[;&|\n(){}`]+/))) {
      const words = piece.split(/\s+/).filter((word) => word !== '')
        .map((word) => ({ text: word.replace(/^(?:~|\$HOME)(?=\/|$)/, this.#home).replaceAll('$', COMPUTED), quoted: false }));
      search.#files('cat', [{ text: 'cat', quoted: false }, ...words], from);
      words.forEach((word, index) => {
        const name = nameOf(word);
        if (NEVER.has(name)) search.#rules(words.slice(index), name);
        if (name === 'rm') search.#rm(words.slice(index), from);
      });
    }
    // The text asks the owner already: only a refusal and the files, which may hold one, are news.
    this.findings.push(...search.findings.filter(({ verdict }) => verdict === 'deny'));
    this.touches.push(...search.touches);
  }

  /** A text that is run as a command: it is read as well, and its words already say who may answer. */
  #given(reason: string, text: string): void {
    const risks = risksIn(text);
    if (risks.length === 0) this.#ask(reason);
    for (const risk of risks) this.#ask(reason, risk);
  }

  #steps(steps: readonly Step[], from: Places, depth: number): After {
    let now = same(from);
    for (const { after, parts, negated } of steps) {
      const start = this.#few(after === 'success' ? now.ok : after === 'failure' ? now.failed : union(now.ok, now.failed));
      let end = same(start);
      for (const part of parts) end = this.#part(part, start, depth);
      // Each part of a pipe has a shell of its own; whether the last one has depends on the shell.
      if (parts.length > 1) end = same(union(start, end.ok, end.failed));
      if (negated) end = { ok: end.failed, failed: end.ok };
      now = after === 'success' ? { ok: end.ok, failed: union(now.failed, end.failed) }
        : after === 'failure' ? { ok: union(now.ok, end.ok), failed: end.failed } : end;
    }
    return now;
  }

  #part(part: Part, from: Places, depth: number): After {
    switch (part.kind) {
      case 'command': return this.#command(part, from, depth);
      case 'group': return this.#steps(part.steps, from, depth);
      case 'subshell':
        this.#steps(part.steps, from, depth);
        return same(from);
      case 'function':
        this.#functions.set(part.name, part.steps);
        // Looked at even when nobody calls it.
        this.#steps(part.steps, from, depth);
        return same(from);
      case 'branches': return same(this.#maybe(part.lists, from, depth));
      case 'loop':
        for (let all = from; ;) {
          const more = this.#maybe(part.lists, all, depth);
          // Without a new folder another round finds nothing new. Too many of them are the owner's already.
          if (more.size === all.size || more.size > MAX_FOLDERS) return same(more);
          if (this.#commands > MAX_COMMANDS) {
            this.#ask('changes its folder too often to check', 'unknown');
            return same(more);
          }
          all = more;
        }
    }
  }

  /** Lists that run or not: every folder one of them may start or end in. */
  #maybe(lists: readonly (readonly Step[])[], from: Places, depth: number): Places {
    let all = from;
    for (const steps of lists) {
      const { ok, failed } = this.#steps(steps, all, depth);
      all = this.#few(union(all, ok, failed));
    }
    return all;
  }

  /** `places`, or some of them where they are too many: the owner decides then. The ones a refusal depends on stay. */
  #few(places: Places): Places {
    if (places.size <= MAX_FOLDERS) return places;
    this.#ask('may run in more folders than can be checked', 'unknown');
    return new Set([...['/', this.#home].filter((folder) => places.has(folder)), ...places].slice(0, MAX_FOLDERS + 3));
  }

  #command(command: Command, from: Places, depth: number): After {
    this.#commands++;
    for (const steps of command.inside) this.#steps(steps, from, depth);
    for (const { operator, target } of command.redirects) this.#touch(target.text, from, { writes: !/^<&?$/.test(operator), sure: true, contents: true });
    this.#variables(command.assignments);
    return this.#words(command.words, command, from, depth);
  }

  /** What `NAME=value` sets: some variables make another program run, or move the folders that names stand for. */
  #variables(words: readonly Word[]): void {
    for (const { text } of words) {
      const [, name, value = ''] = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(text) ?? [];
      if (name === undefined) continue;
      const runs = RUNS_ANOTHER.test(name) ? !RUNS_NOTHING.test(value)
        : name === 'NODE_OPTIONS' && (value.includes(COMPUTED) || /(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader)\b/.test(value));
      if (runs) this.#ask(`sets ${name}, which can run another program`, 'unknown');
      if (name === 'HOME') this.#homeMoved = true;
      if (name === 'CDPATH' && value !== '') this.#ask('sets CDPATH, which changes where `cd` goes', 'unknown');
      if (/^npm_config_(?:global|prefix|location)$/i.test(name)) this.#ask(`sets ${name}, which can install for the whole machine`, 'machine');
    }
  }

  /** One program with its words, also one behind a wrapper. */
  #words(words: readonly Word[], input: Input, from: Places, depth: number): After {
    const [program] = words;
    const stays = same(from);
    if (program === undefined) return stays;
    if (depth > MAX_NESTING) {
      this.#tooDeep(words.map(({ text }) => text).join(' '), from);
      return stays;
    }
    if (isComputed(program)) {
      this.#ask('runs a program that is known only when it runs', 'unknown');
      return stays;
    }
    const name = nameOf(program);
    const called = this.#called(program.text, from, depth + 1);

    if (SHELLS.has(name)) this.#shell(name, words, input, from, depth);
    if (name === 'eval') {
      const text = words.slice(1).map((word) => word.text).join(' ');
      if (text.includes(COMPUTED)) this.#ask('runs a text that is known only when it runs', 'unknown');
      else this.#given('runs a text as a command', text);
      return this.text(text.replaceAll(COMPUTED, '$x'), from, depth + 1);
    }
    if (name === 'trap' && words.length > 2 && !words[1]!.text.startsWith('-')) this.text(words[1]!.text.replaceAll(COMPUTED, '$x'), from, depth + 1);
    if (name === 'source' || name === '.') {
      if (isComputed(words[1])) this.#ask('runs a script that is known only when it runs', 'unknown');
      if (/\/bin\/activate$/.test(words[1]?.text ?? '')) this.#ownPython = true;
    }
    if (/^(?:export|declare|typeset|readonly|local)$/.test(name)) this.#variables(words.slice(1));

    const modifier = own(MODIFIERS, name) ?? (RUNNERS.some(([first, second]) => first === name && words[1]?.text === second) ? { valued: ['-p', '--package'] } : undefined);
    if (modifier !== undefined) {
      // `command -v x` only says where a program is.
      if (name === 'command' && /^-[vV]+$/.test(words[1]?.text ?? '')) return stays;
      const inner = behind(words, modifier, RUNNERS.some(([first]) => first === name) ? 2 : 1);
      if (inner === undefined) {
        this.#ask(`runs something through ${name} that nobody can know beforehand`, 'unknown');
        return stays;
      }
      if (inner.length > 0) {
        const after = this.#words(inner, input, from, depth + 1);
        // The others start a process of their own.
        return /^(?:command|builtin|time)$/.test(name) ? after : stays;
      }
    }
    const works = this.#optionFolders(name, words, from);
    // What its options name is meant from where it starts, the other words may be meant from where it works.
    const both = union(from, works);
    const wrapper = own(WRAPPERS, name);
    if (wrapper !== undefined) this.#wrapped(name, words, wrapper, input, works, depth);
    if (name === 'find' || name === 'fd') this.#searchRuns(name, words, input, from, depth);
    if (name === 'git') this.#gitRuns(words, input, both, depth + 1);

    this.#rules(words, name);
    if (/^pip[\d.]*$/.test(name)) this.#pip(program, words.slice(1));
    if (/^python[\d.]*$/.test(name) && words[1]?.text === '-m' && words[2]?.text === 'pip') this.#pip(program, words.slice(3));
    if (name === 'rm') this.#rm(words, both);
    if (name === 'curl') this.#curl(words, input);
    if (name === 'wget') this.#wget(words);
    if (name === 'ssh') this.#ask('runs something on another machine (ssh)', 'unknown');
    if (name === 'rsync' && words.slice(1).some(({ text }) => text.includes(':'))) this.#ask('copies files to or from another machine (rsync)');
    this.#files(name, words, both);
    if (name === 'cd' || name === 'pushd' || name === 'popd') return this.#cd(name, words, from);
    // Nothing comes after it in this shell.
    if (name === 'exit') return same(NOWHERE);
    return called ?? stays;
  }

  /** A function the text made: it runs here, from this folder. */
  #called(name: string, from: Places, depth: number): After | undefined {
    const steps = this.#functions.get(name);
    if (steps === undefined || this.#calling.has(name)) return undefined;
    if (this.#commands > MAX_COMMANDS) {
      this.#ask('calls its functions too often to check', 'unknown');
      return undefined;
    }
    this.#calling.add(name);
    const after = this.#steps(steps, from, depth);
    this.#calling.delete(name);
    return after;
  }

  /** Where the options of a program make it work. */
  #optionFolders(name: string, words: readonly Word[], from: Places): Places {
    const options = own(FOLDER_OPTIONS, name);
    if (options === undefined) return from;
    // Their options end where the command they run begins; the others take them anywhere.
    const leads = name === 'git' || own(WRAPPERS, name) !== undefined;
    const valued = own(WRAPPERS, name)?.valued ?? own(VALUED, name) ?? [];
    let at = from;
    for (let index = 1; index < words.length; index++) {
      const { text } = words[index]!;
      if (text === '--') break;
      if (!text.startsWith('-')) {
        if (leads) break;
        continue;
      }
      const option = options.find((each) => text === each || text.startsWith(`${each}=`) || (/^-[A-Za-z]$/.test(each) && text.startsWith(each)));
      if (option === undefined) {
        if (valued.includes(text)) index++;
        continue;
      }
      const value = text === option ? (words[++index]?.text ?? '') : text.slice(option.length).replace(/^=/, '');
      if (value.includes(COMPUTED)) {
        this.#ask(`makes ${name} work in a folder that is known only when it runs`, 'unknown');
        at = NOWHERE;
      } else at = moved(at, value);
    }
    return at;
  }

  #shell(name: string, words: readonly Word[], { input }: Input, from: Places, depth: number): void {
    const args = words.slice(1);
    const flags = args.findIndex(({ text }) => /^-[A-Za-z]*c[A-Za-z]*$/.test(text));
    if (flags >= 0) {
      const text = args.slice(flags + 1).find((word) => !word.text.startsWith('-'));
      if (text === undefined || isComputed(text)) this.#ask(`gives ${name} a text that is known only when it runs`, 'unknown');
      else this.#given(`runs a text as a command (${name} -c)`, text.text);
      if (text !== undefined) this.text(text.text.replaceAll(COMPUTED, '$x'), from, depth + 1);
      return;
    }
    // Only looks for mistakes in the script. As in the CLI, only bash is taken at its word.
    if (name === 'bash' && args[0]?.text === '-n' && args.length > 1) return;
    const script = args.find(({ text }) => !/^[-+]/.test(text));
    if (script === undefined || args.some(({ text }) => text === '-s' || text === '-')) {
      if (args.some(({ text }) => text === '--version' || text === '--help')) return;
      this.#ask(input === undefined ? `runs what ${name} reads from elsewhere` : `gives ${name} a text to run`, input === undefined ? 'unknown' : undefined);
      if (input !== undefined) this.text(input.replaceAll(COMPUTED, '$x'), from, depth + 1);
      return;
    }
    if (isComputed(script)) this.#ask(`runs a script with ${name} that is known only when it runs`, 'unknown');
    else if (args[0]!.text.startsWith('-')) this.#ask(`runs ${name} with options`);
  }

  #wrapped(name: string, words: readonly Word[], wrapper: { valued: readonly string[]; skip?: number }, input: Input, from: Places, depth: number): void {
    if (name === 'env' && words.some(({ text }) => /^(?:-S|--split-string)/.test(text))) {
      this.#ask('gives env a text to run', 'unknown');
      return this.#search(words.map(({ text }) => text).join(' '), from);
    }
    let inner = behind(words, wrapper);
    if (inner === undefined) return this.#ask(`runs something through ${name} that nobody can know beforehand`, 'unknown');
    if (name === 'env' || name === 'sudo') {
      const start = inner.findIndex(({ text }) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text));
      this.#variables(start < 0 ? inner : inner.slice(0, start));
      inner = start < 0 ? [] : inner.slice(start);
    }
    if (inner.length === 0) return;
    if (REPARSE.has(name)) {
      this.#ask(`runs another command through ${name}`);
      this.text(inner.map(({ text }) => text).join(' ').replaceAll(COMPUTED, '$x'), from, depth + 1);
      return;
    }
    if (!isReader(inner)) this.#ask(`runs another command through ${name}`);
    this.#words(inner, input, from, depth + 1);
  }

  /** `find … -exec` and `fd … -x`. */
  #searchRuns(name: string, words: readonly Word[], input: Input, from: Places, depth: number): void {
    const starts = name === 'find' ? /^-(?:exec|execdir|ok|okdir)$/ : /^(?:-[A-Za-z]*[xX]|--exec|--exec-batch)$/;
    for (let index = 1; index < words.length; index++) {
      if (!starts.test(words[index]!.text)) continue;
      const rest = words.slice(index + 1);
      const end = rest.findIndex(({ text }) => text === ';' || text === '+');
      const inner = end < 0 ? rest : rest.slice(0, end);
      if (inner.length === 0) continue;
      if (!isReader(inner)) this.#ask(`runs another command through ${name}`);
      this.#words(inner, input, from, depth + 1);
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

  /** What git itself runs: a program that a setting or an option names, and the commands it is given. */
  #gitRuns(words: readonly Word[], input: Input, from: Places, depth: number): void {
    const texts = words.map(({ text }) => text);
    const risky = /^(?:alias\.|core\.(?:sshcommand|pager|editor|hookspath|fsmonitor)|diff\.external|.*\.(?:command|cmd|textconv|helper|driver)\b)/i;
    const names = (setting: string) => setting.startsWith(COMPUTED) || (risky.test(setting) && !RUNS_NOTHING.test(/=([\s\S]*)$/.exec(setting)?.[1] ?? 'unknown'));
    const set = texts.flatMap((text, index) => (text === '-c' ? [texts[index + 1] ?? ''] : []));
    if (texts[1] === 'config' && texts.length > 3) set.push(...texts.slice(2).filter((text) => !text.startsWith('-')).slice(0, 1));
    const options = /^(?:ext::|--(?:exec-path=|upload-pack|receive-pack|config-env))/;
    if (set.some(names) || texts.some((text) => options.test(text))) this.#ask('tells git to run another program', 'unknown');

    const after = (...path: readonly string[]) => {
      const at = follow(words, 1, path, VALUED.git!);
      return typeof at === 'number' ? words.slice(at) : [];
    };
    const rebase = after('rebase').map(({ text }) => text);
    const commands = rebase.flatMap((text, index) => (/^(?:-x|--exec)$/.test(text) ? [rebase[index + 1] ?? ''] : /^(?:--exec=|-x.)/.test(text) ? [text.replace(/^(?:--exec=|-x)/, '')] : []));
    commands.push(after('submodule', 'foreach').map(({ text }) => text).filter((text) => !/^--(?:recursive|quiet)$/.test(text)).join(' '));
    for (const text of commands) this.text(text.replaceAll(COMPUTED, '$x'), from, depth);
    this.#words(after('bisect', 'run'), input, from, depth);
  }

  #cd(name: string, words: readonly Word[], from: Places): After {
    const args = words.slice(1).filter(({ text }) => !/^-[A-Za-z@]/.test(text));
    const target = args[0]?.text === '--' ? args[1] : args[0];
    const back = name === 'popd' || target?.text === '-' || (name === 'pushd' && (target === undefined || /^[-+]\d+$/.test(target.text)));
    let to = NOWHERE;
    if (back) {
      if (this.#visited.size === 0) this.#ask('changes back to a folder that nobody can know', 'unknown');
      to = new Set(this.#visited);
    } else if (target === undefined ? this.#homeMoved : isComputed(target)) this.#ask('changes to a folder that is known only when it runs', 'unknown');
    else to = moved(from, target?.text ?? this.#home);
    // Where they are too many, the owner is asked about the commands that follow.
    for (const folder of union(from, to)) if (this.#visited.size <= MAX_FOLDERS) this.#visited.add(folder);
    return { ok: to, failed: from };
  }

  #rm(words: readonly Word[], from: Places): void {
    const args = words.slice(1);
    if (args.some(({ text }) => text.startsWith('--no-p'))) return void this.findings.push({ verdict: 'deny', reason: 'deletes the whole system (rm --no-preserve-root)' });
    if (args.some(isComputed)) this.#ask('deletes files whose names are known only when it runs (rm)', 'unknown');
    for (const { text } of args) {
      if (text === '' || text.startsWith('-')) continue;
      for (const full of inFull(text, from)) {
        // `/*` is all of `/`.
        const path = posix.normalize(full.replace(/\/\*+$/, '/')).replace(/(.)\/+$/, '$1');
        if (path === '/' || path === this.#home) this.findings.push({ verdict: 'deny', reason: `deletes ${path === '/' ? 'the whole system' : 'the home folder'} (rm)` });
      }
    }
  }

  /** `pip` alone installs for the whole machine or its user; into a folder or an environment of its own it does not. */
  #pip(program: Word, words: readonly Word[]): void {
    const texts = words.map(({ text }) => text);
    if (!texts.includes('install')) return;
    const whole = texts.some((text) => /^--(?:user|break-system-packages)$/.test(text));
    const apart = this.#ownPython || /(?:^|\/)\.?v?env[^/]*\/bin\//.test(program.text) || texts.some((text) => /^(?:-t|--target|--prefix|--root)(?:=|$)/.test(text));
    this.#ask('installs programs (pip install)', apart && !whole ? undefined : 'machine');
  }

  #curl(words: readonly Word[], { assignments }: Input): void {
    const why = 'reaches the network (curl)';
    const args = words.slice(1).map(({ text }) => text);
    if (withOption(CURL_DETOURS, words.slice(1)) !== undefined || assignments.some(({ text }) => /^\w*_proxy=/i.test(text))) return this.#ask(why);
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
  #files(name: string, words: readonly Word[], from: Places): void {
    const writes = !isReader(words);
    const files = FILE_WRITERS.has(name);
    const contents = !NAMERS.has(name);
    for (const { text } of words.slice(1)) {
      if (text === '' || text.includes('://') || /[\n(){};|<>]/.test(text)) continue;
      const value = /^--?[\w-]+=(.+)$/.exec(text)?.[1] ?? /^-[A-Za-z]((?:\/|~|\.\.\/).*)$/.exec(text)?.[1] ?? (text.startsWith('-') ? undefined : text);
      if (value === undefined) continue;
      const path = /^(?:\/|~|\.\.?(?:\/|$))|\//.test(value);
      if (path || files || /^\./.test(value)) this.#touch(value, from, { writes, sure: true, contents });
      else if (!/\s/.test(value)) this.#touch(value, from, { writes, sure: false, contents });
    }
    if (words[0]!.text.includes('/')) this.#touch(words[0]!.text, from, { writes: false, sure: true, contents: true });
  }

  #touch(text: string, from: Places, how: Omit<Touch, 'path' | 'named'>): void {
    // Up to the part that only the shell knows.
    const known = text.split(COMPUTED, 1)[0]!;
    if (known === '') return;
    for (const named of inFull(known, from)) this.touches.push({ path: posix.normalize(named), named, ...how });
  }
}

/** The programs of the rules that never run. */
const NEVER = new Set(COMMAND_RULES.flatMap(({ run, deny }) => (deny ? [run.split(' ', 1)[0]!] : [])));

const NOWHERE: Places = new Set();
const same = (places: Places): After => ({ ok: places, failed: places });
const union = (...all: readonly Places[]): Places => new Set(all.flatMap((places) => [...places]));
const moved = (from: Places, to: string): Places =>
  new Set(posix.isAbsolute(to) ? [posix.normalize(to)] : [...from].map((folder) => posix.join(folder, to)));

/** `text` in full, from every folder it may be meant in, with its `..` as they are written. */
function inFull(text: string, from: Places): readonly string[] {
  // Another person's home folder: outside, whatever its name is.
  if (/^~[\w.-]/.test(text)) return [`/${text}`];
  if (posix.isAbsolute(text)) return [text];
  return [...from].map((folder) => `${folder === '/' ? '' : folder}/${text}`);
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
