/**
 * event-schema.cjs - Redacted event contract for the agent behavior linter.
 *
 * PRIVACY INVARIANT, enforced by `__tests__/agent-behavior-linter-schema.test.cjs`:
 * a record produced here never carries file content, tool output text, prompt
 * text, or an absolute path outside the project root. Callers persist these
 * records, so anything this module keeps is something the store keeps.
 *
 * Concretely:
 *   - a path inside `cwd` is stored relative to `cwd`; a path outside it is
 *     stored as a truncated digest plus its extension;
 *   - a command is stored as a digest plus its executable class and an argument
 *     shape count, never as text;
 *   - output is stored as a byte length; a failure is stored as a digest of its
 *     first normalized stderr line.
 *
 * @module agent-behavior-linter/event-schema
 */

'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

// `scout-block` owns this project's vocabulary for "too broad", and this module
// borrows it rather than inventing a second one. The require is deliberately
// unguarded and at module scope: a swallowed resolution failure would make
// every search classify as narrow, which reads as a clean session instead of a
// broken classifier. `lib/scout-checker.cjs` reaches the same file by the same
// relative shape, so both resolve wherever the composed kit is installed.
const broadPatternDetector = require('../../scout-block/broad-pattern-detector.cjs');

// State written by version 1 may hold command text, so it is read as empty.
const SCHEMA_VERSION = 2;
const DIGEST_CHARS = 16;
const MAX_CLASS_CHARS = 32;
const MAX_EXTENSION_CHARS = 12;

// Commands whose failure can legitimately differ between two identical runs, so
// a repeat is not evidence of a deterministic retry.
const NONDETERMINISTIC_COMMAND_CLASSES = new Set([
  'curl', 'wget', 'gh', 'git', 'ssh', 'scp', 'rsync', 'docker', 'podman',
  'kubectl', 'helm', 'terraform', 'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv',
  'cargo', 'go', 'brew', 'apt', 'apt-get', 'nc', 'ping', 'dig', 'aws', 'gcloud'
]);

// The mixed classes above are only nondeterministic for the subcommands that
// reach the network; `go test` or `npm run build` are as reproducible as any
// local command. Keeping this per class avoids conflating `gh run` (network)
// with `npm run` (local).
const NETWORK_SUBCOMMANDS_BY_CLASS = Object.freeze({
  git: new Set(['fetch', 'pull', 'push', 'clone', 'remote', 'submodule', 'ls-remote']),
  gh: null, // every `gh` subcommand is an API call
  go: new Set(['mod', 'get', 'download', 'install']),
  cargo: new Set(['fetch', 'publish', 'install', 'update', 'add']),
  npm: new Set(['install', 'i', 'ci', 'publish', 'audit', 'outdated', 'update', 'add', 'login']),
  pnpm: new Set(['install', 'i', 'add', 'update', 'publish', 'audit', 'outdated', 'fetch']),
  yarn: new Set(['install', 'add', 'upgrade', 'publish', 'audit']),
  bun: new Set(['install', 'add', 'update', 'publish']),
  pip: new Set(['install', 'download', 'uninstall']),
  uv: new Set(['pip', 'sync', 'add', 'lock']),
  docker: new Set(['pull', 'push', 'build', 'login']),
  podman: new Set(['pull', 'push', 'build', 'login']),
  brew: null,
  apt: null,
  'apt-get': null,
  aws: null,
  gcloud: null,
  kubectl: null,
  helm: null,
  terraform: null
});

const SEARCH_COMMAND_CLASSES = new Set(['grep', 'rg', 'ripgrep', 'find', 'fd', 'fdfind', 'ag', 'ack']);

// Names that may be stored for a command that had an assignment in front of it.
const KNOWN_COMMAND_CLASSES = new Set([
  ...NONDETERMINISTIC_COMMAND_CLASSES, ...SEARCH_COMMAND_CLASSES,
  'ak', 'awk', 'bash', 'biome', 'cat', 'cd', 'cmake', 'cp', 'deno', 'dotnet', 'echo', 'env',
  'eslint', 'export', 'golangci-lint', 'gradle', 'head', 'java', 'javac', 'jest', 'ls', 'make',
  'mkdir', 'mv', 'mvn', 'ninja', 'node', 'nohup', 'npx', 'perl', 'playwright', 'pnpx',
  'prettier', 'printf', 'pytest', 'python', 'python3', 'rm', 'ruby', 'rustc', 'sed', 'sh',
  'sort', 'sudo', 'swift', 'tail', 'time', 'timeout', 'tsc', 'tsx', 'turbo', 'vite', 'vitest',
  'wc', 'wrangler'
]);

