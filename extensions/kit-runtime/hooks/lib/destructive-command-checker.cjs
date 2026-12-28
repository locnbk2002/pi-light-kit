'use strict';

/**
 * destructive-command-checker.cjs - Decide whether a shell command would
 * destroy a home directory, a filesystem or drive root, a system directory or
 * a whole disk, or signal nearly every running process, before it runs.
 *
 * Commands are read as shell words, never as raw text, so a destructive
 * command that is only printed, searched for or quoted in a commit message
 * (`echo "rm -rf ~"`, `git commit -m "rm -rf /"`) is not a match. Nested
 * shells (`bash -c`, `pwsh -Command`, `cmd /c`, `eval`) are read in their own
 * syntax. Pure logic: no I/O, so other runtimes' bridges can reuse it.
 *
 * @module destructive-command-checker
 */

const { tokenizeShell } = require('../scout-block/path-extractor.cjs');
const {
  collectCommandLines,
  decodePowerShellEncodedCommand,
  findPowerShellEncodedCommand,
} = require('./scout-checker.cjs');
const {
  unescapeShellWord,
  wrapperName,
  wrapperOptionTakesNext,
  wrapperPositionalCount,
} = require('./command-wrappers.cjs');

const POSIX = 'posix';
const POWERSHELL = 'powershell';
// Nested executors (bash -c "pwsh -c '...'") deeper than this are not read.
const MAX_DEPTH = 6;

const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'fish']);
const POWERSHELL_HOSTS = new Set(['pwsh', 'powershell', 'pwsh-preview']);
const POWERSHELL_REMOVE = new Set(['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir', 'rm']);
const POWERSHELL_LIST = new Set(['get-childitem', 'gci', 'ls', 'dir']);
const CD_COMMANDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);
// Remove-Item parameters that take a value which is not a path to delete.
const REMOVE_ITEM_VALUE_PARAMETERS = [
  'filter', 'include', 'exclude', 'credential', 'stream', 'erroraction', 'ea', 'warningaction', 'wa',
  'informationaction', 'infa', 'errorvariable', 'ev', 'warningvariable', 'wv', 'outvariable', 'ov',
  'outbuffer', 'ob', 'pipelinevariable', 'pv', 'informationvariable', 'iv', 'progressaction', 'proga',
];
const DISK_DEVICE = /^\/dev\/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|disk\d|rdisk\d)/;
// Top-level directories whose removal breaks the operating system.
const POSIX_SYSTEM_DIRS = new Set([
  'bin', 'boot', 'dev', 'etc', 'lib', 'lib32', 'lib64', 'libx32', 'opt', 'proc', 'sbin', 'srv', 'sys',
  'usr', 'var', 'system', 'library', 'applications', 'private',
]);
const WINDOWS_SYSTEM_DIRS = new Set(['windows', 'program files', 'program files (x86)', 'programdata']);

const BYPASS = 'Only the user can allow it: they start the agent session with PI_KIT_ALLOW_DESTRUCTIVE=1 in its '
  + 'environment. The same text inside a command does not count, and an agent never sets it.';

/**
 * The lower-case command name of a word: its basename without `.exe`.
 * @param {string} word
 * @returns {string}
 */
