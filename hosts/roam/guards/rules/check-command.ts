// Holds a shell command against the rules. Pure: what depends on the disk comes back as `touches`.
//
// Every command it runs counts, wherever it stands: after `;`, `&&` and `|`, in substitutions, loops and functions,
// behind `env`, `xargs`, `find -exec` or `timeout`, and in the text given to another shell. What cannot be known
// beforehand (a program named by a variable, a text that cannot be read) is for the owner.
//
// Relative names depend on the folder, and whether a `cd` before them ran is often not certain. So a command is judged
// from every folder it may be in, and the strictest answer counts. No limit here ends the search for what never runs:
// where the reading stops, the rest is still searched for it word by word, and from more folders than can be looked at no
// file is used at all.

import { posix } from 'node:path';
import {
  COMMAND_RULES, type CommandRule, CURL_DETOURS, CURL_HOSTS, FILE_WRITERS, GH_ITSELF, GIT_HOSTS, KIT_SCRIPTS, READERS, SCRIPT_RUNNERS, TEXT_PROGRAMS, WGET_HOSTS,
} from './command-rules.ts';
import { inputOf, linesIn, namesIn, readsAnything } from './operands.ts';
import type { Risk } from './risks.ts';
import { type Command, COMPUTED, isComputed, parseShell, type Part, type Step, type Word } from './shell.ts';

/** `reason` completes "it …". */
export type Finding = {
  readonly verdict: 'ask' | 'deny';
  readonly reason: string;
  readonly risk?: Risk;
  /** The places outside the working folder it writes to, links followed: every one, also those the reason does not name. */
  readonly places?: readonly string[];
};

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
  /** This very word names the script that runs. */
  readonly script?: boolean;
  /** `rm` deletes it, or with `inside` everything in it. Nothing else is said of it then. */
  readonly deletes?: 'itself' | 'inside';
};

/** A folder that must really be in the working folder, or what is installed there is not only for this project. */
export type Local = {
  /** With its `..`, as in `Touch`. */
  readonly named: string;
  /** It has to be a virtual environment of Python's, if there is something already. */
  readonly environment: boolean;
};

/**
 * One program the command runs, or a text that may be one. What stands behind another program is here by itself too:
 * `env -C x touch y` is `env …`, and in the folder `x` it is `touch y`.
 */
export type Run = {
  /** Its name alone; empty for what only sets variables or opens files. */
  readonly program: string;
  readonly words: readonly string[];
  /** Which of the words names the script that runs, if one does for sure. */
  readonly script?: number;
  /** `NAME=value` in front of it. */
  readonly variables: readonly string[];
  /** The names of the variables in its words, whose values only the shell knows. */
  readonly uses: readonly string[];
  /** The files its output goes to. */
  readonly targets: readonly string[];
  /** The text it reads, where that stands in the command. */
  readonly input: string;
  /** The folders it may run in, with their `..`, as in `Touch`. */
  readonly folders: readonly string[];
  /** It may also run in folders nobody can know. */
  readonly lost: boolean;
};

export type Checked = {
  readonly findings: readonly Finding[];
  readonly touches: readonly Touch[];
  readonly locals: readonly Local[];
  readonly runs: readonly Run[];
};

/**
 * `real` is where `cwd` leads with links followed. A shell may take either for the folder it starts in, and `cd ..` leads
 * elsewhere then, so both count.
 */
export function checkCommand(command: string, cwd: string, home: string, real = cwd): Checked {
  const check = new Check(home, [...new Set([cwd, real].map((folder) => posix.normalize(folder)))]);
  check.text(command, new Set(check.work), 0);
  return { findings: check.findings, touches: check.touches, locals: check.locals, runs: [...check.runs.values()] };
}

/**
 * The folders a command may run in; empty where nobody can know. A shell keeps its folder as a text, and `cd ..` takes the
 * last name off that text. Such a text stands here as it is. After `cd -P` and the options of programs the real place
 * counts instead, which only the disk knows: it stands here as a path with its `..` as written and `/.` at its end, and
 * with `/./.` when names came after it, so that no `..` can be taken off any more.
 */
type Places = ReadonlySet<string>;
/** Among `Places`: there are more, which nobody looks at. */
const MORE = '\0';
/** The folders after a command: when it worked, and when it did not. */
type After = { readonly ok: Places; readonly failed: Places };
/** What a program gets besides its words. */
type Input = Pick<Command, 'assignments' | 'input'> & {
  /** All it reads, where that stands in the text (operands.ts). */
  readonly fed?: string | undefined;
};
const NO_INPUT: Input = { assignments: [] };