// Commands that run other text, so their own name says nothing about whether a
// rerun could differ.
const OPAQUE_COMMAND_CLASSES = new Set([
  'bash', 'case', 'do', 'elif', 'else', 'eval', 'for', 'if', 'sh', 'source', 'then', 'until', 'while', 'xargs', 'zsh', '.'
]);

const SEARCH_TOOL_NAMES = new Set(['Grep', 'Glob']);
const READ_TOOL_NAMES = new Set(['Read', 'NotebookRead']);
const MUTATION_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// Verification that sweeps the whole repository rather than the changed scope.
const FULL_SUITE_PATTERNS = [
  /\bgo\s+test\s+\.\/\.\.\./,
  /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test\s*$/,
  /\bturbo\s+run\s+test\s*$/,
  /\bvitest\s+run\s*$/,
  /\bPREFLIGHT_DEPTH=ci\b/,
  /\bpreflight\.sh\s*$/
];

// Paths whose mutation is documentation or planning output rather than code.
const DOCUMENTATION_PATH_PATTERN = /^(?:docs|plans)\//;
const DOCUMENTATION_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst']);

function digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, DIGEST_CHARS);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Split a command into shell words without evaluating it. Quotes, escapes,
 * substitutions and array literals keep their spaces inside one word, so part
 * of a quoted value is never mistaken for a command name or an operand. An
 * unterminated quote runs to the end of the text. Unquoted `;`, `&`, `|` and
 * newlines are words of their own, marked `separator`; comments are dropped.
 * This is not a full shell parser (a heredoc inside a substitution can still
 * end it early), so nothing it returns is stored without a further check.
 *
 * @returns {Array<{value: string, start: number, separator: boolean}>} `value`
 *   has the outer quotes and escapes removed.
 */
function shellWords(command) {
  const words = [];
  const closers = [];
  let word = null;
  const append = (index, text) => {
    if (!word) word = { value: '', start: index, separator: false };
    word.value += text;
  };
  const flush = () => {
    if (word) words.push(word);
    word = null;
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    const next = command[index + 1] || '';
    const inside = closers[closers.length - 1];
    const nested = closers.length > 0;

    if (inside === 'ansi') {
      // `$'...'`: a backslash escapes, including the quote itself.
      if (char === '\\') {
        append(index, next);
        index += 1;
      } else if (char === "'") {
        closers.pop();
      } else {
        append(index, char);
      }
    } else if (inside === "'") {
      if (char === "'") closers.pop();
      append(index, char === "'" && closers.length === 0 ? '' : char);
    } else if (char === '\\') {
      // A backslash before a newline continues the line.
      if (next !== '\n') append(index, nested ? char + next : next);
      index += 1;
    } else if (char === inside) {
      closers.pop();
      append(index, (char === '"' || char === '`') && closers.length === 0 ? '' : char);
    } else if (char === '$' && (next === '(' || next === '{')) {
      closers.push(next === '(' ? ')' : '}');
      append(index, char + next);
      index += 1;
    } else if (char === '$' && next === "'" && inside !== '"') {
      append(index, '');
      closers.push('ansi');
      index += 1;
    } else if (char === '#' && !nested && !word) {
      const end = command.indexOf('\n', index);
      index = (end === -1 ? command.length : end) - 1;
    } else if (char === '`' || (inside !== '"' && (char === '"' || char === "'"))) {
      append(index, nested ? char : '');
      closers.push(char);
    } else if (char === '(' && (inside === ')' || (!nested && command[index - 1] === '='))) {
      closers.push(')');
      append(index, char);
    } else if (!nested && /[\s;&|]/.test(char)) {
      // `2>&1` and `&>file` are redirections, not command separators.
      if (char === '&' && (next === '>' || /[<>]/.test(command[index - 1] || ''))) {
        append(index, char);
        continue;
      }
      flush();
      if (/[;&|\n]/.test(char)) words.push({ value: char, start: index, separator: true });
    } else {
      append(index, char);
    }
  }
  flush();
  return words;
}

const ASSIGNMENT_PATTERN = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;
// Commands that run another command, with the flags whose value is the next
// word and the operands that come before the command they run.
const COMMAND_WRAPPERS = {
  sudo: { short: 'CDRTUghprtu', long: ['chdir', 'group', 'host', 'prompt', 'role', 'type', 'user'] },
  env: { short: 'CSu', long: ['chdir', 'split-string', 'unset'] },
  nice: { short: 'n', long: ['adjustment'] },
  nohup: { short: '', long: [] },
  time: { short: 'fo', long: ['format', 'output'] },
  timeout: { short: 'ks', long: ['kill-after', 'signal'], operands: 1 }
};