function commandName(word) {
  const base = String(word).split(/[\\/]/).pop().toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

// ─── Paths ──────────────────────────────────────────────────────────────────

/**
 * Normalize an absolute path to `{ root, segments }`, or null when `text`
 * is not absolute. `root` is '' for POSIX paths and a lower-case drive (`c:`)
 * for Windows paths. On a Windows host Git Bash `/c/...` is the C: drive.
 * @param {string} text
 * @param {boolean} [windows=true] - Read `/c/...` as a drive
 * @returns {{root: string, segments: string[]}|null}
 */
function parseAbsolute(text, windows = true) {
  let value = String(text).replace(/\\/g, '/');
  let root = '';
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(value);
  const gitBashDrive = windows && /^\/([A-Za-z])(?:\/|$)/.exec(value);
  if (drive) {
    root = `${drive[1].toLowerCase()}:`;
    value = value.slice(2);
  } else if (gitBashDrive) {
    root = `${gitBashDrive[1].toLowerCase()}:`;
    value = value.slice(2);
  } else if (!value.startsWith('/')) {
    return null;
  }
  const segments = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  return { root, segments };
}

/**
 * Resolve a target word to an absolute path, or null when it cannot be known.
 * A trailing `/*` or `/.` names the directory's contents, which is treated as
 * the directory itself.
 * @param {string} text - The target with home references already replaced
 * @param {string|null} cwd
 * @param {string} [dialect]
 * @param {boolean} [windows]
 * @returns {{root: string, segments: string[]}|null}
 */
function resolveTarget(text, cwd, dialect, windows) {
  let value = String(text).trim();
  if (!value) return null;
  // `X/`, `X/*`, `X/*/` and `X/*/*` all reach every entry of X.
  for (let previous = null; previous !== value;) {
    previous = value;
    value = value.replace(/[\\/]+$/, '').replace(/[\\/](?:\.?\*|\.)$/, '');
  }
  value = value || '/';
  if (value === '*' || value === '.*' || value === './*' || value === '.\\*') value = '.';
  // In PowerShell and cmd a leading separator is the current drive's root.
  const driveOfCwd = dialect === POWERSHELL && /^[\\/](?![\\/])/.test(value) && cwd ? /^([A-Za-z]:)/.exec(cwd) : null;
  const absolute = parseAbsolute(driveOfCwd ? driveOfCwd[1] + value : value, windows);
  if (absolute) return absolute;
  if (!cwd) return null;
  const base = parseAbsolute(cwd, windows);
  if (!base) return null;
  return parseAbsolute(`${base.root}/${base.segments.join('/')}/${value}`, windows);
}

function sameSegments(a, b) {
  return a.root === b.root && a.segments.length === b.segments.length
    && a.segments.every((segment, index) => segment.toLowerCase() === b.segments[index].toLowerCase());
}

/**
 * Name what a resolved path is when deleting it would be destructive.
 * @param {{root: string, segments: string[]}} target
 * @param {Array<{root: string, segments: string[]}>} homes
 * @returns {string|null}
 */
function protectedLabel(target, homes) {
  const parts = target.segments.map(segment => segment.toLowerCase());
  if (homes.some(home => sameSegments(home, target))) return 'your home directory';
  if (target.root) {
    if (parts.length === 0) return `the ${target.root.toUpperCase()} drive root`;
    if (parts[0] === 'users' && parts.length <= 2) return parts.length === 1 ? 'the folder of every user home' : 'a user home directory';
    if (parts.length === 1 && WINDOWS_SYSTEM_DIRS.has(parts[0])) return 'a Windows system directory';
    return null;
  }
  if (parts.length === 0) return 'the filesystem root';
  if ((parts[0] === 'home' || parts[0] === 'users') && parts.length <= 2) {
    return parts.length === 1 ? 'the folder of every user home' : 'a user home directory';
  }
  if (parts[0] === 'root' && parts.length === 1) return 'the root user home directory';
  if (parts[0] === 'mnt' && parts.length <= 2) return parts.length === 1 ? 'the folder of every mounted drive' : 'a mounted drive root';
  if (parts[0] === 'mnt' && parts[2] === 'users' && parts.length <= 4) return 'a Windows user home directory';
  if (parts.length === 1 && POSIX_SYSTEM_DIRS.has(parts[0])) return 'a system directory';
  return null;
}

// ─── Variables ──────────────────────────────────────────────────────────────

// Stands in for a variable that is set to a value the checker cannot know.
// It is never empty and never matches a protected name.
const SET = '\u0001set';
const POSIX_VARIABLE = /\$(?:\{([A-Za-z_]\w*|[0-9@*#?$!-])([^}]*)\}|([A-Za-z_]\w*)|([0-9@*#?$!-]))/g;
// A braced variable with no other braced variable inside it, so a nested
// default (`${a:-${b:-~}}`) expands from the inside out.
const POSIX_INNER_BRACED = /\$\{([A-Za-z_]\w*|[0-9@*#?$!-])((?:[^}$]|\$(?!\{))*)\}/g;
// Rounds of inside-out expansion; deeper nesting is left as text.
const MAX_NESTED_EXPANSIONS = 64;
// Stands for a `$` in text an expansion produced. The shell never expands its
// own result again, and reading it again would let a value that names itself
// (`a='${a}${a}'`) double on every round.
const EXPANDED_DOLLAR = '\u0002';
const EXPANDED_BRACE = '\u0003';
// A longer remembered value is kept as "set": re-assigning a value to itself
// would otherwise double it until the guard runs out of memory.
const MAX_VALUE_LENGTH = 4096;
const POWERSHELL_VARIABLE = /\$(?:\{(env:)?([A-Za-z_]\w*)\}|(env:)?([A-Za-z_]\w*))/gi;
const CMD_VARIABLE = /%([A-Za-z_]\w*)%/g;
const HOME_VARIABLES = new Set(['home', 'userprofile']);
const DRIVE_VARIABLES = new Set(['systemdrive', 'homedrive']);

/**
 * The value of a variable: a string, SET when it is set to an unknown value,
 * or null when it may be unset.
 * @param {string} name
 * @param {object} context
 * @param {boolean} environment - PowerShell `$env:` or cmd `%NAME%`
 * @returns {string|null}
 */
function variableValue(name, context, environment) {
  const insensitive = context.dialect === POWERSHELL;
  const key = insensitive ? name.toLowerCase() : name;
  if (context.vars.has(key)) return context.vars.get(key);
  const lower = name.toLowerCase();
  if ((!insensitive && (name === 'HOME' || name === 'USERPROFILE')) || (insensitive && HOME_VARIABLES.has(lower))) {
    return context.homeText;
  }
  if (insensitive && !environment && lower === 'pwd') return context.cwd || SET;
  if (insensitive && !environment) return null;
  const env = context.env || {};
  const value = insensitive
    ? Object.entries(env).find(([entry]) => entry.toLowerCase() === lower)?.[1]
    : env[name];
  if (typeof value === 'string' && value) return value;
  if (insensitive && DRIVE_VARIABLES.has(lower)) return 'C:';
  return null;
}

/**
 * Expand the variables in a word the way the shell would, reading each one
 * that may be unset as empty, and name those.
 * @param {{text: string, readings?: string[]}} word
 * @param {object} context
 * @returns {{text: string, unguarded: string[]}}
 */
function expandWord(word, context) {
  const unguarded = [];
  let text = word.text;
  if (context.dialect === POWERSHELL) {
    if (word.readings) {
      text = text.replace(POWERSHELL_VARIABLE, (match, braceEnv, braceName, env, name) => {
        const value = variableValue(braceName || name, context, Boolean(braceEnv || env));
        if (value === null) unguarded.push(match);
        return value === null ? '' : value;
      });
    }
    // cmd variables reach this dialect through `cmd /c`.
    text = text.replace(CMD_VARIABLE, (match, name) => {
      const value = variableValue(name, context, true);
      if (value === null) unguarded.push(match);
      return value === null ? '' : value;
    });
    return { text, unguarded };
  }
  if (!word.readings) return { text, unguarded };
  const expand = (match, braceName, operation, name, special) => {
    const variable = braceName || name || special;
    if (/^[$?#!-]$/.test(variable)) return SET;
    const value = /^[0-9@*]$/.test(variable) ? null : variableValue(variable, context, true);
    const op = operation || '';
    // `${VAR:?}` / `${VAR?msg}` stop the shell when VAR is unset or empty.
    if (/^:?\?/.test(op)) return value === null ? SET : value;
    // A default or alternate value is itself expanded (`${a:-$HOME}`).
    const inner = (rest) => {
      if (!rest.includes('$')) return rest;
      const nested = expandWord({ ...word, text: rest }, context);
      unguarded.push(...nested.unguarded);
      return nested.text;
    };
    if (/^:?[-=]/.test(op)) return value === null ? inner(op.replace(/^:?[-=]/, '')) : value;
    if (/^:?\+/.test(op)) return value === null ? '' : inner(op.replace(/^:?\+/, ''));
    if (value === null) unguarded.push(match);
    return value === null ? '' : value;
  };
  for (let round = 0; round < MAX_NESTED_EXPANSIONS && /\$\{[^}]*\$\{/.test(text); round++) {
    const next = text.replace(POSIX_INNER_BRACED, (match, braceName, operation) => (
      expand(match, braceName, operation).replaceAll('$', EXPANDED_DOLLAR).replaceAll('}', EXPANDED_BRACE)));
    if (next === text) break;
    text = next;
  }
  text = text.replace(POSIX_VARIABLE, expand).replaceAll(EXPANDED_DOLLAR, '$').replaceAll(EXPANDED_BRACE, '}');
  return { text, unguarded };
}

/**
 * Remember an assignment (`T=/tmp/x`, `$t = 'C:\x'`, `for d in a b`) so a
 * later `rm -rf $T` in the same command line is read with its value.
 * @param {string} name
 * @param {Array<object>} valueWords
 * @param {object} context
 */
function assign(name, valueWords, context) {
  const key = context.dialect === POWERSHELL ? name.toLowerCase() : name;
  if (valueWords.length !== 1 || !valueWords[0].text) {
    // An empty text is usually a substitution (`T=$(mktemp -d)`), which the
    // tokenizer reads apart; its value is unknown but set.
    context.vars.set(key, SET);
    return;
  }
  const { text, unguarded } = expandWord(valueWords[0], context);
  if (unguarded.length) context.vars.delete(key);
  else context.vars.set(key, text && text.length <= MAX_VALUE_LENGTH ? text : SET);
}

/**
 * Record the assignments a command makes. Returns true when the command is
 * only assignments, so there is nothing else to check.
 */
function recordAssignments(words, context) {
  if (context.dialect === POWERSHELL) {
    const glued = /^\$([A-Za-z_][\w:]*)=(.*)$/.exec(words[0]?.text || '');
    if (glued) {
      assign(glued[1], glued[2] ? [{ ...words[0], text: glued[2] }] : words.slice(1), context);
      return true;
    }
    if (/^\$[A-Za-z_][\w:]*$/.test(words[0]?.text || '') && words[1]?.text === '=') {
      assign(words[0].text.slice(1), words.slice(2), context);
      return true;
    }
    return false;
  }
  let index = 0;
  if (/^(?:export|declare|local|readonly|typeset)$/.test(words[0]?.text || '')) index = 1;
  const assignments = words.slice(index);
  if (assignments.length && assignments.every(word => /^[A-Za-z_]\w*=/.test(word.text))) {
    for (const word of assignments) {
      const at = word.text.indexOf('=');
      const value = word.text.slice(at + 1);
      assign(word.text.slice(0, at), value ? [{ ...word, text: value }] : [], context);
    }
    return true;
  }
  if (words[0]?.text === 'for' && words[1] && words[2]?.text === 'in') {
    const values = words.slice(3).flatMap(loopReadings);
    const risky = values.find(value => classifyTarget(value, context));
    context.vars.set(words[1].text, risky ? expandWord(risky, context).text : SET);
    return true;
  }
  if (words[0]?.text === 'read') {
    for (const word of words.slice(1)) if (/^[A-Za-z_]\w*$/.test(word.text)) context.vars.set(word.text, SET);
    return true;
  }
  return false;
}

/**
 * The words a brace word expands to, or the word itself. The words a command
 * substitution prints are not among them: they are its body, not targets.
 */
function braceReadings(word) {
  if (!word.braceWords) return [word];
  return word.braceWords.map(text => ({ ...word, text, braceWords: null }));
}

/** The words a `for` list value may give the loop variable. */
function loopReadings(word) {
  if (!word.echoWords) return braceReadings(word);
  return word.echoWords.map(text => ({ ...word, text, quoted: false, echoWords: null, braceWords: null }));
}

/**
 * Classify one target of a destructive command.
 * @param {{text: string, readings?: string[]}} word
 * @param {object} context
 * @returns {{label: string, unguarded?: string[], resolved?: string}|null}
 */
function classifyTarget(word, context) {
  // `{/tmp/x,~}` and `/{tmp,usr}` reach every word the shell expands them to.
  // `$(echo ~)` hands the command the text the echo prints.
  if (word.echoWords) {
    for (const text of word.echoWords) {
      const hit = classifyTarget({ ...word, text, quoted: false, echoWords: null, braceWords: null }, context);
      if (hit) return hit;
    }
  }
  if (word.braceWords) {
    for (const reading of braceReadings(word)) {
      const hit = classifyTarget(reading, context);
      if (hit) return hit;
    }
  }
  if (!word.text) return null;
  const expanded = expandWord(word, context);
  let text = expanded.text;
  if (!text.trim()) return null; // `rm -rf ""` or no operand at all
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = context.homeText + text.slice(1);
  } else if (/^~[\w.-]+$/.test(text)) {
    return { label: 'a user home directory' };
  }
  if (word.readings && /\$[({]/.test(text)) return null;
  const target = resolveTarget(text, context.cwd, context.dialect, context.windows);
  if (!target) return null;
  const label = protectedLabel(target, context.homes);
  if (!label) return null;
  return expanded.unguarded.length ? { label, unguarded: expanded.unguarded, resolved: text } : { label };
}

/**
 * Resolve the directory a `cd` word changes to, or null when it is unknown.
 * @param {{text: string}|undefined} word
 * @param {object} context
 * @returns {string|null}
 */
function resolveDirectory(word, context) {
  if (!word) return context.homeText;
  if (word.text === '-' || !word.text) return null;
  const expanded = expandWord(word, context);
  let text = expanded.text;
  if (expanded.unguarded.length || text.includes(SET)) return null;
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) text = context.homeText + text.slice(1);
  if (text.includes('*')) return null;
  const target = resolveTarget(text, context.cwd, context.dialect, context.windows);
  return target ? `${target.root}/${target.segments.join('/')}` : null;
}

// ─── Command reading ────────────────────────────────────────────────────────

/**
 * Split a token list into pipelines of simple commands. Each command keeps
 * its words and the redirect targets the shell opens for writing.
 * @param {Array<object>} tokens
 * @param {string} dialect
 * @returns {Array<Array<{words: Array<object>, writes: string[]}>>}
 */
function splitPipelines(tokens, dialect) {
  const pipelines = [];
  let pipeline = [];
  let command = { words: [], writes: [] };
  let redirect = null;
  let inComment = false;
  const endCommand = () => {
    if (command.words.length || command.writes.length) pipeline.push(command);
    command = { words: [], writes: [] };
    // A redirect target never crosses a control operator.
    redirect = null;
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length) pipelines.push(pipeline);
    pipeline = [];
  };
  for (const token of tokens) {
    if (token.type === 'op') {
      if (token.text === '\n') inComment = false;
      if (inComment) continue;
      const last = command.words[command.words.length - 1];
      if (/^[<>]/.test(token.text) && last && !last.quoted && /^\d+$/.test(last.text)) {
        // `2>/dev/null` reaches the tokenizer as the word 2 and the operator >.
        // The word may also be an argument written before a spaced redirect,
        // so only rules that would read it as a pattern skip it.
        command.words[command.words.length - 1] = { ...last, redirectFd: true };
      }
      if (token.heredoc) {
        // The tokenizer has already read the delimiter word and the body, so
        // no target word follows. The body is what the command reads.
        command.stdin = typeof token.heredoc.body === 'string' ? token.heredoc.body : null;
      } else if (token.text === '<<<') {
        redirect = 'herestring';
      } else if (/^&?>>?$|^>\|$|^>&$/.test(token.text)) {
        redirect = 'write';
      } else if (/^</.test(token.text)) {
        redirect = 'read';
      } else if (token.text === '|' || token.text === '|&') {
        endCommand();
      } else if (dialect !== POWERSHELL && (token.text === '(' || token.text === ')')) {
        // A POSIX subshell keeps its own variables and working directory.
        endPipeline();
        pipelines.push({ scope: token.text });
      } else {
        endPipeline();
      }
      continue;
    }
    if (inComment) continue;
    // The tokenizer returns a POSIX comment's words; the shell runs none.
    if (dialect !== POWERSHELL && !token.quoted && token.text.startsWith('#')) {
      inComment = true;
      continue;
    }
    if (redirect) {
      if (redirect === 'write') command.writes.push(token.text);
      if (redirect === 'herestring') command.stdin = token.text;
      redirect = null;
      continue;
    }
    command.words.push(token);
  }
  endPipeline();
  return pipelines;
}

/**
 * Skip leading assignments and wrappers (`sudo`, `env`, `timeout`, `nice`,
 * ...) to the command word. `wsl` is not skipped: it changes the shell that
 * reads the rest.
 * @param {Array<object>} words
 * @returns {number}
 */
function commandIndex(words) {
  let index = 0;
  while (index < words.length) {
    const text = words[index].quoted ? words[index].text : unescapeShellWord(words[index].text);
    if (/^[A-Za-z_][\w]*=/.test(text) || text === '!' || text === '{' || text === 'then' || text === 'do'
      || text === 'else' || text === 'if' || text === 'while' || text === 'until' || text === 'elif') {
      index++;
      continue;
    }
    const wrapper = wrapperName(text);
    if (!wrapper || wrapper === 'wsl' || wrapper === 'xargs' || wrapper === 'start-process' || wrapper === '&' || wrapper === '.') break;
    index++;
    const positionals = wrapperPositionalCount(wrapper);
    const optionWord = positionals ? /^-/ : /^(?:-|\d)/;
    while (index < words.length && optionWord.test(words[index].text)) {
      index += wrapperOptionTakesNext(wrapper, words[index].text) ? 2 : 1;
    }
    index += positionals;
  }
  return index;
}

function shortFlags(word) {
  return /^-[A-Za-z]+$/.test(word) ? word.slice(1) : '';
}

/**
 * Words of a POSIX command split into options and operands, honouring `--`.
 * Quoting does not stop a program from reading a word as an option:
 * `rm '-rf' dir` is `rm -rf dir`.
 * @param {Array<object>} args
 * @returns {{options: string[], operands: Array<object>}}
 */
function splitOptions(args) {
  const options = [];
  const operands = [];
  let ended = false;
  for (const word of args) {
    if (!ended && word.text === '--') {
      ended = true;
    } else if (!ended && word.text.startsWith('-') && word.text.length > 1) {
      // The shell removes quotes before the command reads its options, so
      // `rm '-rf'` and `rm -"rf"` still recurse.
      options.push(word.text);
    } else {
      operands.push(word);
    }
  }
  return { options, operands };
}

function isPowerShellParameter(text, ...names) {
  const match = /^-([A-Za-z]+)(?::.*)?$/.exec(text);
  if (!match) return false;
  const given = match[1].toLowerCase();
  return names.some(name => name.startsWith(given) && given.length >= Math.min(2, name.length));
}

/**
 * Targets of a PowerShell Remove-Item call (or an alias), with whether it
 * recurses.
 * @param {Array<object>} args
 * @returns {{recurse: boolean, whatIf: boolean, targets: Array<object>}}
 */
function readRemoveItem(args) {
  let recurse = false;
  let whatIf = false;
  const targets = [];
  const addTargets = (word, text) => {
    for (const part of text.split(',')) if (part) targets.push({ ...word, text: part });
  };
  for (let index = 0; index < args.length; index++) {
    const text = args[index].text;
    if (!args[index].quoted && /^-[A-Za-z]/.test(text)) {
      const colon = /^-([A-Za-z]+):(.+)$/.exec(text);
      if (/^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::\$?true)?$/i.test(text)) {
        recurse = true;
      } else if (/^-(?:wi|wh|wha|what|whati|whatif)(?::\$?true)?$/i.test(text)) {
        whatIf = true;
      } else if (isPowerShellParameter(text, 'path', 'literalpath', 'lp', 'pspath')) {
        if (colon) addTargets(args[index], colon[2]);
        else if (args[index + 1]) addTargets(args[index + 1], args[++index].text);
      } else if (REMOVE_ITEM_VALUE_PARAMETERS.some(name => isPowerShellParameter(text, name)) && !colon) {
        index++;
      }
      continue;
    }
    if (/^\/[sS]$/.test(text)) {
      // cmd's `rd /s` and `del /s` reach this reader through `cmd /c`.
      recurse = true;
      continue;
    }
    if (/^\/[A-Za-z]$/.test(text)) continue;
    addTargets(args[index], text);
  }
  return { recurse, whatIf, targets };
}

// ─── Process termination ────────────────────────────────────────────────────

// Short options of pkill/pgrep (BSD and procps) and killall (BSD and psmisc)
// whose value is the next word or the rest of the bundle.
const PKILL_VALUE_LETTERS = new Set(['d', 'D', 'F', 'g', 'G', 'j', 'M', 'N', 'O', 'P', 'r', 's', 't', 'u', 'U']);
const PKILL_VALUE_LONG = /^--(?:delimiter|pgroup|group|parent|session|terminal|euid|uid|pidfile|runstates|older|ns|nslist|signal|cgroup|env)$/;
const KILLALL_VALUE_LETTERS = new Set(['c', 'j', 'n', 'o', 's', 't', 'u', 'y', 'Z']);
const KILLALL_VALUE_LONG = /^--(?:signal|user|older-than|younger-than|ns|context)$/;
// Options that only pick processes by owner, which select everything the user runs.
const OWNER_LETTERS = new Set(['u', 'U']);
// Value options that change how matches are reported or signalled, not which processes match.
const NOT_SELECTING = {
  pkill: new Set(['d', 'D', 'M', 'N', 'O', 'r', '--delimiter', '--signal', '--ns', '--nslist', '--older', '--runstates']),
  killall: new Set(['n', 'o', 's', 'y', 'Z', '--signal', '--ns', '--older-than', '--younger-than', '--context']),
};
const SIGNAL_WORD = /^-(?:\d+|(?:SIG)?[A-Z]{2,}[A-Z0-9+-]*)$/;

const SAFE_KILL = 'stop only the process you started: its recorded PID (kill <pid>), or lsof -ti :PORT for '
  + 'the port your own dev server listens on. If you match by name, put every option before one specific '
  + 'pattern, for example pkill -f -P <your-pid> next-server';

/**
 * Read pkill, pgrep or killall words the way BSD/macOS reads them: options
 * end at the first pattern, so an option-shaped word after it is one more
 * pattern. Linux reads such a word as an option, so the same text means
 * something much narrower there.
 * @param {Array<object>} args
 * @param {boolean} killall
 * @returns {{options: Array<{letter: string, value: string|null}>, patterns: Array<object>, misplaced: object|null}}
 */
function readProcessMatch(args, killall) {
  const valueLetters = killall ? KILLALL_VALUE_LETTERS : PKILL_VALUE_LETTERS;
  const valueLong = killall ? KILLALL_VALUE_LONG : PKILL_VALUE_LONG;
  const options = [];
  const patterns = [];
  let misplaced = null;
  let ended = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    const text = word.text;
    const optionShaped = !word.quoted && text.startsWith('-') && text.length > 1;
    // A redirect's fd number is skipped where it would be a pattern, but an
    // option before it still takes it as its value (`pkill -P 1 >/dev/null`).
    if (word.redirectFd) continue;
    if (ended) {
      // After `--` every platform reads each word as a pattern.
      patterns.push(word);
      continue;
    }
    if (patterns.length) {
      if (optionShaped && !misplaced) misplaced = word;
      patterns.push(word);
      continue;
    }
    if (!optionShaped) {
      patterns.push(word);
      continue;
    }
    if (text === '--') {
      ended = true;
      continue;
    }
    if (SIGNAL_WORD.test(text) && (killall || index === 0)) continue;
    if (text.startsWith('--')) {
      const [long, attached] = text.split(/=(.*)/s);
      const takes = valueLong.test(long);
      const value = takes ? (attached !== undefined ? attached : args[++index]?.text ?? '') : null;
      const letter = { '--parent': 'P', '--uid': 'U', '--euid': 'u', '--user': 'u' }[long] || long;
      options.push({ letter, value });
      continue;
    }
    const letters = text.slice(1);
    for (let at = 0; at < letters.length; at++) {
      const letter = letters[at];
      if (valueLetters.has(letter)) {
        const rest = letters.slice(at + 1);
        options.push({ letter, value: rest || (args[++index]?.text ?? '') });
        break;
      }
      options.push({ letter, value: null });
    }
  }
  return { options, patterns, misplaced };
}

/**
 * Whether a pattern matches almost every process name or command line.
 * @param {object} word - The pattern
 * @param {boolean} exact - The pattern must equal the whole name, so a short name is specific
 * @returns {boolean}
 */
function broadPattern(word, exact) {
  // The value of a variable or substitution is not known here. The tokenizer
  // drops a substitution from the text and marks the word instead.
  if (word.substituted || /\$[\w{(@*#?!-]|`/.test(word.text)) return false;
  const trimmed = word.text.trim();
  // `\w+` holds a letter but names nothing.
  if (!/\p{L}/u.test(trimmed.replace(/\\[A-Za-z]/g, ''))) return true;
  return !exact && trimmed.length < 3;
}

/**
 * Whether kill's own words ask for signal 0, which only checks that a process
 * exists.
 * @param {Array<object>} args
 * @returns {boolean}
 */
function killSendsNothing(args) {
  const first = args[0]?.text;
  return first === '-0' || ((first === '-s' || first === '-n') && args[1]?.text === '0');
}

/**
 * The same for pkill and killall. Any other signal in the command wins, so an
 * unclear mix is still checked.
 * @param {Array<object>} args
 * @param {Array<{letter: string, value: string|null}>} options
 * @param {boolean} killall
 * @returns {boolean}
 */
function matchSendsNothing(args, options, killall) {
  if (args.some(word => SIGNAL_WORD.test(word.text) && word.text !== '-0')) return false;
  const named = options.filter(option => option.letter === '--signal' || (killall && option.letter === 's'));
  if (named.some(option => option.value !== '0')) return false;
  return named.length > 0 || args[0]?.text === '-0';
}

/**
 * Whether a process id certainly names one process other than init: a plain
 * number above 1, or the shell's own or last started process.
 * @param {string} pid
 * @returns {boolean}
 */
function specificPid(pid) {
  return /^\$(?:[$!]|BASHPID)$/.test(pid) || (/^\d+$/.test(pid) && Number(pid) > 1);
}

/**
 * Check a pkill, killall, or `pgrep | xargs kill` command.
 * @returns {object|null}
 */
function checkProcessMatch(name, args, source) {
  const killall = name === 'killall';
  const { options, patterns, misplaced } = readProcessMatch(args, killall);
  if (matchSendsNothing(args, options, killall)) return null;
  if (misplaced) {
    const first = patterns[0].text;
    return block('process-kill-misplaced-option',
      `It puts the option '${misplaced.text}' after the pattern '${first}'. macOS and BSD ${name} stop reading options at the first pattern, so '${misplaced.text}' and every word after it become more patterns, which can match unrelated apps and system processes`,
      `${SAFE_KILL}.`, source);
  }
  const init = options.find(option => option.letter === 'P' && String(option.value).split(',').some(pid => /^\s*[-+]?0*[01]\s*$/.test(pid)));
  if (init) {
    return block('process-kill-all', `It signals the children of PID ${init.value.trim()} (init or launchd), which are nearly every app and service running`,
      `${SAFE_KILL}.`, source);
  }
  const has = (...letters) => options.some(option => letters.includes(option.letter));
  // killall reads -v as verbose; pkill and pgrep select what does not match.
  if (!killall && has('v', '--inverse')) {
    return block('process-kill-all', 'It signals every process that does not match the pattern',
      `${SAFE_KILL}.`, source);
  }
  // killall compares whole names unless told to read a regular expression.
  const exact = killall ? !has('m', 'r', '--regexp') : has('x', '--exact');
  // The oldest or newest match is a single process, and -P keeps the match to
  // the children of one parent (init was refused above), whatever the pattern.
  const single = !killall && has('n', 'o', '--newest', '--oldest');
  const parents = killall ? [] : options.filter(option => option.letter === 'P');
  const ofParent = parents.length > 0 && parents.every(option => String(option.value).split(',').every(specificPid));
  for (const pattern of single || ofParent ? [] : patterns) {
    if (broadPattern(pattern, exact)) {
      return block('process-kill-broad-pattern', `It signals every process whose name or command line matches '${pattern.text}', which matches almost every process`,
        `${SAFE_KILL}.`, source);
    }
  }
  const ignored = NOT_SELECTING[killall ? 'killall' : 'pkill'];
  const selectors = options.filter(option => option.value !== null && !ignored.has(option.letter));
  if (!single && !patterns.length && selectors.length && selectors.every(option => OWNER_LETTERS.has(option.letter))) {
    return block('process-kill-all', 'It signals every process of a user, with no pattern to narrow it',
      `${SAFE_KILL}.`, source);
  }
  return null;
}

/**
 * Check `kill` for -1, which signals every process the user may signal, and
 * for 0, which signals the caller's whole process group.
 * @returns {object|null}
 */
function checkKill(words, source) {
  const args = words.filter(word => !word.redirectFd);
  let index = 0;
  const first = args[0]?.text;
  // -l lists signal names and signal 0 only checks that a process exists.
  if (first === '-l' || first === '-L' || killSendsNothing(args)) return null;
  // A signal word is read as one only when a process operand follows it.
  if ((first === '-s' || first === '-n') && args.length > 2) index = 2;
  else if (first && /^-(?:s|n)\S+$|^-(?:\d+|(?:SIG)?[A-Za-z][A-Za-z0-9+-]*)$/.test(first) && args.length > 1 && first !== '--') index = 1;
  if (args[index]?.text === '--') index++;
  const operands = args.slice(index);
  if (operands.some(word => /^\s*-0*1\s*$/.test(word.text))) {
    return block('process-kill-all', 'It signals PID -1, which is every process you may signal, including your apps and desktop',
      `${SAFE_KILL}.`, source);
  }
  // PID 0 (or -0, +0) is the caller's own process group: the shell and every
  // process started alongside it, not one specific process.
  const group = operands.find(word => /^\s*[-+]?0+\s*$/.test(word.text));
  if (group) {
    return block('process-kill-all', `It signals PID ${group.text}, which is your whole process group: this shell, every process started with it, and the agent too when it shares that group`,
      `${SAFE_KILL}.`, source);
  }
  return null;
}

// ─── Rules ──────────────────────────────────────────────────────────────────

function block(rule, what, next, command) {
  return { blocked: true, rule, reason: what, nextStep: next, command };
}

function describe(hit) {
  if (!hit.unguarded) return hit.label;
  return `which becomes '${hit.resolved}' (${hit.label}) when ${hit.unguarded.join(' and ')} is unset or empty`;
}

function targetBlock(rule, verb, word, hit, source) {
  return block(rule, `It ${verb} '${word.text}', ${describe(hit)}`, `${SAFE_DELETE}.`, source);
}

// GNU getopt_long accepts any unambiguous prefix of a long option. For rm
// every prefix from `--r` is `--recursive`; chmod, chown and chgrp also have
// `--reference`, so they need at least `--rec`.
const RM_RECURSIVE_LONG = /^--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?$/;
const PERMISSION_RECURSIVE_LONG = /^--rec(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?$/;

const SAFE_DELETE = 'delete only the folder you mean with a full literal path inside the project or a temp '
  + 'directory (for example ./build or "$(mktemp -d)"), and guard variables as "${DIR:?}"';

/**
 * Check one simple command (and the pipeline that feeds it).
 * @returns {object|null} A block result, or null
 */
function checkCommand(command, previous, context, depth, source) {
  const { words } = command;
  for (const target of command.writes) {
    if (DISK_DEVICE.test(target)) {
      return block('disk-write', `It writes straight to the disk device ${target}, which erases the disk`,
        'write to a regular file instead; disk imaging needs a person at the keyboard.', source);
    }
  }
  if (recordAssignments(words, context)) return null;
  const start = commandIndex(words);
  if (start >= words.length) return null;
  const nameWord = words[start];
  const name = commandName(nameWord.quoted ? nameWord.text : unescapeShellWord(nameWord.text));
  const args = words.slice(start + 1);
  const label = (word) => classifyTarget(word, context);
  const powershell = context.dialect === POWERSHELL;

  if (CD_COMMANDS.has(name)) {
    const target = args.find(word => word.text === '-' || !/^-/.test(word.text));
    context.cwd = resolveDirectory(target, context);
    return null;
  }

  if (name === 'wsl') return checkWsl(args, context, depth, source);

  // Nested shells: read the body in its own syntax. A child process (`bash -c`,
  // `pwsh -c`, `cmd /c`) gets a copy of the state, so its `cd` and assignments
  // never reach the caller; `eval` and `iex` run in the current shell.
  if (POSIX_SHELLS.has(name) || name === 'eval') {
    const body = name === 'eval' ? args.map(word => word.text).join(' ') : executorBody(args);
    // eval runs in this shell; a child shell's cd and variables stay in the child.
    if (body !== null) return checkLine(body, POSIX, name === 'eval' ? context : childContext(context), depth + 1);
    if (name === 'eval' || !shellReadsStdin(args)) return null;
    for (const script of stdinScripts(command, previous)) {
      const result = checkLine(script, POSIX, childContext(context), depth + 1);
      if (result) return result;
    }
    return null;
  }
  if (POWERSHELL_HOSTS.has(name) || name === 'invoke-expression' || name === 'iex') {
    const inline = name === 'invoke-expression' || name === 'iex';
    const body = inline ? args.map(word => word.text).join(' ') : powerShellBody(args);
    if (body !== null) return checkLine(body, POWERSHELL, inline ? context : childContext(context), depth + 1);
    return null;
  }
  if (name === 'cmd') {
    const index = args.findIndex(word => /^\/[cCkK]$/.test(word.text));
    if (index !== -1) return checkLine(args.slice(index + 1).map(word => word.text).join(' '), POWERSHELL, childContext(context), depth + 1);
    return null;
  }

  if (name === 'rm' && !powershell) {
    const { options, operands } = splitOptions(args);
    const recursive = options.some(option => RM_RECURSIVE_LONG.test(option) || /^-[^-]*[rR]/.test(option));
    if (!recursive) return null;
    for (const operand of operands) {
      const hit = label(operand);
      if (hit) return targetBlock(hit.unguarded ? 'rm-unguarded-variable' : 'rm-protected-path', 'recursively deletes', operand, hit, source);
    }
    return null;
  }

  if ((powershell && POWERSHELL_REMOVE.has(name)) || ((name === 'rd' || name === 'rmdir') && !powershell)) {
    const { recurse, whatIf, targets } = readRemoveItem(args);
    if (whatIf) return null;
    const fed = previous && powershell && POWERSHELL_LIST.has(commandName(previous.words[commandIndex(previous.words)]?.text || ''));
    if (fed && targets.length === 0) {
      // `Get-ChildItem C:\ -Recurse | Remove-Item` reaches every file as well.
      const list = readRemoveItem(previous.words.slice(commandIndex(previous.words) + 1));
      for (const word of recurse || list.recurse ? list.targets : []) {
        const hit = label(word) || subexpressionHit(word, context);
        if (hit) return targetBlock(hit.rule || 'remove-item-protected-path', 'recursively deletes everything inside', word, hit, source);
      }
    }
    if (!recurse) return null;
    for (const word of targets) {
      const hit = label(word) || subexpressionHit(word, context);
      if (hit) return targetBlock(hit.rule || 'remove-item-protected-path', 'recursively deletes', word, hit, source);
    }
    return null;
  }

  if (name === 'git') return checkGitClean(args, context, source);

  if (name === 'find') {
    const paths = [];
    let index = 0;
    // Options that come before the paths: -H, -L, -P, -D <debug>, -O<level>.
    for (;;) {
      const text = args[index]?.text;
      if (text === '-D') index += 2;
      else if (text && /^-(?:[HLP]+|O\d*)$/.test(text)) index++;
      else break;
    }
    for (; index < args.length; index++) {
      const text = args[index].text;
      if (text.startsWith('-') || text === '(' || text === '!') break;
      paths.push(args[index]);
    }
    const expression = args.slice(index).map(word => word.text);
    const deletes = expression.includes('-delete') || expression.some((text, at) =>
      /^-(?:exec|execdir|ok|okdir)$/.test(text) && /^(?:rm|unlink|shred)$/.test(commandName(expression[at + 1] || '')));
    if (!deletes) return null;
    for (const word of paths.length ? paths : [{ text: '.' }]) {
      const hit = label(word);
      if (hit) {
        return block('find-delete-protected-path', `It deletes files found under '${word.text}', ${describe(hit)}`,
          'run find inside the project folder you mean, and list the matches without -delete first.', source);
      }
    }
    return null;
  }

  if (!powershell && (name === 'pkill' || name === 'killall')) return checkProcessMatch(name, args, source);
  if (!powershell && name === 'kill') return checkKill(args, source);

  if (name === 'xargs' && previous) {
    if (!powershell) {
      let at = 0;
      while (at < args.length && args[at].text.startsWith('-')) at += wrapperOptionTakesNext('xargs', args[at].text) ? 2 : 1;
      const feeder = previous.words.slice(commandIndex(previous.words));
      const runs = args.slice(at);
      const runsAt = commandIndex(runs);
      const runsName = runs[runsAt];
      if (runsName && commandName(runsName.text) === 'kill' && commandName(feeder[0]?.text || '') === 'pgrep') {
        if (killSendsNothing(runs.slice(runsAt + 1))) return null;
        return checkProcessMatch('pgrep', feeder.slice(1), source);
      }
    }
    const runs = args.find(word => !word.text.startsWith('-'));
    if (runs && commandName(runs.text) === 'rm') {
      const feeder = previous.words.slice(commandIndex(previous.words));
      const feederName = commandName(feeder[0]?.text || '');
      if (feederName === 'find' || feederName === 'ls') {
        const roots = feeder.slice(1).filter(word => !word.text.startsWith('-'));
        for (const word of roots.length ? roots.slice(0, feederName === 'find' ? undefined : 1) : [{ text: '.' }]) {
          const hit = label(word);
          if (hit) {
            return block('find-delete-protected-path', `It deletes files listed from '${word.text}', ${describe(hit)}`,
              'list the files inside the project folder you mean and delete them by name.', source);
          }
        }
      }
    }
    return null;
  }

  if ((name === 'chmod' || name === 'chown' || name === 'chgrp') && !powershell) {
    const { options, operands } = splitOptions(args);
    if (!options.some(option => PERMISSION_RECURSIVE_LONG.test(option) || /^-[^-]*R/.test(option))) return null;
    // `chmod -R '-w' dir` gives the mode as a dash word, so no operand is it.
    const dashMode = name === 'chmod' && options.some(option => /^-[rwxXst]/.test(option));
    for (const word of dashMode ? operands : operands.slice(1)) {
      const hit = label(word);
      if (hit) {
        return block('recursive-permission-protected-path', `It recursively changes ownership or permissions of '${word.text}', ${describe(hit)}`,
          'change only the project or temp folder you mean.', source);
      }
    }
    return null;
  }

  if (/^mkfs(?:\.|$)|^mke2fs$|^wipefs$/.test(name) || name === 'format-volume' || name === 'clear-disk') {
    return block('format-disk', 'It formats or wipes a disk or partition',
      'formatting a disk needs a person at the keyboard; ask the user to run it.', source);
  }

  if (name === 'dd') {
    const target = args.find(word => /^of=/.test(word.text));
    if (target && DISK_DEVICE.test(target.text.slice(3))) {
      return block('disk-write', `It writes straight to the disk device ${target.text.slice(3)}, which erases the disk`,
        'write to a regular file instead; disk imaging needs a person at the keyboard.', source);
    }
  }
  return null;
}

/**
 * A PowerShell `$(...)` changes variables and the location in the current
 * scope, at a point the checker cannot place. A recursive delete whose target
 * depends on something one of them changed cannot be shown safe.
 * @param {{text: string}} word
 * @param {object} context
 * @returns {{label: string, rule: string}|null}
 */
function subexpressionHit(word, context) {
  const changed = context.subexpressionChanges;
  if (!changed || context.dialect !== POWERSHELL) return null;
  const names = [...word.text.matchAll(POWERSHELL_VARIABLE)]
    .map(match => `${match[1] || match[3] || ''}${match[2] || match[4]}`.toLowerCase());
  const variable = names.find(name => changed.vars.has(name) || (name === 'pwd' && changed.cwd));
  const relative = changed.cwd && !names.length && !/^~/.test(word.text)
    && !parseAbsolute(word.text, context.windows);
  if (!variable && !relative) return null;
  const what = variable ? `$${variable}` : 'the current location';
  return {
    rule: 'remove-item-subexpression-changed-target',
    label: `whose target depends on ${what}, which a $(...) subexpression on the same line changes, so it cannot be shown safe`,
  };
}

/**
 * The variables and location a PowerShell `$(...)` changed, compared with
 * the state before it ran.
 * @returns {{vars: Set<string>, cwd: boolean}}
 */
function stateChanges(before, after) {
  const vars = new Set();
  for (const key of new Set([...before.vars.keys(), ...after.vars.keys()])) {
    if (before.vars.get(key) !== after.vars.get(key)) vars.add(key);
  }
  return { vars, cwd: before.cwd !== after.cwd };
}

/**
 * State for a child process or subshell: its own variables and working
 * directory, so changes made there never reach the caller.
 * @param {object} context
 * @returns {object}
 */
function childContext(context) {
  return { ...context, vars: new Map(context.vars) };
}

function executorBody(args) {
  for (let index = 0; index < args.length; index++) {
    const flags = shortFlags(args[index].text);
    if (flags.includes('c')) return args[index + 1] ? args[index + 1].text : null;
    if (!args[index].text.startsWith('-') && !args[index].text.startsWith('+')) return null;
    if (args[index].text === '-o' || args[index].text === '+o') index++;
  }
  return null;
}

/**
 * Whether a POSIX shell started without `-c` reads its script from standard
 * input: it has no script operand, or `-s` makes the operands arguments.
 * @param {Array<object>} args
 * @returns {boolean}
 */
function shellReadsStdin(args) {
  const operands = args.filter(word => !word.redirectFd);
  for (let index = 0; index < operands.length; index++) {
    const text = operands[index].text;
    if (text === '--' || text === '-') {
      const script = operands[index + 1]?.text;
      return script === undefined || script === '/dev/stdin';
    }
    const flags = /^[-+][A-Za-z]+$/.test(text) ? text.slice(1) : '';
    if (flags.includes('s')) return true;
    // `-o pipefail`, `-euo pipefail`, `-O extglob`, `--rcfile f` take the next word.
    if (/[oO]/.test(flags) || text === '--rcfile' || text === '--init-file') {
      index++;
      continue;
    }
    if (!text.startsWith('-') && !text.startsWith('+')) return text === '/dev/stdin';
  }
  return true;
}

// What printf, and echo -e, print for the common escapes.
function printEscapes(text) {
  return text.replace(/\\([ntr\\])/g, (match, letter) => ({ n: '\n', t: '\t', r: '\r', '\\': '\\' })[letter]);
}

/**
 * The scripts a shell reads from standard input that can be known: a heredoc
 * body or here-string on the shell itself, or the literal output of an
 * `echo`, `printf` or `cat <<EOF` that feeds it through a pipe.
 * @returns {string[]}
 */
function stdinScripts(command, previous) {
  if (typeof command.stdin === 'string') return [command.stdin];
  if (!previous) return [];
  const feeder = previous.words.slice(commandIndex(previous.words));
  const feederName = commandName(feeder[0]?.text || '');
  const args = feeder.slice(1);
  if (feederName === 'cat' && typeof previous.stdin === 'string' && args.every(word => word.text === '-')) return [previous.stdin];
  if (feederName === 'echo') {
    let at = 0;
    let escapes = false;
    while (at < args.length && /^-[neE]+$/.test(args[at].text)) {
      if (args[at].text.includes('e')) escapes = true;
      at++;
    }
    const text = args.slice(at).map(word => word.text).join(' ');
    return escapes ? [printEscapes(text)] : [text];
  }
  if (feederName === 'printf') {
    // The format may print every argument or only some, so read each one.
    const texts = args.map(word => printEscapes(word.text));
    return [texts.join(' '), ...texts];
  }
  return [];
}

function powerShellBody(args) {
  const texts = args.map(word => word.text);
  const encoded = findPowerShellEncodedCommand(texts);
  if (encoded) return decodePowerShellEncodedCommand(encoded.value);
  for (let index = 0; index < args.length; index++) {
    const text = texts[index];
    if (/^[-/](?:c|co|com|comm|comma|comman|command)$/i.test(text)) return texts.slice(index + 1).join(' ');
    if (/^[-/](?:f|file)$/i.test(text)) return null;
    if (!/^[-/]/.test(text)) return texts.slice(index).join(' ');
    if (/^[-/](?:ex|executionpolicy|wd|workingdirectory|o|outputformat|i|inputformat|wi|windowstyle|config|configurationname|settingsfile)$/i.test(text)) index++;
  }
  return null;
}

// A command body that can delete or overwrite files. Read as plain text on
// purpose: over-matching only asks for a script file.
const MAY_DELETE = /(?:^|[\s;&|('"`])(?:rm|rmdir|unlink|shred|dd|wipefs|truncate|mkfs(?:\.\w+)?|mke2fs|srm)(?=$|[\s;&|)'"`])|\s-delete\b|\bgit\s+(?:-C\s+\S+\s+)?clean\b|\b(?:chmod|chown|chgrp)\s[^;&|]*-[A-Za-z]*R/;

/**
 * `wsl` hands a command to Linux. An inline `bash -c "..."` there crosses
 * two shells' quoting, and a lost quote lets the Windows side expand `$HOME`
 * or `~` before Linux sees it. An inline body that can delete files is
 * refused in favour of a script file; other inline bodies are read as Linux
 * commands like any other.
 */
function checkWsl(args, context, depth, source) {
  let index = 0;
  let exec = false;
  for (; index < args.length; index++) {
    const text = args[index].text;
    if (text === '--') {
      index++;
      break;
    }
    if (text === '-e' || text === '--exec') {
      exec = true;
      index++;
      break;
    }
    if (/^--unregister$/i.test(text)) {
      return block('wsl-unregister', `It unregisters a WSL distribution, which deletes its whole Linux filesystem`,
        'export a backup first with wsl --export, and ask the user to unregister it themselves.', source);
    }
    if (!text.startsWith('-')) break;
    if (wrapperOptionTakesNext('wsl', text)) index++;
  }
  const rest = args.slice(index);
  if (rest.length === 0) return null;
  const shell = commandName(rest[0].text);
  const body = POSIX_SHELLS.has(shell) ? executorBody(rest.slice(1)) : null;
  const wslContext = { ...context, cwd: null, env: {}, vars: new Map(), homeText: '/home/user' };
  if (body !== null && !MAY_DELETE.test(body)) return checkLine(body, POSIX, wslContext, depth + 1);
  if (body !== null) {
    return block('wsl-inline-shell',
      `It passes an inline '${shell} -c' command into WSL, where quoting can be lost and $HOME or ~ expand to the wrong folder`,
      `write the commands to a script file (with set -euo pipefail and "\${VAR:?}" guards) and run it with: wsl -- ${shell} /path/to/script.sh`,
      source);
  }
  // Without --exec, wsl hands the rest to the Linux default shell as a line.
  const line = exec ? rest.map(word => (/\s/.test(word.text) ? `'${word.text}'` : word.text)).join(' ') : rest.map(word => word.text).join(' ');
  return checkLine(line, POSIX, wslContext, depth + 1);
}

function checkGitClean(args, context, source) {
  let cwd = context.cwd;
  let index = 0;
  for (; index < args.length; index++) {
    const text = args[index].text;
    if (text === '-C' && args[index + 1]) {
      cwd = resolveDirectory(args[++index], { ...context, cwd });
      continue;
    }
    if (text === '-c' || text === '--git-dir' || text === '--work-tree' || text === '--namespace') {
      index++;
      continue;
    }
    if (!text.startsWith('-')) break;
  }
  if (args[index]?.text !== 'clean') return null;
  const flags = new Set();
  for (const word of args.slice(index + 1)) {
    const text = word.text;
    if (text === '--force') flags.add('f');
    else if (/^-[A-Za-z]+$/.test(text)) for (const letter of text.slice(1)) flags.add(letter);
  }
  if (flags.has('n') || !flags.has('f') || !flags.has('d') || !(flags.has('x') || flags.has('X'))) return null;
  const hit = classifyTarget({ text: cwd || '' }, { ...context, cwd: null });
  if (!hit) return null;
  return block('git-clean-protected-path', `It runs git clean -xdf in ${hit.label}, deleting every untracked and ignored file there`,
    'run git clean inside the repository you mean, and preview it with git clean -nxd first.', source);
}

const DELETE_COMMANDS = new Set(['rmdir', 'unlink', 'shred', 'dd', 'wipefs', 'truncate', 'mke2fs', 'srm']);

/**
 * Whether a command, read from its own words, deletes recursively or can
 * destroy files. A shell, eval or xargs body is judged by its text.
 * @param {Array<object>} words
 * @param {string} text
 * @returns {boolean}
 */
function commandMayDestroy(words, text) {
  const start = commandIndex(words);
  if (start >= words.length) return false;
  const nameWord = words[start];
  const name = commandName(nameWord.quoted ? nameWord.text : unescapeShellWord(nameWord.text));
  const args = words.slice(start + 1);
  const options = () => splitOptions(args).options;
  if (name === 'rm') return options().some(option => RM_RECURSIVE_LONG.test(option) || /^-[^-]*[rR]/.test(option));
  if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
    return options().some(option => PERMISSION_RECURSIVE_LONG.test(option) || /^-[^-]*R/.test(option));
  }
  if (DELETE_COMMANDS.has(name) || /^mkfs(?:\.|$)/.test(name)) return true;
  if (name === 'find') return args.some(word => /^-(?:delete|exec|execdir|ok|okdir)$/.test(word.text));
  if (name === 'git') return args.some(word => word.text === 'clean');
  if (POSIX_SHELLS.has(name) || name === 'eval' || name === 'xargs' || name === 'wsl') return MAY_DELETE.test(text);
  return false;
}

/**
 * Whether one of a line's commands is too large to read and can delete
 * recursively. Only that command is judged, so a brace-heavy `touch` next to
 * a plain `rm -f` stays allowed.
 * @param {{command: string, dialect: string, subCommands?: string[]}} entry
 * @returns {boolean}
 */
function uninspectableDelete(entry) {
  const commands = Array.isArray(entry.subCommands) && entry.subCommands.length ? entry.subCommands : [entry.command];
  return commands.some((command) => {
    const { tokens, tooDeep, tooMany } = tokenizeShell(command, entry.dialect === POWERSHELL);
    if (!tooDeep && !tooMany) return false;
    return splitPipelines(tokens, entry.dialect).some(pipeline => Array.isArray(pipeline)
      && pipeline.some(simple => commandMayDestroy(simple.words, command)));
  });
}

/**
 * Check the commands of one tokenized line in order, updating `state` as
 * they change variables and the working directory.
 * @returns {object|null}
 */
function checkPipelines(tokens, dialect, state, depth, source) {
  const scopes = [];
  for (const pipeline of splitPipelines(tokens, dialect)) {
    if (pipeline.scope === '(') {
      scopes.push({ vars: new Map(state.vars), cwd: state.cwd });
      continue;
    }
    if (pipeline.scope === ')') {
      const saved = scopes.pop();
      if (saved) {
        // The map is shared with the caller's context, so refill it in place.
        state.vars.clear();
        for (const [key, value] of saved.vars) state.vars.set(key, value);
        state.cwd = saved.cwd;
      }
      continue;
    }
    // Each part of a POSIX pipeline runs in its own subshell.
    const isolated = dialect !== POWERSHELL && pipeline.length > 1;
    let previous = null;
    for (const command of pipeline) {
      const result = checkCommand(command, previous, isolated ? childContext(state) : state, depth, source);
      if (result) return result;
      previous = command;
    }
  }
  return null;
}

/**
 * Check one command line in a dialect.
 * @returns {object|null}
 */
function checkLine(line, dialect, context, depth) {
  if (typeof line !== 'string' || !line.trim() || depth > MAX_DEPTH) return null;
  const lines = [];
  collectCommandLines(line, dialect, lines, 0);
  for (const entry of lines) {
    if (entry.uninspectable) continue;
    const lineContext = { ...context, dialect: entry.dialect };
    // A PowerShell subexpression of one variable, "$($env:USERPROFILE)", is that variable.
    const text = entry.dialect === POWERSHELL
      ? entry.command.replace(/\$\(\s*(\$(?:env:)?[A-Za-z_]\w*)\s*\)/gi, '$1')
      : entry.command;
    const { tokens, substitutions, tooDeep, tooMany } = tokenizeShell(text, entry.dialect === POWERSHELL);
    if ((tooDeep || tooMany) && uninspectableDelete(entry)) {
      return block('uninspectable-delete',
        'It can delete files, and its nesting or brace expansion is too large for the guard to read every word it expands to',
        `split it into simpler commands with literal paths, or ${SAFE_DELETE}.`, entry.command);
    }
    if ((tooDeep || tooMany) && Array.isArray(entry.subCommands) && entry.subCommands.length > 1) {
      // The expansion budget is shared by the whole line, so words after the
      // large command lose their brace alternatives. Also read each command
      // alone, in order, on a copy of the state, to recover them; the whole
      // line is still read below for pipes, subshells, cd and assignments.
      const recovery = childContext(lineContext);
      for (const subCommand of entry.subCommands) {
        const result = checkLine(subCommand, entry.dialect, recovery, depth + 1);
        if (result) return result;
      }
    }
    // A POSIX `$(...)` runs in a subshell. A PowerShell `$(...)` runs in the
    // current scope, so its assignments and location changes persist; the
    // tokenizer does not say which command owns it, so the commands are
    // checked both before and after its effects, and either may block.
    const shared = entry.dialect === POWERSHELL && substitutions.length > 0;
    const before = shared ? childContext(lineContext) : null;
    for (const substitution of substitutions) {
      const scope = entry.dialect === POWERSHELL ? lineContext : childContext(lineContext);
      const nested = checkLine(substitution, entry.dialect, scope, depth + 1);
      if (nested) return nested;
    }
    if (before) {
      const changes = stateChanges(before, lineContext);
      if (changes.vars.size || changes.cwd) {
        before.subexpressionChanges = changes;
        lineContext.subexpressionChanges = changes;
      }
      const result = checkPipelines(tokens, entry.dialect, before, depth, entry.command);
      if (result) return result;
    }
    const result = checkPipelines(tokens, entry.dialect, lineContext, depth, entry.command);
    if (result) return result;
    context.cwd = lineContext.cwd;
  }
  return null;
}

/**
 * Check a Bash or PowerShell tool command.
 * @param {object} input
 * @param {string} input.toolName - 'Bash', 'PowerShell', ...
 * @param {string} input.command
 * @param {string} [input.cwd] - Working directory the command starts in
 * @param {string[]} [input.homes] - Home directories of the user
 * @param {Object<string, string>} [input.env] - Environment the command runs with
 * @returns {{blocked: boolean, rule?: string, reason?: string, nextStep?: string, command?: string, bypass?: string}}
 */
function checkDestructiveCommand({ toolName, command, cwd, homes = [], env = {} }) {
  if (typeof command !== 'string' || !command.trim()) return { blocked: false };
  const windows = [...homes, cwd || ''].some(path => /^[A-Za-z]:/.test(path));
  const parsedHomes = homes.map(home => parseAbsolute(home, windows)).filter(Boolean);
  const homeText = homes.find(home => parseAbsolute(home, windows)) || '/home/user';
  const dialect = toolName === 'PowerShell' ? POWERSHELL : POSIX;
  const context = { dialect, cwd: cwd || null, homes: parsedHomes, homeText, env, vars: new Map(), windows };
  const result = checkLine(command, dialect, context, 0);
  if (!result) return { blocked: false };
  return { ...result, bypass: BYPASS };
}

/**
 * The message the agent sees when a command is blocked.
 * @param {object} result - A blocked checkDestructiveCommand result
 * @returns {string}
 */
function formatBlockMessage(result) {
  const shown = result.command && result.command.length > 200 ? `${result.command.slice(0, 197)}...` : result.command;
  return [
    `BLOCKED: ${result.reason}.`,
    `  Command: ${shown}`,
    `  Rule:    destructive-command-guard/${result.rule}`,
    `  Next:    ${result.nextStep}`,
    `  ${result.bypass}`,
  ].join('\n');
}

module.exports = {
  checkDestructiveCommand,
  formatBlockMessage,
  // Exported for tests.
  classifyTarget,
  parseAbsolute,
  protectedLabel,
};