/** Run what stands behind them as it is: decided as that command. The options that take a word, and how many words come before the command. */
const MODIFIERS: Readonly<Record<string, { readonly valued: readonly string[]; readonly skip?: number }>> = {
  time: { valued: ['-f', '-o', '--format', '--output'] }, timeout: { valued: ['-k', '-s', '--signal', '--kill-after'], skip: 1 }, nice: { valued: ['-n', '--adjustment'] },
  ionice: { valued: ['-c', '-n', '-p'] }, stdbuf: { valued: ['-i', '-o', '-e'] }, setsid: { valued: [] }, command: { valued: [] },
  builtin: { valued: [] }, exec: { valued: ['-a'] }, caffeinate: { valued: ['-t', '-w'] },
  npx: { valued: ['-p', '--package'] }, bunx: { valued: [] }, uvx: { valued: ['--from', '--with'] },
};
/** The same for programs with several commands of their own. */
const RUNNERS: readonly (readonly string[])[] = [['npm', 'exec'], ['npm', 'x'], ['pnpm', 'exec'], ['pnpm', 'dlx'], ['yarn', 'dlx'], ['yarn', 'exec'], ['bun', 'x']];
/** Run what stands behind them in another way: these ask, except in front of a program that only reads. */
const WRAPPERS: Readonly<Record<string, { readonly valued: readonly string[]; readonly skip?: number }>> = {
  env: { valued: ['-u', '--unset', '-C', '--chdir'] }, nohup: { valued: [] },
  xargs: { valued: ['-I', '-n', '-P', '-L', '-s', '-d', '-a', '-E', '-J', '-R', '-S', '--max-args', '--max-procs', '--delimiter', '--arg-file',
    '-0I', '-rI', '-0n', '-rn', '-0P', '-0L'] },
  sudo: { valued: ['-u', '-g', '-h', '-p', '-C', '-T', '-U', '-D', '-R', '--user', '--group'] }, doas: { valued: ['-u', '-C'] }, pkexec: { valued: ['--user'] },
  flock: { valued: ['-w', '-E', '--timeout'], skip: 1 }, watch: { valued: ['-n', '--interval'] },
  parallel: { valued: ['-j', '-N', '-n', '-I', '--jobs'] }, 'rust-parallel': { valued: ['-j'] }, rush: { valued: ['-j', '-i'] },
};
/** These hand their words to a shell once more, so nothing about them is certain. */
const REPARSE = new Set(['watch', 'parallel', 'rust-parallel', 'rush', 'flock']);
/** Of these, the ones that put each line of their input into a command, or run it as one. */
const LINE_RUNNERS = new Set(['parallel', 'rust-parallel', 'rush']);
/** Say something about a file or folder, and nothing of what is in it. */
const NAMERS = new Set(['ls', 'cd', 'pushd', 'stat', 'mkdir', 'touch', 'test', '[', '[[', 'chmod', 'chown', 'basename', 'dirname', 'realpath', 'echo', 'which']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish']);

/** Programs that run the script they are given. */
export const INTERPRETERS: ReadonlySet<string> = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'tsx']);
/** Options of theirs that run nothing and take no word. After any other one, the next word may be something else than the script. */
const PLAIN_OPTIONS = new Set(['--no-warnings', '--test', '-u', '-B', '-x']);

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
/** Variables that make a package manager install for the whole machine, or elsewhere than its options say. */
const INSTALLS_ELSEWHERE = /^(?:npm_config_(?:global|prefix|location|local_prefix|userconfig|globalconfig)|pip_(?:user|target|prefix|root|python|config_file|break_system_packages)|pythonuserbase|uv_(?:system_python|python|config_file|break_system_packages))$/i;
/** Values of those that run nothing of their own. */
const RUNS_NOTHING = /^(?:|true|false|:|cat|none)$/;

const MAX_NESTING = 10;
/** From more folders than this no file is used. */
const MAX_FOLDERS = 8;
/** How many commands are looked at before loops and functions are no longer followed round after round. */
const MAX_COMMANDS = 2_000;

class Check {
  readonly findings: Finding[] = [];
  readonly touches: Touch[] = [];
  readonly locals: Local[] = [];
  /** By all they say: a loop runs the same again. */
  readonly runs = new Map<string, Run>();
  /** The working folder, as it is named and as it really is. */
  readonly work: readonly string[];
  readonly #home: string;
  /** The functions the text makes, by name, and those being looked at now. */
  readonly #functions = new Map<string, readonly Step[]>();
  readonly #calling = new Set<string>();
  /** The folders before and after every change so far, which `cd -` and `popd` may lead back to. */
  readonly #visited = new Set<string>();
  #commands = 0;
  /** The findings that say a rule could not be decided, because a word is known only when it runs. */
  readonly #doubts: Finding[] = [];
  /** Every value the text gives a variable, by its name. */
  readonly #given = new Map<string, readonly string[]>();
  /** The text sets HOME, so `cd` alone goes elsewhere. */
  #homeMoved = false;

  constructor(home: string, work: readonly string[]) {
    this.#home = posix.normalize(home);
    this.work = work;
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
    const { steps, unclear } = parseShell(text, this.#home, depth === 0);
    const after = this.#steps(steps, from, depth);
    if (unclear !== undefined) {
      const reason = `cannot be read for sure, because ${unclear}`;
      this.#ask(reason, 'unclear');
      for (const risk of risksIn(text)) this.#ask(reason, risk);
      this.#search(text, from);
    }
    return after;
  }

  #tooDeep(text: string, from: Places): void {
    this.#ask('is nested too deeply to check', 'unclear');
    this.#search(text, from);
  }