// Index of the word after a wrapper's own flags and operands.
function skipWrapperArguments(words, start, wrapper) {
  let index = start;
  while (index < words.length && words[index].value.startsWith('-')) {
    const token = words[index].value;
    index += 1;
    if (token === '--') break;
    if (token.startsWith('--')) {
      if (wrapper.long.includes(token.slice(2))) index += 1;
    } else {
      // Only a value flag that ends its cluster takes the next word: in
      // `-uroot` the value is attached.
      const at = [...token.slice(1)].findIndex(letter => wrapper.short.includes(letter));
      if (at !== -1 && at === token.length - 2) index += 1;
    }
  }
  return index + (wrapper.operands || 0);
}

/**
 * Find the command behind environment assignments and wrappers.
 *
 * @returns {{stripped: string, guarded: boolean}} `guarded` is set when an
 *   assignment or a wrapper flag preceded the command, where a mis-split value
 *   could stand in the command position.
 */
function parseCommand(command) {
  const nothing = { stripped: '', guarded: false };
  if (!isNonEmptyString(command)) return nothing;
  const trimmed = command.trim();
  const words = shellWords(trimmed);
  let index = 0;
  let guarded = false;
  // A wrapper takes `NAME=value` however it was quoted; the shell does not.
  const skipAssignments = unquoted => {
    while (index < words.length) {
      const word = words[index];
      if (!word.separator) {
        if (!ASSIGNMENT_PATTERN.test(unquoted ? word.value : trimmed.slice(word.start))) break;
        guarded = true;
      }
      index += 1;
    }
  };
  skipAssignments(false);
  while (index < words.length && Object.hasOwn(COMMAND_WRAPPERS, words[index].value)) {
    const next = skipWrapperArguments(words, index + 1, COMMAND_WRAPPERS[words[index].value]);
    const wrapped = words.slice(index + 1, next);
    const end = words.findIndex((word, at) => at >= next
      && !(word.separator || ASSIGNMENT_PATTERN.test(word.value)));
    // A wrapper with nothing left to run is itself the command.
    if (end === -1 || words.slice(index + 1, end).some(word => word.separator)) break;
    if (wrapped.length > 0) guarded = true;
    index = next;
    skipAssignments(true);
  }
  if (index >= words.length) return { stripped: '', guarded };
  return { stripped: trimmed.slice(words[index].start).trim(), guarded };
}

/**
 * Strip environment assignments and command wrappers, matching the intent of
 * `lib/scout-checker.cjs` so both surfaces agree on what "the same command"
 * means. A command that only assigns variables strips to nothing.
 */
function stripCommandPrefix(command) {
  return parseCommand(command).stripped;
}

/**
 * The name to store for an executable. The whole word has to look like a
 * program path before its last segment is taken: a slash inside an assignment
 * or a substitution would otherwise hand part of a value to `basename`. Where a
 * value could have been mis-split into the command position, only a well-known
 * name is kept.
 */
function executableClass(word, guarded = false) {
  if (/[=$`(){}<>'"\s]/.test(word || '')) return 'other';
  const name = path.basename(word || '').replace(/\.(?:exe|cmd|sh)$/i, '');
  if (!/^[\w.+[\]-]+$/.test(name) || (guarded && !KNOWN_COMMAND_CLASSES.has(name))) return 'other';
  return name.slice(0, MAX_CLASS_CHARS);
}

/**
 * Reduce a path to something safe to persist.
 *
 * @returns {{path: string, inside: boolean}|null}
 */
function relativizeProjectPath(target, cwd) {
  if (!isNonEmptyString(target)) return null;
  if (!isNonEmptyString(cwd)) return null;

  let absolute;
  try {
    absolute = path.isAbsolute(target) ? path.normalize(target) : path.resolve(cwd, target);
  } catch {
    return null;
  }

  const root = path.normalize(cwd);
  const relative = path.relative(root, absolute);
  // `path.relative` returns '' for the project root itself, which is inside.
  const inside = !relative.startsWith('..') && !path.isAbsolute(relative);

  if (inside) {
    return { path: relative === '' ? '.' : relative.split(path.sep).join('/'), inside: true };
  }

  const extension = path.extname(absolute).slice(0, MAX_EXTENSION_CHARS);
  return { path: `external:${digest(absolute)}${extension}`, inside: false };
}

/**
 * Reduce a shell command to a digest plus a coarse shape. No command text
 * survives this function.
 *
 * @returns {{hash: string, class: string, argShape: {flags: number, positionals: number}}|null}
 */
function commandFingerprint(command) {
  const { stripped, guarded } = parseCommand(command);
  if (stripped === '') return null;

  const tokens = shellWords(stripped).map(word => word.value);
  let flags = 0;
  let positionals = 0;
  for (const token of tokens.slice(1)) {
    if (token.startsWith('-')) flags += 1;
    else positionals += 1;
  }

  return {
    hash: digest(stripped),
    class: executableClass(tokens[0], guarded),
    argShape: { flags, positionals }
  };
}

/**
 * Collapse a failure message to a digest of its first meaningful line, with
 * volatile numbers normalized so the same deterministic failure hashes
 * identically across attempts.
 */
function errorSignature(text) {
  if (!isNonEmptyString(text)) return null;
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(line => line !== '');
  if (!firstLine) return null;
  const normalized = firstLine
    .replace(/0x[0-9a-f]+/gi, '0xN')
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|m)?\b/g, 'N')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return digest(normalized);
}

/**
 * Whether a failed command could plausibly succeed on an identical rerun. Every
 * command in the line is judged, since any of them may be the one that failed,
 * and one that cannot be read counts as nondeterministic.
 */
function isNondeterministicCommand(fingerprint, command) {
  if (!fingerprint) return true;
  // A substitution runs a command this does not look into.
  if (/\$\(|`|[<>]\(/.test(command)) return true;

  const words = shellWords(command);
  let start = 0;
  for (let index = 0; index <= words.length; index += 1) {
    if (index < words.length && !words[index].separator) continue;
    if (index > start) {
      const end = index < words.length ? words[index].start : command.length;
      if (isNondeterministicSegment(command.slice(words[start].start, end))) return true;
    }
    start = index + 1;
  }
  return false;
}

function isNondeterministicSegment(segment) {
  const tokens = shellWords(stripCommandPrefix(segment)).map(word => word.value);
  if (tokens.length === 0) return false;
  const name = executableClass(tokens[0]);
  if (name === 'other' || OPAQUE_COMMAND_CLASSES.has(name)) return true;
  if (!NONDETERMINISTIC_COMMAND_CLASSES.has(name)) return false;

  // For the mixed classes, only the network subcommands are nondeterministic.
  const networkSubcommands = NETWORK_SUBCOMMANDS_BY_CLASS[name];
  // The whole class reaches the network, or it is listed without a breakdown.
  if (!networkSubcommands) return true;
  const subcommand = (tokens[1] || '').toLowerCase();
  // A bare `npm`/`git` invocation carries no subcommand to judge; stay safe.
  return subcommand === '' || subcommand.startsWith('-') || networkSubcommands.has(subcommand);
}

function isFullSuiteCommand(command) {
  const stripped = stripCommandPrefix(command);
  if (stripped === '') return false;
  return FULL_SUITE_PATTERNS.some(pattern => pattern.test(stripped));
}

function isDocumentationPath(relativePath) {
  if (!isNonEmptyString(relativePath)) return false;
  if (relativePath.startsWith('external:')) return false;
  if (DOCUMENTATION_PATH_PATTERN.test(relativePath)) return true;
  return DOCUMENTATION_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

// Flags whose value may be the next word, per search tool. A missed one would
// let its value, and so the pattern after it, be read as an operand.
const GREP_VALUE_FLAGS = {
  short: 'ABCDdefm',
  long: ['after-context', 'before-context', 'binary-files', 'context', 'devices', 'directories',
    'exclude', 'exclude-dir', 'exclude-from', 'file', 'include', 'label', 'max-count', 'regexp']
};
const RIPGREP_VALUE_FLAGS = {
  short: 'ABCEMTdefgjmrt',
  long: ['after-context', 'before-context', 'color', 'colors', 'context', 'context-separator',
    'encoding', 'engine', 'file', 'glob', 'iglob', 'ignore-file', 'max-columns', 'max-count',
    'max-depth', 'max-filesize', 'path-separator', 'pre', 'pre-glob', 'regexp', 'replace',
    'sort', 'sortr', 'threads', 'type', 'type-add', 'type-clear', 'type-not']
};
const AG_VALUE_FLAGS = {
  short: 'ABCGgm',
  long: ['after', 'before', 'context', 'depth', 'file-search-regex', 'ignore', 'ignore-dir',
    'max-count', 'path-to-ignore']
};
const FD_VALUE_FLAGS = {
  short: 'ESdejt',
  long: ['base-directory', 'changed-before', 'changed-within', 'exclude', 'extension',
    'ignore-file', 'max-depth', 'max-results', 'min-depth', 'owner', 'search-path', 'size',
    'threads', 'type']
};
// Flags known to take no value. Any flag in neither list may or may not own the
// next word, so the search root of such a command is treated as unknown.
const GREP_SWITCHES = {
  short: 'EFGHILPRTUVZabchilnoqrsvwxz0123456789',
  long: ['basic-regexp', 'byte-offset', 'color', 'colour', 'count', 'dereference-recursive',
    'extended-regexp', 'files-with-matches', 'files-without-match', 'fixed-strings',
    'ignore-case', 'initial-tab', 'invert-match', 'line-buffered', 'line-number', 'line-regexp',
    'no-filename', 'no-ignore-case', 'no-messages', 'null', 'null-data', 'only-matching',
    'perl-regexp', 'quiet', 'recursive', 'silent', 'text', 'with-filename', 'word-regexp']
};
const RIPGREP_SWITCHES = {
  short: 'FHILNPSUabchilnopqsuvwxz0.',
  long: ['case-sensitive', 'column', 'count', 'count-matches', 'files', 'files-with-matches',
    'files-without-match', 'fixed-strings', 'follow', 'heading', 'hidden', 'ignore-case',
    'invert-match', 'json', 'line-number', 'line-regexp', 'multiline', 'multiline-dotall',
    'no-filename', 'no-heading', 'no-ignore', 'no-ignore-vcs', 'no-line-number', 'no-messages',
    'null', 'only-matching', 'pcre2', 'pretty', 'quiet', 'search-zip', 'smart-case', 'stats',
    'text', 'trim', 'unrestricted', 'vimgrep', 'with-filename', 'word-regexp']
};
const AG_SWITCHES = {
  short: 'FHLQSUacfilnosuvw0',
  long: ['case-sensitive', 'column', 'count', 'files-with-matches', 'hidden', 'ignore-case',
    'invert-match', 'literal', 'nocolor', 'nogroup', 'numbers', 'smart-case', 'word-regexp']
};
const FD_SWITCHES = {
  short: 'FHILagilpqsu0',
  long: ['absolute-path', 'case-sensitive', 'fixed-strings', 'follow', 'full-path', 'glob',
    'hidden', 'ignore-case', 'list-details', 'no-ignore']
};
const SWITCHES_BY_CLASS = {
  grep: GREP_SWITCHES,
  rg: RIPGREP_SWITCHES,
  ripgrep: RIPGREP_SWITCHES,
  ag: AG_SWITCHES,
  ack: AG_SWITCHES,
  fd: FD_SWITCHES,
  fdfind: FD_SWITCHES
};
const VALUE_FLAGS_BY_CLASS = {
  grep: GREP_VALUE_FLAGS,
  rg: RIPGREP_VALUE_FLAGS,
  ripgrep: RIPGREP_VALUE_FLAGS,
  ag: AG_VALUE_FLAGS,
  ack: AG_VALUE_FLAGS,
  fd: FD_VALUE_FLAGS,
  fdfind: FD_VALUE_FLAGS
};

/**
 * Separate a search command's arguments into operands and what its flags say.
 */
function parseSearchArguments(executable, args) {
  const valueFlags = VALUE_FLAGS_BY_CLASS[executable];
  const switches = SWITCHES_BY_CLASS[executable];
  let unknownFlag = false;
  // `-e`/`-f` name the pattern for the greps; `fd -e` is a file extension.
  const takesPatternFlag = valueFlags === GREP_VALUE_FLAGS || valueFlags === RIPGREP_VALUE_FLAGS;
  const operands = [];
  let patternFlag = false;
  let recursive = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      operands.push(token);
    } else if (token.startsWith('--')) {
      const name = token.slice(2).split('=')[0];
      if (name === 'recursive' || name === 'dereference-recursive') recursive = true;
      if (takesPatternFlag && (name === 'regexp' || name === 'file')) patternFlag = true;
      const takesValue = valueFlags.long.includes(name);
      if (!takesValue && !switches.long.includes(name)) unknownFlag = true;
      if (takesValue && !token.includes('=')) index += 1;
    } else {
      // A cluster such as `-rnA 3` or `-eTERM`: the first letter that takes a
      // value owns the rest of the word, or else the next word.
      for (let at = 1; at < token.length; at += 1) {
        const letter = token[at];
        if (letter === 'r' || letter === 'R') recursive = true;
        if (!valueFlags.short.includes(letter)) {
          if (!switches.short.includes(letter)) unknownFlag = true;
          continue;
        }
        if (takesPatternFlag && (letter === 'e' || letter === 'f')) patternFlag = true;
        if (at === token.length - 1) index += 1;
        break;
      }
    }
  }
  return { operands, patternFlag, recursive, unknownFlag };
}

/**
 * The starting points of a `find` command: the words before its expression.
 * Everything after that is a test or an action, never a place searched.
 */
function findStartingPoint(args) {
  let index = 0;
  while (/^-(?:[HLP]|O\d*)$/.test(args[index] || '')) index += 1;
  const word = args[index];
  return word && !/^[-(!]/.test(word) ? word : '.';
}

/**
 * Extract the search pattern and root from a shell search command, shaped for
 * `scout-block/broad-pattern-detector.cjs` so both surfaces classify breadth
 * with one vocabulary.
 *
 * @returns {{pattern: string, path: string}|null}
 */
function searchInputFromCommand(command) {
  const stripped = stripCommandPrefix(command);
  if (stripped === '') return null;
  // Operands end where this command does: a redirection or the next command
  // in the line is not something that was searched.
  const words = shellWords(stripped);
  const end = words.findIndex(word => word.separator || /^\d*[<>&]/.test(word.value));
  const tokens = words.slice(0, end === -1 ? words.length : end).map(word => word.value);
  const executable = path.basename(tokens[0] || '');
  if (!SEARCH_COMMAND_CLASSES.has(executable)) return null;

  const args = tokens.slice(1);
  if (args.length === 0) return null;

  // `find <root> -name <pattern>` puts the root first. `fd` and the greps take
  // the pattern first, unless a flag supplied it, and the root last.
  if (executable === 'find') {
    const root = findStartingPoint(args);
    return { searchInput: { pattern: root, path: root }, recursive: true };
  }
  const parsed = parseSearchArguments(executable, args);
  const { operands, patternFlag, recursive: recursiveFlag } = parsed;
  if (operands.length === 0 && !patternFlag) return null;

  const pattern = patternFlag ? '*' : operands[0];
  const paths = patternFlag ? operands : operands.slice(1);
  const searchPath = paths.length > 0 ? paths[paths.length - 1] : '.';

  if (!isNonEmptyString(pattern)) return null;
  // `grep` walks a tree only when asked; the others do it by default.
  const recursive = executable === 'grep' ? recursiveFlag : true;
  return { searchInput: { pattern, path: searchPath }, recursive, unknownFlag: parsed.unknownFlag };
}

/**
 * The root to store for a shell search. Anything read out of a command line may
 * be a mis-read pattern or substitution, so only the plain name of something
 * that exists inside the project is kept as text. A path that is merely absent
 * or outside the project is kept as a digest, so two roots stay distinct.
 */
function storableSearchRoot({ searchInput, unknownFlag }, cwd) {
  if (unknownFlag || /[$`(<>=\s]/.test(searchInput.path)) return '.';
  const resolved = relativizeProjectPath(searchInput.path, cwd);
  if (!resolved) return '.';
  const absolute = path.resolve(cwd, searchInput.path);
  if (resolved.path === '.') return '.';
  if (!resolved.inside) return `external:${digest(absolute)}`;
  return defaultStatPath(absolute) ? resolved.path : `unresolved:${digest(absolute)}`;
}

/**
 * Classify one search as tree-wide or narrow, while the raw pattern is still in
 * hand. Only the verdict is stored: a search pattern is agent-authored text and
 * can itself contain a secret, so it must not outlive this function.
 *
 * `scout-block` already owns this project's vocabulary for "too broad", and the
 * two search shapes are judged by the part of it that covers them. A `Glob`
 * pattern carries its own breadth, which is what `detectBroadPatternIssue` was
 * written for. A recursive text search is broad because of where it was rooted,
 * which is what `isHighLevelPath` decides; its pattern says nothing about
 * breadth, so judging it by `detectBroadPatternIssue` would never fire.
 *
 * @returns {boolean}
 */
function classifySearchBreadth({ tool, searchInput, recursive }) {
  if (!searchInput || typeof searchInput !== 'object') return false;
  if (tool === 'Glob') {
    return broadPatternDetector.detectBroadPatternIssue(searchInput).blocked === true;
  }
  if (recursive !== true) return false;
  return broadPatternDetector.isHighLevelPath(searchInput.path) === true;
}

// Codex reports file edits as `apply_patch`, with the patch envelope in
// `command`. Only its header lines name files; the rest is file content.
const PATCH_HEADER_PATTERN = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;

function patchTargets(patch, cwd) {
  if (!isNonEmptyString(patch)) return [];
  const targets = new Map();
  for (const line of patch.split(/\r?\n/)) {
    const header = PATCH_HEADER_PATTERN.exec(line);
    const resolved = header && relativizeProjectPath(header[1].trimEnd(), cwd);
    if (!resolved) continue;
    targets.set(resolved.path, {
      path: resolved.path,
      inside: resolved.inside,
      documentation: isDocumentationPath(resolved.path)
    });
  }
  return [...targets.values()];
}

function readRange(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return 'full';
  const offset = Number.isFinite(toolInput.offset) ? toolInput.offset : null;
  const limit = Number.isFinite(toolInput.limit) ? toolInput.limit : null;
  if (offset === null && limit === null) return 'full';
  return `${offset === null ? 0 : offset}:${limit === null ? 0 : limit}`;
}

function responseText(toolResponse) {
  if (typeof toolResponse === 'string') return toolResponse;
  if (!toolResponse || typeof toolResponse !== 'object') return '';
  if (isNonEmptyString(toolResponse.content)) return toolResponse.content;
  if (isNonEmptyString(toolResponse.stdout) || isNonEmptyString(toolResponse.stderr)) {
    return `${toolResponse.stdout || ''}${toolResponse.stderr || ''}`;
  }
  if (isNonEmptyString(toolResponse.output)) return toolResponse.output;
  return '';
}

function responseFailed(toolResponse) {
  if (!toolResponse || typeof toolResponse !== 'object') return false;
  if (toolResponse.is_error === true || toolResponse.isError === true) return true;
  // agy's only failure signal.
  if (isNonEmptyString(toolResponse.error)) return true;
  const code = toolResponse.exit_code ?? toolResponse.exitCode ?? toolResponse.code;
  return Number.isFinite(code) && code !== 0;
}

function failureText(toolResponse) {
  if (!toolResponse || typeof toolResponse !== 'object') return '';
  if (isNonEmptyString(toolResponse.stderr)) return toolResponse.stderr;
  if (isNonEmptyString(toolResponse.error)) return toolResponse.error;
  return responseText(toolResponse);
}

/**
 * Turn a raw hook payload into a redacted event record.
 *
 * Returns `null` for payloads the linter has nothing to learn from, so callers
 * can skip the store write entirely on the hot path.
 *
 * @param {object} payload - Raw hook payload from stdin.
 * @param {object} [options]
 * @param {(target: string) => ({mtimeMs: number, size: number}|null)} [options.statPath]
 *   Injected stat reader; defaults to a guarded `fs.statSync`.
 * @returns {object|null}
 */
function normalizeEvent(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return null;

  const event = isNonEmptyString(payload.hook_event_name) ? payload.hook_event_name : '';
  const cwd = isNonEmptyString(payload.cwd) ? payload.cwd : process.cwd();

  if (event === 'PreCompact') {
    return { version: SCHEMA_VERSION, kind: 'compaction', at: Date.now() };
  }
  // Claude Code and Grok report a failed call on its own event, with the
  // message in `error` and no `tool_response`.
  const failureEvent = event === 'PostToolUseFailure';
  if (event !== 'PostToolUse' && !failureEvent) return null;
  // An interrupted call says nothing about whether a rerun would fail.
  if (failureEvent && payload.is_interrupt === true) return null;

  const toolName = isNonEmptyString(payload.tool_name) ? payload.tool_name : '';
  if (toolName === '') return null;

  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const toolResponse = payload.tool_response;
  const errorText = failureEvent && isNonEmptyString(payload.error) ? payload.error : '';
  const outputBytes = Buffer.byteLength(failureEvent ? errorText : responseText(toolResponse), 'utf8');
  const at = Date.now();

  // A failed read or edit neither read nor changed anything.
  if (failureEvent && toolName !== 'Bash') {
    return { version: SCHEMA_VERSION, kind: 'other', at, outputBytes };
  }

  if (toolName === 'apply_patch') {
    const files = patchTargets(toolInput.command, cwd);
    if (files.length === 0) return { version: SCHEMA_VERSION, kind: 'other', at, outputBytes };
    return { version: SCHEMA_VERSION, kind: 'mutation', at, files, outputBytes: 0 };
  }

  if (READ_TOOL_NAMES.has(toolName)) {
    const resolved = relativizeProjectPath(toolInput.file_path || toolInput.path || toolInput.notebook_path, cwd);
    if (!resolved) return null;
    const stat = resolved.inside ? readStat(resolved, cwd, toolInput, options) : null;
    return {
      version: SCHEMA_VERSION,
      kind: 'read',
      at,
      path: resolved.path,
      inside: resolved.inside,
      range: readRange(toolInput),
      mtimeMs: stat ? stat.mtimeMs : null,
      size: stat ? stat.size : null,
      outputBytes
    };
  }

  if (MUTATION_TOOL_NAMES.has(toolName)) {
    const resolved = relativizeProjectPath(toolInput.file_path || toolInput.path || toolInput.notebook_path, cwd);
    if (!resolved) return null;
    return {
      version: SCHEMA_VERSION,
      kind: 'mutation',
      at,
      path: resolved.path,
      inside: resolved.inside,
      documentation: isDocumentationPath(resolved.path),
      outputBytes: 0
    };
  }

  if (SEARCH_TOOL_NAMES.has(toolName)) {
    const searchRoot = relativizeProjectPath(toolInput.path || cwd, cwd);
    // `Grep` walks the tree under its path; `Glob` breadth is judged from the
    // pattern instead.
    const recursive = toolName === 'Grep';
    return {
      version: SCHEMA_VERSION,
      kind: 'search',
      at,
      tool: toolName,
      recursive,
      broad: classifySearchBreadth({
        tool: toolName,
        recursive,
        searchInput: {
          pattern: isNonEmptyString(toolInput.pattern) ? toolInput.pattern : '',
          path: isNonEmptyString(toolInput.path) ? toolInput.path : '.'
        }
      }),
      root: searchRoot ? searchRoot.path : '.',
      outputBytes
    };
  }

  if (toolName !== 'Bash') {
    return { version: SCHEMA_VERSION, kind: 'other', at, outputBytes };
  }

  const command = isNonEmptyString(toolInput.command) ? toolInput.command : '';
  const fingerprint = commandFingerprint(command);
  if (!fingerprint) return { version: SCHEMA_VERSION, kind: 'other', at, outputBytes };

  const search = searchInputFromCommand(command);

  if (search) {
    return {
      version: SCHEMA_VERSION,
      kind: 'search',
      at,
      tool: fingerprint.class,
      recursive: search.recursive,
      // Judged on the path as written, before it is reduced for storage.
      broad: classifySearchBreadth({ tool: fingerprint.class, ...search }),
      root: storableSearchRoot(search, cwd),
      outputBytes
    };
  }

  // Without a message there is no evidence two failures were the same one.
  if (failureEvent && errorText === '') return { version: SCHEMA_VERSION, kind: 'other', at, outputBytes };
  const failed = failureEvent || responseFailed(toolResponse);
  // The `Exit code N` first line is shared by unrelated failures, so sign the
  // output that follows it when there is any.
  const signatureText = failureEvent
    ? errorText.replace(/^Exit code \d+\r?\n(?=\s*\S)/, '')
    : failureText(toolResponse);

  return {
    version: SCHEMA_VERSION,
    kind: 'command',
    at,
    commandHash: fingerprint.hash,
    commandClass: fingerprint.class,
    argShape: fingerprint.argShape,
    failed,
    // No exit code is recorded. Only some runtimes put one in `tool_response`
    // (Pi's carries `content`/`details`/`is_error` and nothing else), so a
    // stored code would be a constant on those runtimes and would read as
    // evidence without being any. `is_error` plus the failure signature is what
    // every runtime can actually answer.
    errorSigHash: failed ? errorSignature(signatureText) : null,
    nondeterministic: isNondeterministicCommand(fingerprint, command),
    fullSuite: isFullSuiteCommand(command),
    outputBytes
  };
}

function readStat(resolved, cwd, toolInput, options) {
  const statPath = typeof options.statPath === 'function' ? options.statPath : defaultStatPath;
  const absolute = path.resolve(cwd, resolved.path);
  try {
    const stat = statPath(absolute);
    if (!stat || !Number.isFinite(stat.mtimeMs) || !Number.isFinite(stat.size)) return null;
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

function defaultStatPath(absolute) {
  // Required lazily: the hot path only needs `fs` when a project file was read.
  const fs = require('node:fs');
  try {
    const stat = fs.statSync(absolute);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

module.exports = {
  SCHEMA_VERSION,
  DOCUMENTATION_EXTENSIONS,
  NETWORK_SUBCOMMANDS_BY_CLASS,
  NONDETERMINISTIC_COMMAND_CLASSES,
  SEARCH_COMMAND_CLASSES,
  classifySearchBreadth,
  commandFingerprint,
  digest,
  errorSignature,
  isDocumentationPath,
  isFullSuiteCommand,
  isNondeterministicCommand,
  normalizeEvent,
  readRange,
  relativizeProjectPath,
  searchInputFromCommand,
  shellWords,
  stripCommandPrefix
};