  /** Looks through a text that could not be read for what never runs: every word may be a program or a file. */
  #search(text: string, from: Places): void {
    const search = new Check(this.#home, this.work);
    for (const piece of new Set(text.replace(/["'\\]/g, ' ').split(/[;&|\n(){}`]+/))) {
      const words = piece.split(/\s+/).filter((word) => word !== '')
        .map((word) => ({
          text: word.replace(/^(?:~|\$HOME)(?=\/|$)/, this.#home).replaceAll('$', COMPUTED), quoted: false, uses: [...word.matchAll(/\$\{?(\w+)/g)].map(([, name]) => name!),
        }));
      if (words.length > 0) search.#run(words, NO_INPUT, from);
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
    for (const [key, run] of search.runs) this.runs.set(key, run);
  }

  /** Whether what is looked at runs behind another program, which may do more than start it: `npx` fetches one. */
  #behindOther = false;

  /** What is looked at runs behind a program that may add words to it, such as `xargs` or `fd -x`. */
  #mayGetMore = false;

  /** Notes a program with its words. `works`: where its options make it work, if it is not `from`. */
  #run(words: readonly Word[], { assignments, input = '' }: Input, from: Places, { works = from, targets = [] }: { readonly works?: Places; readonly targets?: readonly Word[] } = {}): void {
    const texts = (all: readonly Word[]) => all.map(({ text }) => text);
    const script = this.#behindOther ? undefined : scriptAt(words);
    const run: Run = {
      program: words[0] === undefined ? '' : nameOf(words[0]), words: texts(words), variables: texts(assignments), targets: texts(targets), input,
      uses: [...words, ...assignments, ...targets].flatMap(({ uses = [] }) => uses),
      folders: [...union(from, works)].filter((folder) => folder !== MORE).map(bare),
      lost: [from, works].some((places) => places.size === 0 || places.has(MORE)),
      ...(script === undefined ? {} : { script }),
    };
    this.runs.set(JSON.stringify(run), run);
  }

  /** A text that is run as a command: it is read as well, and its words already say who may answer. */
  #asText(reason: string, text: string): void {
    const risks = risksIn(text);
    if (risks.length === 0) this.#ask(reason);
    for (const risk of risks) this.#ask(reason, risk);
  }

  #steps(steps: readonly Step[], from: Places, depth: number): After {
    let now = same(from);
    for (const { after, parts, negated } of steps) {
      const start = this.#few(after === 'success' ? now.ok : after === 'failure' ? now.failed : union(now.ok, now.failed));
      let end = same(start);
      parts.forEach((part, index) => {
        const before = parts[index - 1];
        end = this.#part(part, start, depth, before?.kind === 'command' ? before : undefined);
      });
      // Each part of a pipe has a shell of its own; whether the last one has depends on the shell.
      if (parts.length > 1) end = same(union(start, end.ok, end.failed));
      if (negated) end = { ok: end.failed, failed: end.ok };
      now = after === 'success' ? { ok: end.ok, failed: union(now.failed, end.failed) }
        : after === 'failure' ? { ok: union(now.ok, end.ok), failed: end.failed } : end;
    }
    return now;
  }

  #part(part: Part, from: Places, depth: number, before?: Command): After {
    switch (part.kind) {
      case 'command': return this.#command(part, from, depth, before);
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
            this.#ask('changes its folder too often to check', 'unclear');
            return same(union(more, new Set([MORE])));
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

  /** `places`, or some of them and `MORE` where they are too many. */
  #few(places: Places): Places {
    if (places.size <= MAX_FOLDERS) return places;
    this.#ask('may run in more folders than can be checked', 'unclear');
    return new Set([MORE, ...['/', this.#home].filter((folder) => places.has(folder)), ...places].slice(0, MAX_FOLDERS + 3));
  }

  #command(command: Command, from: Places, depth: number, before?: Command): After {
    this.#commands++;
    command.inside.forEach((steps, index) => {
      const wasKept = this.#tokenIsKept;
      this.#tokenIsKept = this.#givesTokenToGh(command, index);
      this.#steps(steps, from, depth);
      this.#tokenIsKept = wasKept;
    });
    for (const { operator, target } of command.redirects) this.#touch(target.text, from, { writes: !/^<&?$/.test(operator), sure: true, contents: true });
    this.#variables(command.assignments);
    const targets = command.redirects.filter(({ operator }) => !/^<&?$/.test(operator)).map(({ target }) => target);
    const assignments = command.words.length === 0 ? command.assignments : [];
    if (targets.length + assignments.length > 0) this.#run([], { assignments }, from, { targets });
    return this.#words(command.words, { ...command, fed: inputOf(command, before) }, from, depth);
  }

  /** The sign-in that `gh auth token` prints here goes to `gh` alone, which has it anyway. */
  #tokenIsKept = false;

  /** Whether substitution `index` is the one in `GH_TOKEN=$(gh auth token) gh …`, and nothing else gets or shows what it prints. */
  #givesTokenToGh({ assignments, words }: Command, index: number): boolean {
    // With other variables, another PATH or a function, `gh` may be something else.
    if (words[0]?.text !== 'gh' || this.#functions.has('gh') || this.#given.has('PATH')) return false;
    // An alias or an extension of `gh` is another program, and some commands start one. No alias can take the name of a command.
    const [first = '', second = ''] = words.slice(1).map(({ text }) => text);
    if (!GH_ITSELF.has(first) && !GH_ITSELF.has(`${first} ${second}`)) return false;
    // A browser. A word that only the shell knows may be that option, in quotes too.
    if (words.some((word) => isComputed(word) || /^(?:--w|-[A-Za-z]*w)/.test(word.text))) return false;
    if (!assignments.every(({ text }) => /^(?:GH_TOKEN|GITHUB_TOKEN)=/.test(text))) return false;
    const printed = assignments.find(({ printedBy }) => printedBy?.index === index)?.printedBy;
    // As it is written: any other redirection could show it.
    return printed !== undefined && /^ *gh auth token(?: +(?:-u|--user|-h|--hostname)[ =][\w.-]+)* *(?:2> ?\/dev\/null *)?$/.test(printed.text);
  }

  /** What `NAME=value` sets: some variables make another program run, or move the folders that names stand for. */
  #variables(words: readonly Word[]): void {
    for (const { text } of words) {
      const [, name, value = ''] = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(text) ?? [];
      if (name === undefined) continue;
      this.#given.set(name, [...(this.#given.get(name) ?? []), value]);
      const runs = RUNS_ANOTHER.test(name) ? !RUNS_NOTHING.test(value)
        : name === 'NODE_OPTIONS' && (value.includes(COMPUTED) || /(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader)\b/.test(value));
      if (runs) this.#ask(`sets ${name}, which can run another program`, 'unclear');
      if (name === 'HOME') this.#homeMoved = true;
      if (name === 'CDPATH' && value !== '') this.#ask('sets CDPATH, which changes where `cd` goes', 'unclear');
      if (INSTALLS_ELSEWHERE.test(name)) this.#ask(`sets ${name}, which can install for the whole machine`, 'machine');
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
    this.#run(words, input, from);
    if (isComputed(program)) {
      this.#ask('runs a program that is known only when it runs', 'unclear');
      return stays;
    }
    const name = nameOf(program);
    const called = this.#called(program.text, from, depth + 1);

    if (SHELLS.has(name)) this.#shell(name, words, input, from, depth);
    if (name === 'eval') {
      const text = words.slice(1).map((word) => word.text).join(' ');
      if (text.includes(COMPUTED)) this.#ask('runs a text that is known only when it runs', 'unclear');
      else this.#asText('runs a text as a command', text);
      return this.text(text.replaceAll(COMPUTED, '$x'), from, depth + 1);
    }
    if (name === 'trap' && words.length > 2 && !words[1]!.text.startsWith('-')) this.text(words[1]!.text.replaceAll(COMPUTED, '$x'), from, depth + 1);
    if ((name === 'source' || name === '.') && isComputed(words[1])) this.#ask('runs a script that is known only when it runs', 'unclear');
    if (name === 'set' && words.some(({ text }) => /^[-+][A-Za-z]*P/.test(text) || text === 'physical')) this.#ask('changes how `cd` follows links', 'unclear');
    if (/^(?:export|declare|typeset|readonly|local)$/.test(name)) this.#variables(words.slice(1));

    const modifier = own(MODIFIERS, name) ?? (RUNNERS.some(([first, second]) => first === name && words[1]?.text === second) ? { valued: ['-p', '--package'] } : undefined);
    if (modifier !== undefined) {
      // `command -v x` only says where a program is.
      if (name === 'command' && /^-[vV]+$/.test(words[1]?.text ?? '')) return stays;
      const inner = behind(words, modifier, RUNNERS.some(([first]) => first === name) ? 2 : 1);
      if (inner === undefined) {
        this.#ask(`runs something through ${name} that nobody can know beforehand`, 'unclear');
        return stays;
      }
      if (name === 'time' && words.slice(1, words.length - inner.length).some(({ text }) => /^-(?:[A-Za-z]*o|-o)/.test(text))) {
        this.#ask('writes the measured time to a file', 'unclear');
      }
      if (inner.length > 0) {
        const wasBehind = this.#behindOther;
        // Only by its bare name: `./timeout` is a program of the project, which may run anything.
        this.#behindOther ||= program.text !== 'timeout';
        const after = this.#words(inner, input, from, depth + 1);
        this.#behindOther = wasBehind;
        // The others start a process of their own.
        return /^(?:command|builtin|time)$/.test(name) ? after : stays;
      }
    }
    const works = this.#optionFolders(name, words, from);
    // What its options name is meant from where it starts, the other words may be meant from where it works.
    const both = union(from, works);
    if (works !== from) this.#run(words, input, from, { works });
    const wrapper = own(WRAPPERS, name);
    if (wrapper !== undefined) {
      const before = this.#mayGetMore;
      this.#mayGetMore = true;
      this.#wrapped(name, words, wrapper, input, works, depth);
      this.#mayGetMore = before;
    }
    if (name === 'find' || name === 'fd') {
      const before = this.#mayGetMore;
      this.#mayGetMore = true;
      this.#searchRuns(name, words, input, from, depth);
      this.#mayGetMore = before;
    }
    if (name === 'git') this.#gitRuns(words, input, both, depth + 1);

    this.#rules(words, name);
    this.#kitScripts(SCRIPT_RUNNERS.has(name) ? words : [program]);
    if (/^pip[\d.]*$/.test(name)) this.#pip(program, words.slice(1), from);
    if (/^python[\d.]*$/.test(name)) this.#pythonModule(program, words, from);
    if (name === 'uv') this.#uv(words, input, works);
    if (name === 'rm') this.#rm(words, both);
    if (name === 'curl') this.#curl(words, input);
    if (name === 'wget') this.#wget(words);
    // A package runner or another PATH may find another program of that name.
    if (name === 'ssh' && (this.#mayGetMore || this.#behindOther || this.#given.has('PATH') || !onlyGreets(words))) this.#ask('runs something on another machine (ssh)', 'unknown');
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
      // What the function does in this folder stays unknown, also whether it is something that never runs.
      this.findings.push({ verdict: 'deny', reason: 'calls its functions too often to check' });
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
        this.#ask(`makes ${name} work in a folder that is known only when it runs`, 'unclear');
        at = NOWHERE;
      } else at = this.#moved(at, value, true);
    }
    return at;
  }

  #shell(name: string, words: readonly Word[], { input }: Input, from: Places, depth: number): void {
    const args = words.slice(1);
    const flags = args.findIndex(({ text }) => /^-[A-Za-z]*c[A-Za-z]*$/.test(text));
    if (flags >= 0) {
      const text = args.slice(flags + 1).find((word) => !word.text.startsWith('-'));
      if (text === undefined || isComputed(text)) this.#ask(`gives ${name} a text that is known only when it runs`, 'unclear');
      else this.#asText(`runs a text as a command (${name} -c)`, text.text);
      if (text !== undefined) this.text(text.text.replaceAll(COMPUTED, '$x'), from, depth + 1);
      return;
    }
    // Only looks for mistakes in the script. As in the CLI, only bash is taken at its word.
    if (name === 'bash' && args[0]?.text === '-n' && args.length > 1) return;
    const script = args.find(({ text }) => !/^[-+]/.test(text));
    if (script === undefined || args.some(({ text }) => text === '-s' || text === '-')) {
      if (args.some(({ text }) => text === '--version' || text === '--help')) return;
      this.#ask(input === undefined ? `runs what ${name} reads from elsewhere` : `gives ${name} a text to run`, input === undefined ? 'unclear' : undefined);
      if (input !== undefined) this.text(input.replaceAll(COMPUTED, '$x'), from, depth + 1);
      return;
    }
    if (isComputed(script)) this.#ask(`runs a script with ${name} that is known only when it runs`, 'unclear');
    else if (args[0]!.text.startsWith('-')) this.#ask(`runs ${name} with options`);
  }

  #wrapped(name: string, words: readonly Word[], wrapper: { valued: readonly string[]; skip?: number }, input: Input, from: Places, depth: number): void {
    if (name === 'env' && words.some(({ text }) => /^(?:-S|--split-string)/.test(text))) {
      this.#ask('gives env a text to run', 'unclear');
      return this.#search(words.map(({ text }) => text).join(' '), from);
    }
    let inner = behind(words, wrapper);
    if (inner === undefined) return this.#ask(`runs something through ${name} that nobody can know beforehand`, 'unclear');
    if (name === 'env' || name === 'sudo') {
      const start = inner.findIndex(({ text }) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text));
      this.#variables(start < 0 ? inner : inner.slice(0, start));
      inner = start < 0 ? [] : inner.slice(start);
    }
    if (REPARSE.has(name)) {
      if (inner.length === 0 && !LINE_RUNNERS.has(name)) return;
      this.#ask(`runs another command through ${name}`);
      const fed = LINE_RUNNERS.has(name) ? input.fed ?? '' : '';
      const names = [...new Set([...namesIn(fed).map(({ text }) => text), ...linesIn(fed)])].map((text) => `'${text.replaceAll("'", "'\\''")}'`);
      if (LINE_RUNNERS.has(name) && inner.length > 0) {
        // `parallel` has names after `:::` too, and `{}`, `{1}` or `{.}` stand for one.
        const [fixed = ''] = inner.map(({ text }) => text).join(' ').split(/(?:^|\s):::/);
        const text = `${fixed.replace(/\{[^{}\s]*\}/g, '$x').replaceAll(COMPUTED, '$x')} "$x"`;
        this.#chosenByName((search) => search.text(text, from, depth + 1));
      }
      // Without a command of its own, each line it reads is one.
      if (inner.length > 0) this.text([...inner.map(({ text }) => text), ...names].join(' ').replaceAll(COMPUTED, '$x'), from, depth + 1);
      else if (input.fed !== undefined) this.text(input.fed, from, depth + 1);
      else this.#ask(`runs commands that are known only when it runs (${name})`, 'unclear');
      return;
    }
    if (inner.length === 0) return;
    if (name === 'xargs') {
      const fromFile = words.slice(1, words.length - inner.length).some(({ text }) => /^(?:-a|--arg-file)/.test(text));
      const command = [...inner, ...namesIn(input.fed ?? '')];
      if (input.fed === undefined || fromFile ? !readsAnything(command) : !isReader(command)) this.#ask(`runs another command through ${name}`);
      const [, mark = '{}'] = /(?:^|\s)(?:-I\s*|--replace=|-i)(\S+)/.exec(words.slice(1, words.length - inner.length).map(({ text }) => text).join(' ')) ?? [];
      const fixed = inner.map((word) => ({ ...word, text: word.text.replaceAll(mark, COMPUTED) }));
      this.#chosenByName((search, one) => search.#words([...fixed, one], NO_INPUT, from, depth + 1));
      // The command itself gets an empty input.
      return void this.#words(command, NO_INPUT, from, depth + 1);
    }
    if (!isReader(inner)) this.#ask(`runs another command through ${name}`);
    this.#words(inner, input, from, depth + 1);
  }

  /**
   * A name may choose what the program does, and each may start it anew: `xargs git` can push, also when the names are
   * known and `push` is not the first. So the command is looked at once more, behind all its wrappers, with a name nobody
   * knows at its end and wherever a mark stands for one. Only what such a name may choose counts here.
   */
  #chosenByName(look: (search: Check, name: Word) => void): void {
    const search = new Check(this.#home, this.work);
    look(search, { text: COMPUTED, quoted: true });
    this.#doubts.push(...search.#doubts);
    this.findings.push(...search.#doubts);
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
      // These run it in the folder of each file they find.
      const elsewhere = name === 'find' && words[index]!.text.endsWith('dir');
      if (elsewhere) this.#ask(`works in folders that are known only when it runs (find ${words[index]!.text})`, 'unclear');
      this.#words(inner, input, elsewhere ? NOWHERE : from, depth + 1);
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
        // It may be a push or a merge: no doubt that one yes could answer for a whole session.
        const doubt: Finding = { verdict: 'ask', reason: `runs ${name} with a part that is known only when it runs`, risk: 'unknown' };
        this.#doubts.push(doubt);
        this.findings.push(doubt);
        return;
      }
      if (rule.run === 'gh auth token' && this.#tokenIsKept) continue;
      if (rule.except?.some((except) => except.split(' ').every((word, index) => glob(word).test(words[after + index]?.text ?? '')))) continue;
      const found = rule.with === undefined ? 'yes' : withOption(rule.with, words.slice(1));
      if (found === undefined) continue;
      this.findings.push({ verdict: rule.deny === true ? 'deny' : 'ask', reason: `${rule.why} (${said(rule)})`, ...(rule.risk === undefined ? {} : { risk: rule.risk }) });
    }
  }

  /** The kit's own scripts for people among `words`. */
  #kitScripts(words: readonly Word[]): void {
    for (const name of new Set(words.map(nameOf))) {
      const script = own(KIT_SCRIPTS, name);
      if (script !== undefined) this.#ask(`${script.why} (${name})`, script.risk);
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
    if (set.some(names) || texts.some((text) => options.test(text))) this.#ask('tells git to run another program', 'unclear');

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

  /**
   * Where a change to `to` leads from each of `from`. `physical`: links are followed before each `..`, as `cd -P` and
   * programs do it; the shell's own `cd` takes the name before it off its text.
   */
  #moved(from: Places, to: string, physical = false): Places {
    if (posix.isAbsolute(to)) return new Set([physical ? `${bare(to)}/.` : posix.normalize(to)]);
    const all = new Set<string>();
    for (const folder of from) {
      const isReal = folder.endsWith('/.');
      const next = bare(joined(folder, to));
      if (folder === MORE) all.add(MORE);
      else if (physical || (isReal && !folder.endsWith('/./.') && /^\.\.?(?:\/+\.\.?)*\/*$/.test(to))) all.add(`${next}/.`);
      else if (!isReal) all.add(posix.join(folder, to));
      else if (!to.split('/').includes('..')) all.add(`${next}/./.`);
      else this.#ask('changes to a folder that depends on where links lead', 'unclear');
    }
    return all;
  }

  #cd(name: string, words: readonly Word[], from: Places): After {
    const options = words.slice(1).filter(({ text }) => /^-[A-Za-z@]+$/.test(text)).map(({ text }) => text).join('');
    const args = words.slice(1).filter(({ text }) => !/^-[A-Za-z@]/.test(text));
    const target = args[0]?.text === '--' ? args[1] : args[0];
    const back = name === 'popd' || target?.text === '-' || (name === 'pushd' && (target === undefined || /^[-+]\d+$/.test(target.text)));
    let to = NOWHERE;
    if (back) {
      if (this.#visited.size === 0) this.#ask('changes back to a folder that nobody can know', 'unclear');
      to = new Set(this.#visited);
    } else if (target === undefined ? this.#homeMoved : isComputed(target)) this.#ask('changes to a folder that is known only when it runs', 'unclear');
    else to = this.#moved(from, target?.text ?? this.#home, /P[^L]*$/.test(options));
    for (const folder of union(from, to)) this.#visited.add(this.#visited.size <= MAX_FOLDERS ? folder : MORE);
    return { ok: to, failed: from };
  }

  #rm(words: readonly Word[], from: Places): void {
    const args = words.slice(1);
    if (args.some(({ text }) => text.startsWith('--no-p'))) return void this.findings.push({ verdict: 'deny', reason: 'deletes the whole system (rm --no-preserve-root)' });
    if (args.some(isComputed)) this.#ask('deletes files whose names are known only when it runs (rm)', 'unclear');
    for (const { text } of args) {
      if (text === '' || text.startsWith('-')) continue;
      for (const full of inFull(text, from)) {
        // `/*` is all of `/`.
        const path = posix.normalize(full.replace(/\/\*+$/, '/')).replace(/(.)\/+$/, '$1');
        if (!text.includes(COMPUTED)) {
          const inside = /\/\*+$/.test(full);
          this.touches.push({ path, named: full.replace(/\*+$/, ''), writes: true, sure: true, contents: false, deletes: inside ? 'inside' : 'itself' });
        }
        if (path === '/' || path === this.#home) this.findings.push({ verdict: 'deny', reason: `deletes ${path === '/' ? 'the whole system' : 'the home folder'} (rm)` });
      }
    }
  }

  /** `python -m name …` is the program `name`, and `pip` this Python's own. */
  #pythonModule(program: Word, words: readonly Word[], from: Places): void {
    for (let index = 1; index < words.length; index++) {
      const { text } = words[index]!;
      if (!text.startsWith('-') || text === '-') return;
      const [, letter, joinedTo = ''] = /^-[A-Za-z]*?([cmWX])(.*)$/s.exec(text) ?? [];
      if (letter === 'c') return;
      if (letter === undefined) continue;
      if (letter !== 'm') {
        if (joinedTo === '') index++;
        continue;
      }
      const module = joinedTo === '' ? words[++index] : { text: joinedTo, quoted: false };
      if (module === undefined) return;
      if (isComputed(module)) return this.#ask('runs a program that is known only when it runs', 'unclear');
      const rest = words.slice(index + 1);
      if (module.text === 'pip') return this.#pip(program, rest, from);
      this.#rules([module, ...rest], module.text);
      if (module.text === 'uv') this.#uv([module, ...rest], NO_INPUT, from);
      return;
    }
  }

  /**
   * An installation with `pip` counts as one for the whole machine, unless the command itself says that it goes into the
   * working folder: by the folder it installs into, or by a `pip` or `python` that is part of a virtual environment there.
   * An environment that was switched on before (`activate`) proves nothing: whether that worked, only the shell knows.
   */
  #pip(program: Word, words: readonly Word[], from: Places): void {
    if (!words.some(({ text }) => text === 'install')) return;
    const { folders, elsewhere, python } = installFolders(words);
    // `…/name/bin/pip` belongs to the environment `…/name`.
    const own = /^(?:(.*)\/)?(?:bin|Scripts)\/[^/]+$/.exec(program.text);
    const locals = folders.length > 0 ? this.#locals(folders, false, from) : own === null ? undefined : this.#locals([own[1] ?? '.'], true, from);
    this.#ask('installs programs (pip install)', elsewhere || python !== undefined || locals === undefined ? 'machine' : undefined);
    this.locals.push(...(locals ?? []));
  }

  /**
   * `uv add` and `uv sync` install into the environment of the project they stand in, unless a variable or an option
   * names another. `works`: the folder `uv` works in.
   */
  #uv(words: readonly Word[], { assignments }: Input, works: Places): void {
    const says = (command: string) => follow(words, 1, [command], ['--directory', '--project', '--config-file', '--cache-dir', '--color']);
    const pip = says('pip');
    if (typeof pip === 'number') return this.#uvPip(words.slice(pip), assignments, works);
    const installs = ['add', 'remove', 'sync'].some((command) => typeof says(command) === 'number');
    if (!installs && typeof says('run') !== 'number') return;
    const environments = [...(this.#given.get('UV_PROJECT_ENVIRONMENT') ?? [])];
    if (words.some(({ text }) => text === '--active')) environments.push(valueOf('VIRTUAL_ENV', assignments) ?? '');
    const projects = installs ? ['.', ...words.flatMap(({ text }, index) => (text === '--project' ? [words[index + 1]?.text ?? ''] : /^--project=/.test(text) ? [text.slice(10)] : []))] : [];
    const places = [this.#locals(environments, true, works), this.#locals(projects, false, works)];
    if (places.includes(undefined)) this.#ask('installs programs outside this project (uv)', 'machine');
    this.locals.push(...places.flatMap((each) => each ?? []));
  }

  /**
   * `uv pip` uses the environment that is switched on, wherever that is, before one in the working folder. So only what
   * the command itself names shows that it stays in this project: `--python`, `--target`, or `VIRTUAL_ENV` before it.
   */
  #uvPip(words: readonly Word[], assignments: readonly Word[], from: Places): void {
    const { folders, elsewhere, python } = installFolders(words);
    const switchedOn = valueOf('VIRTUAL_ENV', assignments);
    const environment = python === undefined ? switchedOn : /^\.|\//.test(python) ? python.replace(/\/(?:bin|Scripts)\/python[\d.]*$/, '') : undefined;
    const changes = words.some(({ text }) => /^(?:install|sync|uninstall)$/.test(text));
    // A version or a name alone is searched for on the whole machine.
    const used = environment !== undefined ? this.#locals([environment], true, from) : python !== undefined || (changes && folders.length === 0) ? undefined : [];
    const into = this.#locals(folders, false, from);
    if (elsewhere || used === undefined || into === undefined) {
      this.#ask(environment === undefined && python === undefined && !elsewhere && into !== undefined
        ? 'installs programs where nobody can tell, because it names no environment of this project, such as `--python .venv/bin/python` (uv pip)'
        : 'installs programs outside this project (uv pip)', 'machine');
    }
    this.locals.push(...(used ?? []), ...(into ?? []));
  }

  /** `folders` from everywhere they may be meant; `undefined` when one of them may be outside the working folder. */
  #locals(folders: readonly string[], environment: boolean, from: Places): readonly Local[] | undefined {
    const all: Local[] = [];
    for (const folder of folders) {
      if (folder === '' || folder.includes(COMPUTED) || folder.startsWith('~') || (from.has(MORE) && !isFixed(folder))) return undefined;
      const full = inFull(folder, from);
      if (full.length === 0 || !full.every((path) => this.work.some((work) => isBelow(posix.normalize(path), work)))) return undefined;
      all.push(...full.map((named) => ({ named, environment })));
    }
    return all;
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
    const writes = !isReader(words) && !TEXT_PROGRAMS.has(words[0]!.text);
    const files = FILE_WRITERS.has(name);
    const contents = !NAMERS.has(name);
    const script = this.#behindOther ? undefined : scriptAt(words);
    for (const [index, { text }] of words.entries()) {
      if (index === 0 || text === '' || text.includes('://') || /[\n(){};|<>]/.test(text)) continue;
      const value = /^--?[\w-]+=(.+)$/.exec(text)?.[1] ?? /^-[A-Za-z]((?:\/|~|\.\.\/).*)$/.exec(text)?.[1] ?? (text.startsWith('-') ? undefined : text);
      if (value === undefined) continue;
      const path = /^(?:\/|~|\.\.?(?:\/|$))|\//.test(value);
      if (path || files || /^\./.test(value)) this.#touch(value, from, { writes, sure: true, contents, script: index === script });
      else if (!/\s/.test(value)) this.#touch(value, from, { writes, sure: false, contents, script: index === script });
    }
    if (words[0]!.text.includes('/')) this.#touch(words[0]!.text, from, { writes: false, sure: true, contents: true });
  }

  #touch(text: string, from: Places, how: Omit<Touch, 'path' | 'named'>): void {
    // Up to the part that only the shell knows.
    const known = text.split(COMPUTED, 1)[0]!;
    if (known === '') return;
    // One of the folders nobody looks at could be one where this never runs.
    if (from.has(MORE) && !isFixed(known) && (how.writes ? how.sure : how.contents)) {
      this.findings.push({ verdict: 'deny', reason: 'uses files after it changed its folder in more ways than can be checked. Name the files by their full paths, or make a call for each folder' });
    }
    for (const named of inFull(known, from)) this.touches.push({ path: posix.normalize(named), named, ...how });
  }
}

/** The programs of the rules that never run. */
const NEVER = new Set(COMMAND_RULES.flatMap(({ run, deny }) => (deny ? [run.split(' ', 1)[0]!] : [])));

const NOWHERE: Places = new Set();
const same = (places: Places): After => ({ ok: places, failed: places });
const union = (...all: readonly Places[]): Places => new Set(all.flatMap((places) => [...places]));
const joined = (folder: string, to: string) => `${folder === '/' ? '' : folder}/${to}`;
/** `folder` without `/.` and `/` at its end. */
const bare = (folder: string) => folder.replace(/(?:\/+\.)+\/*$|(?<=[^/])\/+$/, '');
const isBelow = (path: string, folder: string) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);
/** Whether a path means the same in every folder. */
const isFixed = (text: string) => posix.isAbsolute(text) || /^~[\w.-]/.test(text);

/** `text` in full, from every folder it may be meant in, with its `..` as they are written. */
function inFull(text: string, from: Places): readonly string[] {
  // Another person's home folder: outside, whatever its name is.
  if (/^~[\w.-]/.test(text)) return [`/${text}`];
  if (posix.isAbsolute(text)) return [text];
  return [...from].filter((folder) => folder !== MORE).map((folder) => joined(folder, text));
}

/**
 * `ssh -T git@github.com`: the host of a Git server says who signed in, and runs nothing. What the person's own settings
 * of `ssh` add to that is theirs, as for every `git fetch`.
 */
function onlyGreets([program, ...args]: readonly Word[]): boolean {
  const host = args.at(-1)?.text ?? '';
  const options = args.slice(0, -1).map(({ text }) => text);
  return program?.text === 'ssh' && GIT_HOSTS.has(host) && options.includes('-T') && /^(?:-T|-q|-v+|-o ?(?:BatchMode=(?:yes|no)|ConnectTimeout=\d+)| )*$/.test(options.join(' '));
}

/** What the last of `assignments` gives the variable `name`. */
const valueOf = (name: string, assignments: readonly Word[]): string | undefined =>
  assignments.findLast(({ text }) => text.startsWith(`${name}=`))?.text.slice(name.length + 1);

type Installs = { readonly folders: readonly string[]; readonly elsewhere: boolean; readonly python: string | undefined };
/** Where the options of `pip` say that it installs; `elsewhere`: also, or perhaps, for the whole machine or its user. */
function installFolders(words: readonly Word[]): Installs {
  const folders: string[] = [];
  let elsewhere = false;
  let python: string | undefined;
  for (let index = 0; index < words.length; index++) {
    const { text, quoted } = words[index]!;
    // Unquoted, a variable can become any option.
    if (text.startsWith(COMPUTED) && !quoted) elsewhere = true;
    const [, name, value] = /^(--[\w-]+)(?:=(.*))?$/s.exec(text) ?? [];
    if (name === '--target' || name === '--prefix' || name === '--root') folders.push(value ?? words[++index]?.text ?? '');
    else if (name === '--python') python = value ?? words[++index]?.text ?? '';
    // Options may be shortened; `--pre` is one of its own.
    else if (name !== undefined && name !== '--pre' && WHERE_TO.some((option) => option.startsWith(name))) elsewhere = true;
    const [, option, rest = ''] = /^-[A-Za-z]*?([cefiprt])(.*)$/s.exec(text) ?? [];
    if (option === undefined) continue;
    const given = rest === '' ? (words[++index]?.text ?? '') : rest;
    if (option === 't') folders.push(given);
    if (option === 'p') python = given;
  }
  return { folders, elsewhere, python };
}
const WHERE_TO = ['--target', '--prefix', '--root', '--python', '--user', '--system', '--break-system-packages'];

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
 * Which of `words` names the script that runs, also behind `timeout`; `undefined` without one or in doubt.
 */
function scriptAt(words: readonly Word[]): number | undefined {
  const [program] = words;
  if (program === undefined || isComputed(program)) return undefined;
  if (/^[^/]+\//.test(program.text)) return 0;
  const name = nameOf(program);
  if (name === 'timeout') {
    const inner = behind(words, MODIFIERS.timeout!) ?? [];
    const at = scriptAt(inner);
    return at === undefined ? undefined : words.length - inner.length + at;
  }
  if (!INTERPRETERS.has(name)) return program.text.startsWith('/') ? 0 : undefined;
  const at = words.findIndex(({ text }, index) => index > 0 && !PLAIN_OPTIONS.has(text));
  return at < 0 || words[at]!.text.startsWith('-') || isComputed(words[at]) ? undefined : at;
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

/**
 * Whether a text names anything that is asked about each time. Only for a command nobody can read for sure: what it runs
 * may be made of these words. A word too many here costs a button, one too few lets a push go with a yes for the session.
 */
export const namesRisk = (text: string): boolean => risksIn(text).length > 0
  || /\b(?:push|merge|releases?|publish|deploy\w*|apply|destroy|su|ssh|scp|sftp|login|logout|auth|tokens?|secrets?|passwords?|credentials?|keychain|pi-roam)\b/i.test(text)
  // Files with secrets: in a folder nobody knows, they are not looked up.
  || /\.(?:env|ssh|gnupg|aws|netrc|npmrc|pypirc|kube|docker|pem|key|p12)\b|\bid_[a-z]/i.test(text);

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
