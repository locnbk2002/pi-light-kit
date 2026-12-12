#!/usr/bin/env node
/**
 * path-extractor.cjs - Extract paths from Claude Code tool inputs
 *
 * Extracts file_path, path, pattern params and parses Bash commands
 * to find all path-like arguments.
 */

const {
  RESERVED_WORDS,
  unescapeShellWord,
  wrapperName,
  wrapperOptionTakesNext,
  wrapperPathOptionValue,
  wrapperPositionalCount,
} = require('../lib/command-wrappers.cjs');

// Flags that indicate the following value should NOT be checked as a path
// These are "exclude" semantics - the user is explicitly skipping these paths
const EXCLUDE_FLAGS = [
  '--exclude', '--ignore', '--skip', '--prune',
  '-x',           // tar exclude shorthand
  '-path',        // find -path (used with -prune)
  '--exclude-dir' // grep --exclude-dir
];

// Filesystem commands where bare directory names (build, dist, etc.)
// should be extracted as paths. For non-fs commands (grep, echo, sed),
// only tokens that look like actual paths (contain / or extension) are extracted,
// except the path operands of the search commands (see SEARCH_COMMANDS).
const FILESYSTEM_COMMANDS = [
  'cd', 'ls', 'cat', 'head', 'tail', 'less', 'more',
  'rm', 'cp', 'mv', 'find', 'touch', 'mkdir', 'rmdir',
  'stat', 'file', 'du', 'tree', 'chmod', 'chown', 'ln',
  'readlink', 'realpath', 'wc', 'tee', 'tar', 'zip', 'unzip',
  'open', 'code', 'vim', 'nano', 'bat', 'rsync', 'scp', 'diff'
];

// Commands whose quoted arguments are search patterns / regexes / filter
// expressions, NOT filesystem paths. A quoted arg to one of these (e.g.
// `grep -v "node_modules\|.claude"`) must never be treated as an accessed path.
const PATTERN_ARG_COMMANDS = [
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'sed', 'awk', 'gawk', 'jq', 'perl'
];

// Search commands whose operands follow the grep layout: the first operand is
// the pattern unless an option supplies it (-e, -f, --regexp, --file), and
// every later operand is a file or directory to search.
const SEARCH_COMMANDS = ['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack'];

// Options that supply the pattern, so no operand is the pattern. `pattern`
// takes the pattern as its value, `file` takes a file of patterns to read, and
// `none` takes no value (`rg --files`, `ack -f` list files instead of searching).
const SEARCH_PATTERN_OPTIONS = {
  grep: { '-e': 'pattern', '--regexp': 'pattern', '-f': 'file', '--file': 'file' },
  rg: { '-e': 'pattern', '--regexp': 'pattern', '-f': 'file', '--file': 'file', '--files': 'none' },
  ag: { '-g': 'pattern' },
  ack: { '-f': 'none', '-g': 'pattern', '--match': 'pattern' }
};
SEARCH_PATTERN_OPTIONS.egrep = SEARCH_PATTERN_OPTIONS.grep;
SEARCH_PATTERN_OPTIONS.fgrep = SEARCH_PATTERN_OPTIONS.grep;

// Options of the search commands that take the next word as their value
// (`-A 3`, `rg -t js`, `rg -g '*.ts'`), so that word is not an operand.
const SEARCH_VALUE_OPTIONS = {
  grep: ['-A', '-B', '-C', '-m', '-d', '-D', '--after-context', '--before-context', '--context',
    '--max-count', '--directories', '--devices', '--label', '--binary-files', '--include',
    '--exclude-from', '--group-separator'],
  rg: ['-A', '-B', '-C', '-m', '-g', '-t', '-T', '-j', '-M', '-r', '-E', '-d', '--after-context',
    '--before-context', '--context', '--max-count', '--glob', '--iglob', '--type', '--type-not',
    '--threads', '--max-columns', '--replace', '--encoding', '--pre', '--pre-glob', '--sort',
    '--sortr', '--max-depth', '--max-filesize', '--type-add', '--context-separator',
    '--field-match-separator', '--field-context-separator', '--path-separator', '--colors',
    '--color', '--engine', '--dfa-size-limit', '--regex-size-limit', '--ignore-file', '--type-clear'],
  ag: ['-A', '-B', '-C', '-m', '-G', '-g', '-p', '--after', '--before', '--context', '--max-count',
    '--file-search-regex', '--depth', '--pager', '--path-to-ignore'],
  ack: ['-A', '-B', '-C', '-m', '-g', '--after-context', '--before-context', '--context',
    '--max-count', '--type', '--ignore-file', '--output', '--pager']
};
SEARCH_VALUE_OPTIONS.egrep = SEARCH_VALUE_OPTIONS.grep;
SEARCH_VALUE_OPTIONS.fgrep = SEARCH_VALUE_OPTIONS.grep;

// Option values the search command opens or runs as a file: a bare blocked
// name there is a path too (`rg --ignore-file node_modules/.gitignore`).
const SEARCH_FILE_VALUE_OPTIONS = ['--exclude-from', '--pre', '--ignore-file', '--path-to-ignore', '-p'];

// The search command a word names: `/usr/bin/grep` and `rg.exe` run grep and rg.
function searchCommandName(name) {
  const base = name.split(/[\/\\]/).pop().replace(/\.exe$/i, '');
  return SEARCH_COMMANDS.includes(base) ? base : null;
}

// Flags whose following value is a search pattern / regex / glob rather than an
// accessed path (covers `git grep -e "..."`, `git log --grep "..."`,
// `grep --include="*.js"`, etc.). Matched against the token immediately before
// a quoted string, with any trailing `=` stripped.
const PATTERN_ARG_FLAGS = [
  '-e', '-E', '-P', '-G', '-S', '--regexp', '--grep', '--include'
];

// Command wrappers to skip when resolving the governing command of a segment.
const COMMAND_WRAPPERS = ['sudo', 'env', 'nice', 'nohup', 'time', 'timeout', 'exec', 'command', 'chroot', 'taskset', 'chrt'];

// The PowerShell dialect name scout-checker passes in (kept as a literal here:
// scout-checker requires this module, so requiring it back would be a cycle).
const POWERSHELL_DIALECT = 'powershell';

// PowerShell filesystem cmdlets and their built-in aliases, compared
// lower-cased because PowerShell resolves command names case-insensitively.
// The POSIX-named aliases PowerShell also ships (cd, ls, cat, rm, cp, mv, ...)
// are already in FILESYSTEM_COMMANDS.
const POWERSHELL_FILESYSTEM_COMMANDS = [
  'get-content', 'gc', 'type',
  'get-childitem', 'gci', 'dir',
  'set-location', 'sl', 'chdir', 'push-location', 'pushd',
  'get-item', 'gi', 'get-itemproperty', 'gp', 'test-path', 'resolve-path', 'rvpa',
  'copy-item', 'cpi', 'copy', 'move-item', 'mi', 'move',
  'remove-item', 'ri', 'del', 'erase', 'rd', 'new-item', 'ni',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'tee-object',
  'import-csv', 'ipcsv', 'get-filehash', 'invoke-item', 'ii', 'expand-archive', 'compress-archive'
];

// PowerShell's grep: its quoted -Pattern argument is a regex, not a path.
const POWERSHELL_PATTERN_ARG_COMMANDS = ['select-string', 'sls'];
const POWERSHELL_PATTERN_ARG_FLAGS = ['-pattern'];

// `-Path:value` binds a PowerShell parameter to its value in one token.
// PowerShell also accepts an en, em, or horizontal-bar dash as the dash.
const POWERSHELL_COLON_PARAMETER = /^([-–-―][A-Za-z][\w-]*):(.+)$/;

// PowerShell parameters whose value is the path a cmdlet reads, compared
// lower-cased. In PowerShell `-path` is one of these in any case, never the
// `find -path` exclusion that EXCLUDE_FLAGS lists for POSIX commands.
const POWERSHELL_PATH_PARAMETERS = ['-path', '-literalpath', '-lp', '-pspath', '-workingdirectory'];
// PowerShell accepts an unambiguous prefix of a parameter name (`-Wo dir`).
const POWERSHELL_PREFIX_PATH_PARAMETERS = ['-workingdirectory'];
// cmd `start` switches that come before the program; /NODE and /AFFINITY take a value.
const CMD_START_SWITCHES = new Set(['b', 'i', 'min', 'max', 'wait', 'separate', 'shared', 'low', 'normal', 'high',
  'realtime', 'abovenormal', 'belownormal', 'node', 'affinity']);
const CMD_START_VALUE_SWITCHES = new Set(['node', 'affinity']);

/**
 * Lower-case a PowerShell parameter name and give it an ASCII dash.
 * @param {string} token
 * @returns {string}
 */
function powerShellParameterName(token) {
  return token.replace(/^[–-―]/, '-').replace(/:$/, '').toLowerCase();
}

/**
 * Whether `token` is a flag whose following value is excluded from access.
 * @param {string} token
 * @param {boolean} powershell
 * @returns {boolean}
 */
function isExcludeFlag(token, powershell) {
  if (powershell && POWERSHELL_PATH_PARAMETERS.includes(powerShellParameterName(token))) return false;
  return EXCLUDE_FLAGS.includes(token);
}

/**
 * Whether `token` is a PowerShell parameter that names the path to read.
 * @param {string} token
 * @param {boolean} powershell
 * @returns {boolean}
 */
function isPowerShellPathParameter(token, powershell) {
  if (!powershell) return false;
  const name = powerShellParameterName(token);
  return POWERSHELL_PATH_PARAMETERS.includes(name)
    || (name.length >= 3 && POWERSHELL_PREFIX_PATH_PARAMETERS.some(parameter => parameter.startsWith(name)));
}

/**
 * Extract all paths from a tool_input object
 * Handles: file_path, path, pattern params and command strings
 *
 * @param {Object} toolInput - The tool_input from hook JSON
 * @param {Object} [options]
 * @param {string} [options.dialect] - Shell syntax of `command`: 'posix' (default) or 'powershell'
 * @returns {string[]} Array of extracted paths
 * @throws {Error} When the command has more than MAX_COMMAND_TOKENS words
 */
function extractFromToolInput(toolInput, options = {}) {
  const paths = [];

  if (!toolInput || typeof toolInput !== 'object') {
    return paths;
  }

  // Direct path params (Read, Edit, Write, Grep, Glob tools)
  const directParams = ['file_path', 'path', 'pattern'];
  for (const param of directParams) {
    if (toolInput[param] && typeof toolInput[param] === 'string') {
      const normalized = normalizeExtractedPath(toolInput[param]);
      if (normalized) paths.push(normalized);
    }
  }

  // Extract from a shell command if present
  if (toolInput.command && typeof toolInput.command === 'string') {
    // A loop, not push(...array): spreading a very large array into call
    // arguments overflows the stack.
    for (const cmdPath of extractFromCommand(toolInput.command, options)) {
      paths.push(cmdPath);
    }
  }

  return paths.filter(Boolean);
}

// Flags whose value is free text (a commit message, a PR body, a report),
// never an accessed path, quoted or not: `git commit -m "fix the build step"`,
// `gh pr create --body "..."`, `ak feedback --repro "..."`. Also matched in
// the `--flag=value` form.
const TEXT_ARG_FLAGS = [
  '-m', '--message', '--body', '--title', '--subject', '--notes',
  '--description', '--comment', '--repro', '--eval'
];

// Commands whose quoted arguments are text to print, not files they open.
const TEXT_ARG_COMMANDS = ['echo', 'printf'];

// POSIX test commands and the word that closes their operands (null: the end
// of the command). They only ask whether a path exists or what kind it is and
// never read or list it, so their operands are not accessed paths.
const TEST_COMMAND_CLOSERS = new Map([['test', null], ['[', ']'], ['[[', ']]']]);
// A command that may define or replace test, [ or [[ (a function, an alias,
// eval, a builtin toggle, an alias array, a sourced file) runs something else in their place,
// so their operands are then checked like any other. Matched on the text with
// quotes and backslashes removed: a false match only adds checks.
const TEST_COMMAND_REDEFINITION = new RegExp([
  String.raw`(?:test|\[\[?)[ \t]*\([ \t]*\)`,
  String.raw`(?:^|[^\w./-])(?:alias|eval|enable|disable|hash|functions|source|function|autoload)(?![\w./-])`,
  // bash BASH_ALIASES[...] and zsh aliases[...] define aliases by assignment.
  String.raw`BASH_ALIASES|(?:^|[^\w])aliases\[`,
  // Spaces and tabs only: a newline is an anchor itself, and \s* there would
  // rescan every later blank line from each one (quadratic time).
  String.raw`(?:^|[;&|(){}\n]|\bthen|\bdo|\belse)[ \t]*\.(?=\s|$)`
].join('|'));

/**
 * Whether a command may run its own test, [ or [[ in place of the builtin.
 * @param {string} command
 * @returns {boolean}
 */
function definesTestCommand(command) {
  if (typeof command !== 'string') return false;
  // $'...' and $"..." decode or translate a word before it runs, and a
  // backtick substitution may build one, so the literal match cannot see it.
  return /\$['"]|`/.test(command) || TEST_COMMAND_REDEFINITION.test(command.replace(/["'\\]/g, ''));
}

/**
 * Shared state for test operands skipped across one command, its
 * substitutions and its other lines. When any word outside a test or echo
 * command holds an expansion, that word may run or build eval, alias or
 * BASH_ALIASES, so every skipped operand is checked again (see
 * testOperandPaths).
 * @returns {{ expansion: boolean, skipped: string[] }}
 */
function createTestOperandState() {
  return { expansion: false, skipped: [] };
}

/**
 * The skipped test operands to check, if any expansion made them unsafe.
 * They are checked like operands of any non-filesystem command.
 * @param {{ expansion: boolean, skipped: string[] }} state
 * @param {boolean} [powershell]
 * @returns {string[]}
 */
function testOperandPaths(state, powershell = false) {
  const paths = [];
  if (!state.expansion) return paths;
  for (const operand of state.skipped) {
    if (looksLikePath(operand)) for (const item of pathCandidates(operand, powershell)) paths.push(item);
  }
  return paths;
}

// Commands whose TEXT_ARG_FLAGS take free text. Elsewhere the same spelling
// can be an ordinary switch (`ls -m`, `tar -m`) followed by a real path.
const TEXT_FLAG_COMMANDS = ['git', 'gh', 'glab', 'ak', 'hg', 'svn', 'jj', 'node', 'deno', 'bun'];

// Nesting cap for command substitutions checked as commands of their own.
const MAX_SUBSTITUTION_DEPTH = 32;

// Most words one command may have, across all of its command substitutions.
// Ordinary commands stay far below it. Past it the extractor throws, so the
// caller blocks the command as uninspectable instead of spending the hook
// timeout on it.
const MAX_COMMAND_TOKENS = 100000;

// Unquoted characters that end a word and start an operator.
const OPERATOR_CHARS = '&|;()<>';

// Characters after which an unquoted `#` starts a POSIX comment: the `#`
// must begin a word.
const COMMENT_START_AFTER = ' \t\n;&|()<>';

/**
 * Track the open parameter expansions (`${...}`), legacy arithmetic
 * (`$[...]`) and subscripts (`a[...]`) around unquoted characters. Inside
 * them `<<` is text or a shift, never a heredoc, and `#` starts no comment.
 * A subscript outside `${...}`/`$[...]` ends at an unquoted blank, as the word
 * holding it does; an escaped `$` opens nothing. An opener left unclosed only
 * keeps `<<` from opening a body, so the lines after it are still checked as
 * commands. Callers pass every unquoted, unescaped character to `step`, in
 * increasing index order and at most once each, and never an escaped one.
 * @returns {{ step: (source: string, index: number) => void, skip: (start: number, end: number) => void, readonly depth: number, readonly dollarDepth: number }}
 */
function createExpansionTracker() {
  // '{' for `${`, '$[' for `$[`, '[' for a subscript.
  const stack = [];
  // Counts of `${` entries and of `$`-opened entries (`${`, `$[`), kept with
  // the stack so no step rescans it: a word like `a[b[c[...` stacks one
  // subscript per `[`, and a rescan per character would cost quadratic time.
  let braces = 0;
  let dollarEntries = 0;
  // Length of the run of stepped `$` that ends at `lastIndex`.
  let dollarRun = 0;
  let lastIndex = -2;
  const push = (entry) => {
    stack.push(entry);
    if (entry === '{') braces++;
    if (entry !== '[') dollarEntries++;
  };
  const pop = () => {
    const entry = stack.pop();
    if (entry === '{') braces--;
    if (entry !== undefined && entry !== '[') dollarEntries--;
    return entry;
  };
  return {
    get depth() { return stack.length; },
    // Open `${` and `$[` only: a bare `a[` is plain text to bash outside an
    // assignment, so it never makes a parenthesis text.
    get dollarDepth() { return dollarEntries; },
    // The shell deletes a backslash-newline before it reads `${`, so a `$`
    // run continues across one: a caller that skips the continuation from
    // `start` to `end` (inclusive) reports it here.
    skip(start, end) {
      if (lastIndex === start - 1) lastIndex = end;
    },
    step(source, index) {
      const char = source[index];
      const before = index > 0 ? source[index - 1] : '';
      // An opener needs an odd run of stepped `$` right before it: `$$` is
      // the shell's PID, so `$${` and `$$[` are text. The run is kept while
      // stepping, so a long run of `$` costs linear time. Escaped characters
      // are never stepped, so an escaped `$` (`\$${`) is not part of the run
      // and an escaped backslash (`\\${`) does not break it.
      const run = lastIndex === index - 1 ? dollarRun : 0;
      const opener = run % 2 === 1;
      dollarRun = char === '$' ? run + 1 : 0;
      lastIndex = index;
      if (char === '{' && opener) {
        push('{');
      } else if (char === '[' && opener) {
        push('$[');
      } else if (char === '[' && before !== '' && /[\w\]]/.test(before)) {
        push('[');
      } else if (char === '}' && braces > 0) {
        // `}` closes the nearest `${` and any subscript left open inside it.
        while (pop() !== '{');
      } else if (char === ']' && stack.length && stack[stack.length - 1] !== '{') {
        pop();
      } else if (dollarEntries === 0 && (char === ' ' || char === '\t' || char === '\n')) {
        // Only subscripts are open here, so the counts are already zero.
        stack.length = 0;
      }
    }
  };
}

/**
 * Whether the unquoted `#` at `index` starts a POSIX comment: it begins a
 * word (start of `source`, or after a blank or an operator character).
 * @param {string} source
 * @param {number} index
 * @returns {boolean}
 */
function startsPosixComment(source, index) {
  return source[index] === '#' && (index === 0 || COMMENT_START_AFTER.includes(source[index - 1]));
}

// Whether substitutions are read the way bash ends a heredoc inside them
// (see readParenBody and joinPosixLineContinuations). The scout check reads a
// command both ways and blocks when either reading blocks, so a reader that
// misjudges where a substitution ends can only add checks, never hide a line
// the earlier reading checked.
let substitutionReading = true;

/**
 * @returns {boolean} Whether the substitution-aware reading is on
 */
function substitutionReadingOn() {
  return substitutionReading;
}

/**
 * Run `fn` with the substitution-aware reading off: a substitution ends at its
 * first unmatched `)` and a heredoc in it ends only at an exact line.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
function withBaseSubstitutionReading(fn) {
  const previous = substitutionReading;
  substitutionReading = false;
  try {
    return fn();
  } finally {
    substitutionReading = previous;
  }
}

/**
 * Read a `$( ... )` body starting just after the `(`, honouring nested
 * parentheses, quotes, heredocs and `#` comments (a quote or `)` inside a
 * comment is text).
 * @param {string} source
 * @param {number} start
 * @param {boolean} [powershell] - A backtick escapes the next character
 *   and a backslash is plain text; in a POSIX shell a backtick starts a
 *   substitution and a backslash escapes
 * @returns {{ inner: string, end: number }} end is the index after `)`
 */
function readParenBody(source, start, powershell = false) {
  const aware = substitutionReading;
  let depth = 1;
  let pendingHeredocs = [];
  // Indexes where a heredoc body ended inside a line (see splitInner).
  const splits = [];
  // A parenthesis inside `${...}` or `$[...]` is pattern text (`${y%(*}`),
  // so only one outside counts. Each nested `$(` has its own tracker; `levels` holds the
  // enclosing one for a `$(` and null for a plain `(`.
  let expansion = createExpansionTracker();
  const levels = [];
  // Index of the last escaped character: a `#` right after it is part of a
  // word (`\ #x`), not a comment.
  let escaped = -1;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (char === '\\' && !powershell) {
      // An escaped character is part of a word: `\#` starts no comment and
      // `\)` closes nothing. A PowerShell backslash is a plain character.
      escaped = ++i;
      continue;
    }
    if (char === '\n' && pendingHeredocs.length) {
      // A heredoc body is text: an apostrophe in it opens no quote. Inside a
      // substitution, bash also ends a body at a line that starts with the
      // delimiter and has a `)` after it; the rest of that line is code.
      const bodyEnd = skipHeredocBodies(source, i + 1, pendingHeredocs, undefined, { substitution: aware });
      if (source[bodyEnd - 1] !== '\n' && bodyEnd < source.length) splits.push(bodyEnd);
      i = bodyEnd - 1;
      pendingHeredocs = [];
      continue;
    }
    expansion.step(source, i);
    if (char === '`' && powershell) {
      // A PowerShell backtick escapes the next character.
      i++;
    } else if (char === '`') {
      // A backtick substitution's text, a `#` or `)` in it included, is its own.
      const body = readBacktickBody(source, i + 1);
      if (body.closed) i = body.end - 1;
    } else if (expansion.depth === 0 && escaped !== i - 1 && startsPosixComment(source, i)) {
      const newline = source.indexOf('\n', i);
      // Stop before the newline so a heredoc opened earlier on the line
      // still takes its body from the next line.
      i = (newline === -1 ? source.length : newline) - 1;
    } else if (expansion.depth === 0 && char === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
      const dash = source[i + 2] === '-';
      const heredoc = readHeredocDelimiter(source, i + (dash ? 3 : 2), dash);
      if (heredoc.word) pendingHeredocs.push(heredoc);
      i = heredoc.end - 1;
    } else if (char === "'") {
      // An unmatched quote is kept literal rather than swallowing the rest.
      const close = source.indexOf("'", i + 1);
      if (close !== -1) i = close;
    } else if (char === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '`' && !powershell) {
          // A POSIX backtick substitution runs to its closing backtick, past
          // any `"` inside it (`"`echo "a"`"`), as bash reads it. Only the
          // end is used, which `\"` never moves.
          const body = readBacktickBody(source, i + 1);
          if (body.closed) i = body.end - 1;
        } else if ((source[i] === '\\' && !powershell) || source[i] === '`') {
          i++;
        }
        i++;
      }
    } else if (aware && char === '$' && source[i + 1] === '(' && source[i + 2] !== '(') {
      depth++;
      levels.push(expansion);
      expansion = createExpansionTracker();
      i++;
    } else if ((!aware || expansion.dollarDepth === 0) && char === '(') {
      depth++;
      levels.push(null);
    } else if ((!aware || expansion.dollarDepth === 0) && char === ')') {
      if (--depth === 0) return { inner: splitInner(source, start, i, splits), end: i + 1 };
      expansion = levels.pop() || expansion;
    }
  }
  return { inner: splitInner(source, start, source.length, splits), end: source.length };
}

/**
 * Read a backtick substitution's body starting just after the opening
 * backtick, as bash does: the first unescaped backtick closes it, and a
 * backslash before `$`, a backtick or another backslash is removed, so
 * `` `echo \`ls dist\`` `` runs `echo `ls dist``. A backslash-newline is
 * deleted. In a double-quoted string a backslash before `"` is removed too
 * (`"`echo \"a\"`"` prints `a`), except inside `"${...}"`, where bash keeps
 * it; callers that cannot tell check both readings.
 * @param {string} source
 * @param {number} start
 * @param {boolean} [inDoubleQuote] - The substitution sits in a double-quoted string
 * @returns {{ inner: string, end: number, closed: boolean }} end is the index
 *   after the closing backtick, or the source length when it is unclosed
 */
function readBacktickBody(source, start, inDoubleQuote = false) {
  const escapable = inDoubleQuote ? '$`\\\n"' : '$`\\\n';
  let inner = '';
  let from = start;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (char === '`') return { inner: inner + source.slice(from, i), end: i + 1, closed: true };
    if (char === '\\' && i + 1 < source.length) {
      if (escapable.includes(source[i + 1])) {
        inner += source.slice(from, i) + (source[i + 1] === '\n' ? '' : source[i + 1]);
        from = i + 2;
      }
      i++;
    }
  }
  return { inner: inner + source.slice(from), end: source.length, closed: false };
}

/**
 * The text of a substitution from `start` to `end`, with a newline added at
 * each index in `splits`: where a heredoc body ended inside a line, so the
 * inner text, read again as a command line of its own, has its delimiter on a
 * line of its own and the rest of that line as code.
 * @param {string} source
 * @param {number} start
 * @param {number} end
 * @param {number[]} splits - Ascending indexes between `start` and `end`
 * @returns {string}
 */
function splitInner(source, start, end, splits) {
  let inner = '';
  let from = start;
  for (const split of splits) {
    if (split >= end) break;
    inner += source.slice(from, split) + '\n';
    from = split;
  }
  return inner + source.slice(from, end);
}

const ANSI_C_ESCAPES = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };

/**
 * Read the text of a `$'...'` word from just after its opening quote, with
 * its backslash escapes decoded as bash decodes them: `\cX` is the control
 * character of X (`\c?` is 0x7f, `\c\\` the control character of a
 * backslash), and `\u` / `\U` take up to 4 / 8 hex digits. Only escapes that
 * give a plain ASCII character are decoded; for any other (a code point
 * above 0x7f, `\c` before a non-ASCII character, a NUL, or a byte bash
 * stores escaped, 0x01 or 0x7f) the text bash compares is not modelled, and
 * `exact` is false. An unknown escape, and `\u`, `\U` or `\x` without a
 * digit, keeps its backslash; so does a `\c` that ends the word.
 * @param {string} source
 * @param {number} start
 * @returns {{text: string, end: number, exact: boolean}} end is the index after the closing quote
 */
function readAnsiCQuoted(source, start) {
  let text = '';
  let exact = true;
  let i = start;
  const plain = code => {
    if (code < 0x02 || code > 0x7e) exact = false;
    else text += String.fromCharCode(code);
  };
  const raw = char => {
    const code = char.charCodeAt(0);
    if (code === 0x01 || code === 0x7f) exact = false;
    text += char;
  };
  while (i < source.length && source[i] !== "'") {
    if (source[i] !== '\\' || i + 1 >= source.length) {
      raw(source[i++]);
      continue;
    }
    const kind = source[i + 1];
    let digits;
    if (Object.hasOwn(ANSI_C_ESCAPES, kind)) {
      text += ANSI_C_ESCAPES[kind];
      i += 2;
    } else if ((digits = /^[0-7]{1,3}/.exec(source.slice(i + 1, i + 4)))) {
      plain(parseInt(digits[0], 8));
      i += 1 + digits[0].length;
    } else if (kind === 'x' && (digits = /^[0-9a-fA-F]{1,2}/.exec(source.slice(i + 2, i + 4)))) {
      plain(parseInt(digits[0], 16));
      i += 2 + digits[0].length;
    } else if ((kind === 'u' || kind === 'U')
      && (digits = (kind === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(source.slice(i + 2, i + 10)))) {
      plain(parseInt(digits[0], 16));
      i += 2 + digits[0].length;
    } else if (kind === 'c') {
      const target = source[i + 2];
      if (target === undefined || target === "'") {
        // Nothing to control: bash keeps `\c` as written.
        text += '\\c';
        i += 2;
      } else if (target.charCodeAt(0) > 0x7f) {
        // Bash controls the first byte of the character's encoding.
        exact = false;
        i += 2;
      } else {
        plain(target === '?' ? 0x7f : target.charCodeAt(0) & 0x1f);
        i += 3;
        if (target === '\\') {
          // `\c\\` is one control character. A lone `\c\` still escapes the
          // next character for the quote scan, so a `'` there is text.
          if (source[i] === '\\') i++;
          else if (i < source.length) raw(source[i++]);
        }
      }
    } else {
      text += '\\';
      i++;
    }
  }
  return { text, end: Math.min(i + 1, source.length), exact };
}

// Heredoc delimiters read so far whose closing line bash finds in a way not
// modelled here (see readHeredocDelimiter). Reading a delimiter never
// decrements it, so a checker that compares the count before and after
// reading a command learns whether the command has such a heredoc.
let unmodelledHeredocCount = 0;

/**
 * @returns {number} How many unmodelled heredoc delimiters have been read
 */
function unmodelledHeredocs() {
  return unmodelledHeredocCount;
}

/**
 * Read the delimiter word of a heredoc, starting just after `<<` or `<<-`.
 * Single quotes, double quotes and backslashes are removed from the word,
 * and any of them marks the delimiter as quoted (`<<'E'`, `<<"E"`, `<<\\E`,
 * `<<E"X"`), as do ANSI-C `$'E'` (decoded, so `<<$'E'` ends at `E`) and
 * locale `$"E"` quoting (whose `$` is dropped).
 *
 * Some delimiters close on lines this reader does not model, and their
 * result has `unmodelled` set: an ANSI-C escape bash stores escaped or as
 * a multibyte character, a raw 0x01 or 0x7f in a quoted word, an empty
 * quoted word (bash closes it at an empty line, and inside a substitution
 * at any line with a `)`), and under `<<-` a word that starts with a tab
 * (bash also compares each line before stripping its tabs). Their word is
 * returned empty, except that a `<<-` word keeps its text; either way the
 * body is not read the way bash reads it, so a caller that must not miss a
 * command treats an unmodelled delimiter as a command it cannot inspect
 * (see unmodelledHeredocs).
 * @param {string} source
 * @param {number} start
 * @param {boolean} dash - `<<-`: leading tabs are stripped from body lines
 * @returns {{ word: string, quoted: boolean, dash: boolean, end: number, unmodelled: boolean }}
 */
function readHeredocDelimiter(source, start, dash) {
  let i = start;
  while (source[i] === ' ' || source[i] === '\t') i++;
  let word = '';
  let quoted = false;
  // False once the word holds text whose bash form is not modelled.
  let exact = true;
  // Like the shell, only a space, tab or newline ends the word (a carriage
  // return is part of it), and quoted blanks or operators stay in it.
  while (i < source.length && !' \t\n'.includes(source[i]) && !OPERATOR_CHARS.includes(source[i])) {
    const char = source[i];
    let run = 0;
    if (char === '$') while (source[i + run] === '$') run++;
    if (run % 2 === 1 && source[i + run] === "'") {
      // `$$` before the quote is the text `$$`; the last `$` opens `$'...'`.
      quoted = true;
      const ansi = readAnsiCQuoted(source, i + run + 1);
      word += '$'.repeat(run - 1) + ansi.text;
      exact &&= ansi.exact;
      i = ansi.end;
    } else if (run % 2 === 1 && source[i + run] === '"') {
      // The `$` of a locale-translated `$"..."` is dropped; the quote is read next.
      word += '$'.repeat(run - 1);
      i += run;
    } else if (run) {
      word += '$'.repeat(run);
      i += run;
    } else if (char === "'") {
      quoted = true;
      const close = source.indexOf("'", i + 1);
      const end = close === -1 ? source.length : close;
      word += source.slice(i + 1, end);
      i = end + 1;
    } else if (char === '"') {
      quoted = true;
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && '"\\$`'.includes(source[i + 1] || ' ')) i++;
        word += source[i++];
      }
      i++;
    } else if (char === '\\') {
      quoted = true;
      word += source[i + 1] || '';
      i += 2;
    } else {
      word += char;
      i++;
    }
  }
  // Bash stores a raw 0x01 or 0x7f of a quoted word behind its escape byte,
  // so the body closes on a line this comparison never matches.
  if (quoted && /[\x01\x7f]/.test(word)) exact = false;
  const unmodelled = !exact || (quoted && word === '') || (dash && word[0] === '\t');
  if (unmodelled) unmodelledHeredocCount++;
  return { word: exact ? word : '', quoted, dash, end: Math.min(i, source.length), unmodelled };
}

/**
 * Skip heredoc bodies that start at `index` (the character after the
 * newline that ends the heredoc's command line).
 *
 * The shell expands `$(...)` and backticks in the body of a heredoc whose
 * delimiter word is unquoted (`<<E`), so with `substitutions` given, those
 * bodies are collected there as commands of their own. A quoted delimiter
 * (`<<'E'`, `<<"E"`, `<<\E`) keeps the body as plain text.
 * @param {string} source
 * @param {number} index
 * @param {Array<{word: string, quoted: boolean, dash: boolean}>} delimiters - In the order the heredocs were opened
 * @param {string[]} [substitutions] - Receives the substitutions of unquoted bodies
 * @param {{substitution?: boolean}} [options] - `substitution`: the heredoc
 *   was opened inside `$( )`, where bash also ends a body at a line that
 *   starts with the delimiter and has a `)` anywhere after it. The rest of
 *   that line is code again, so the returned index is then inside the line,
 *   right after the delimiter, and no later body is read.
 * @returns {number} Index of the first character after the last body
 */
function skipHeredocBodies(source, index, delimiters, substitutions, options = {}) {
  let i = index;
  for (const delimiter of delimiters) {
    const bodyStart = i;
    let bodyEnd = source.length;
    let endsInLine = false;
    while (i < source.length) {
      const newline = source.indexOf('\n', i);
      const lineEnd = newline === -1 ? source.length : newline;
      const line = source.slice(i, lineEnd);
      const lineStart = i;
      i = newline === -1 ? source.length : newline + 1;
      // Like the shell, an exact line ends the body: `<<-` strips leading
      // tabs, nothing strips spaces or a carriage return.
      const text = delimiter.dash ? line.replace(/^\t+/, '') : line;
      if (text === delimiter.word) {
        bodyEnd = lineStart;
        break;
      }
      if (options.substitution && delimiter.word && text.startsWith(delimiter.word)
        && text.includes(')', delimiter.word.length)) {
        bodyEnd = lineStart;
        i = lineStart + (line.length - text.length) + delimiter.word.length;
        endsInLine = true;
        break;
      }
    }
    if (substitutions && !delimiter.quoted) {
      collectHeredocSubstitutions(source.slice(bodyStart, bodyEnd), substitutions);
    }
    if (endsInLine) break;
  }
  return i;
}

/**
 * Collect the `$(...)` and backtick substitutions of an unquoted heredoc
 * body. Quotes in the body are literal text, and a backslash escapes `$`,
 * a backtick, or another backslash, as in the shell.
 * @param {string} body
 * @param {string[]} substitutions
 */
function collectHeredocSubstitutions(body, substitutions) {
  let i = 0;
  while (i < body.length) {
    const char = body[i];
    if (char === '\\' && '$`\\'.includes(body[i + 1])) {
      i += 2;
    } else if (char === '$' && body[i + 1] === '(') {
      const inner = readParenBody(body, i + 2);
      substitutions.push(inner.inner);
      i = inner.end;
    } else if (char === '`') {
      const inner = readBacktickBody(body, i + 1);
      substitutions.push(inner.inner);
      i = inner.end;
    } else {
      i++;
    }
  }
}

// A shell variable assignment word: `name=`, `name+=` or `name[...]=`.
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * Collect the `$(...)` and backtick substitutions that survive quote removal
 * in a word that arithmetic evaluation may read as an array subscript.
 * Arithmetic expands a subscript again, so bash runs the command in
 * `[[ 'a[$(cmd)]' -eq 0 ]]`, `test -v 'a[$(cmd)]'`, `let`, `(( ))`,
 * `declare -i`, `printf -v`, `read` and `${a['$(cmd)']}`, although the
 * quotes kept it from running where it was written. Such a substitution
 * follows a `[` in the word, or sits in the value of an assignment, which a
 * later subscript or arithmetic read can expand (`k='$(cmd)'; test -v
 * "a[$k]"`, `x='a[$(cmd)]'; (( x ))`). Where a word is used is not tracked,
 * so every such word is checked: blocking one that is only printed is the
 * safe direction. A substitution the shell runs where it is written is not
 * in the word's text, so nothing is collected twice.
 *
 * Not covered: a `[` or `$(` produced only at run time (`printf -v v
 * 'a\x5b...'`, `k=$'\x24(cmd)'`), and a value that reaches a subscript other
 * than through an assignment word (`read`, `printf -v`, `for`, `set --`,
 * function arguments, array literals, a quoted heredoc body).
 * @param {string} text
 * @param {string[]} substitutions
 */
function collectSubscriptSubstitutions(text, substitutions) {
  const assignment = text.match(ASSIGNMENT_WORD);
  // `a['$(cmd)']=v` reads its own subscript too, so scan from that `[`.
  const open = assignment && !assignment[1] ? assignment[0].length - 1 : text.indexOf('[');
  if (open === -1) return;
  const rest = text.slice(open + 1);
  if (rest.includes('$(') || rest.includes('`')) collectHeredocSubstitutions(rest, substitutions);
}

// Nesting cap for an expansion inside another expansion's operand. Past it the
// extractor throws, so the caller blocks the command as uninspectable.
const MAX_EXPANSION_DEPTH = 32;
// Marks a blank an unquoted expansion yields in a reading: bash splits the
// word there, while a quoted blank stays inside the word.
const FIELD_BREAK = '\u0001';

// How a word reads with its parameter expansions' unknown values. Each
// reading assumes one state for every variable in the command, and says
// which default and alternate operators (`${x-w}`, `${x:+w}`, ...) yield
// their operand `w`; every other expansion reads as empty. `empty` reads all
// of them as empty, `unset` and `setEmpty` follow bash for an unset and an
// empty variable, and `set` for a set one whose value is not known.
const EXPANSION_READINGS = [
  { name: 'empty', operandOps: [] },
  { name: 'unset', operandOps: ['-', '=', ':-', ':='] },
  { name: 'setEmpty', operandOps: [':-', ':=', '+'] },
  { name: 'set', operandOps: ['+', ':+'] }
];

/**
 * The parameter expansion that starts at the `$` at `start`: `$name`, `$1`
 * to `$9`, `$@`, `$*`, `$!` or `${...}`. Its value is unknown to the checker
 * and may be empty, so `dist${x}` can run as `dist`. For `${name:-word}` and
 * the other default and alternate forms (`-`, `=`, `+`, each with or without
 * `:`) the value may also be `word`, returned as `operand` with its operator
 * as `op`. Special parameters that are never empty (`$$`, `$?`, `$#`, `$-`,
 * `$0`) and `$(`, `$[`, `$'`, `$"` are not returned. A `${` with no closing
 * `}` returns `{ unterminated: true }`: the shell cannot parse the command,
 * and every later `${` lies inside it. PowerShell has no operand forms, and
 * its escape character is the backtick.
 * @param {string} source
 * @param {number} start - Index of the `$`
 * @param {boolean} [powershell]
 * @returns {{ end: number, op: (string|null), operand: string }|{ unterminated: true }|null}
 */
function parameterExpansionSpan(source, start, powershell = false) {
  const next = source[start + 1];
  if (next === undefined) return null;
  if (/[A-Za-z_]/.test(next)) {
    let end = start + 2;
    while (end < source.length && /\w/.test(source[end])) end++;
    // PowerShell names a scope or drive before a colon: `$env:X`, `$script:x`.
    if (powershell && source[end] === ':' && /[A-Za-z_]/.test(source[end + 1] || '')) {
      end += 2;
      while (end < source.length && /\w/.test(source[end])) end++;
    }
    return { end, op: null, operand: '' };
  }
  if (/[1-9@*!]/.test(next)) return { end: start + 2, op: null, operand: '' };
  if (next !== '{') return null;
  const escape = powershell ? '`' : '\\';
  let depth = 1;
  let i = start + 2;
  while (i < source.length) {
    const char = source[i];
    if (char === escape) {
      i += 2;
    } else if (char === "'" && !(source[i - 1] === '$' && !powershell)) {
      const close = source.indexOf("'", i + 1);
      if (close === -1) return { unterminated: true };
      i = close + 1;
    } else if (char === '"' || char === "'") {
      // A double-quoted string, or `$'...'`: a backslash escapes the next character.
      i = skipEscapedQuote(source, i, char, escape);
      if (i === -1) return { unterminated: true };
    } else if (!powershell && char === '`') {
      const close = source.indexOf('`', i + 1);
      if (close === -1) return { unterminated: true };
      i = close + 1;
    } else if (char === '$' && source[i + 1] === '(') {
      const body = readParenBody(source, i + 2, powershell);
      if (body.end !== i + 3 + body.inner.length) return { unterminated: true };
      i = body.end;
    } else if (char === '$' && source[i + 1] === '{') {
      depth++;
      i += 2;
    } else if (char === '}') {
      i++;
      if (--depth === 0) {
        const inner = source.slice(start + 2, i - 1);
        const form = powershell ? null : inner.match(/^!?([A-Za-z_]\w*|\d+|[@*])(\[[^\]]*\])?(:?[-=+])/);
        return form
          ? { end: i, op: form[3], operand: inner.slice(form[0].length) }
          : { end: i, op: null, operand: '' };
      }
    } else {
      i++;
    }
  }
  return { unterminated: true };
}

/**
 * The index after the quote that closes the one at `start`, where `escape`
 * escapes the next character, or -1 when none closes it.
 * @param {string} source
 * @param {number} start
 * @param {string} quote
 * @param {string} escape
 * @returns {number}
 */
function skipEscapedQuote(source, start, quote, escape) {
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === escape) i++;
    else if (source[i] === quote) return i + 1;
  }
  return -1;
}

/**
 * The text an expansion yields under one reading: its operand where the
 * reading's state selects it, otherwise nothing.
 * @param {{ op: (string|null), operand: string }} span
 * @param {{ operandOps: string[] }} reading
 * @param {number} depth - Nesting of this expansion inside operands
 * @param {{ tooDeep: boolean, split: boolean }} context - `split`: the
 *   expansion is unquoted, so its blanks split the word; `tooDeep` is set past
 *   MAX_EXPANSION_DEPTH instead of throwing, so a caller that only reads the
 *   literal words is unaffected and extractFromCommand blocks the command.
 * @returns {string}
 */
function expansionValue(span, reading, depth, context) {
  if (!span.op || !reading.operandOps.includes(span.op)) return '';
  if (depth >= MAX_EXPANSION_DEPTH) {
    context.tooDeep = true;
    return '';
  }
  return expansionOperandText(span.operand, reading, depth + 1, context);
}

/**
 * An expansion operand as the text the shell may produce from it: quotes
 * removed (`$'...'` and `$"..."` included), command substitutions read as
 * empty, and its own expansions read the same way as the outer one.
 * @param {string} operand
 * @param {{ operandOps: string[] }} reading
 * @param {number} depth
 * @param {{ tooDeep: boolean, split: boolean }} context
 * @returns {string}
 */
function expansionOperandText(operand, reading, depth, context) {
  let text = '';
  let open = false;
  // Quote open inside the operand: its blanks never split the word.
  let quote = null;
  let i = 0;
  while (i < operand.length) {
    const char = operand[i];
    const next = operand[i + 1];
    if (char === '$' && next === '(') {
      i = readParenBody(operand, i + 2).end;
      continue;
    }
    if (char === '`') {
      const close = operand.indexOf('`', i + 1);
      i = close === -1 ? operand.length : close + 1;
      continue;
    }
    if (char === '\\' && next !== undefined) {
      text += next;
      i += 2;
      continue;
    }
    const span = char === '$' && !(open && next === '{') ? parameterExpansionSpan(operand, i) : null;
    if (span && span.unterminated) open = true;
    if (span && !span.unterminated) {
      const split = context.split;
      context.split = split && !quote;
      text += expansionValue(span, reading, depth, context);
      context.split = split;
      i = span.end;
      continue;
    }
    if (char === '$' && (next === "'" || next === '"')) {
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      if (!quote) quote = char;
      else if (quote === char) quote = null;
    } else {
      text += context.split && !quote && /[ \t\n]/.test(char) ? FIELD_BREAK : char;
    }
    i++;
  }
  return text;
}

/**
 * Split a command line into shell words and operators the way the shell
 * does: a quote is closed only by the same quote type, a backslash (a
 * backtick in PowerShell) escapes the next character, adjacent quoted and
 * unquoted parts join into one word (`bu""ild` is `build`), and heredoc
 * bodies are dropped.
 *
 * Variables are not expanded: `$DIR` stays the literal text `$DIR`, so a path
 * held only in a variable is not detected, while a literal path around one
 * (`"$HOME/build/x.js"`) still is. A word holding an unquoted or
 * double-quoted parameter expansion also carries `readings`, its text under
 * each of EXPANSION_READINGS (`dist${x}` reads `dist`, `${x:-dist}` reads
 * `dist` when x is unset or empty). Words are still split where they were
 * before, even inside `${...}`; a word that starts inside an expansion
 * (`/}dist` in `${x// /}dist`) reads without the expansion's text, so the
 * literal words never hide a command the readings would miss. Command
 * substitutions (`$(...)` and
 * backticks) are returned separately because the shell runs them as commands
 * of their own. Single-quoted text does not substitute where it is read,
 * but a word whose quoted text may later be read as an array subscript
 * carries those substitutions as `subscriptSubstitutions` (see
 * collectSubscriptSubstitutions).
 *
 * @param {string} command
 * @param {boolean} powershell
 * Expansions nested past MAX_EXPANSION_DEPTH set `tooDeep` instead of
 * throwing: the literal words are unchanged, and extractFromCommand blocks
 * such a command as uninspectable.
 *
 * @returns {{ tokens: Array<{type: string, text: string, quoted?: boolean, readings?: string[]}>, substitutions: string[], tooDeep: boolean }}
 */
function tokenizeShell(command, powershell) {
  const tokens = [];
  const substitutions = [];
  let word = null;
  let pendingHeredocs = [];
  // Parenthesis depth inside an arithmetic `((...))`, where `<<` is a shift.
  let arithmeticDepth = 0;
  // Open `${...}`, `$[...]` and `a[...]`, where `<<` opens no body.
  const expansion = createExpansionTracker();
  // Inside a POSIX `#` comment, up to the next newline.
  let inComment = false;
  // Characters before this index belong to a parameter expansion: they stay
  // in a word's text but not in its readings.
  let expansionEnd = 0;
  // A `${` was left open: bash cannot parse the rest, so no later `${` counts.
  let openBraceExpansion = false;
  // Reading state shared by every expansion; `tooDeep` is returned.
  const readingContext = { tooDeep: false, split: false };
  const flush = () => {
    if (word) {
      const token = { type: 'word', text: word.text, quoted: word.quoted };
      if (word.expanded) token.readings = word.readings;
      if (word.continues) token.continues = true;
      if (!powershell && !inComment) {
        const quotedSubstitutions = [];
        collectSubscriptSubstitutions(word.text, quotedSubstitutions);
        if (quotedSubstitutions.length) token.subscriptSubstitutions = quotedSubstitutions;
      }
      tokens.push(token);
    }
    word = null;
  };
  // A word that starts inside an expansion (`/}dist` after the blank in
  // `${x// /}dist`) continues it: its readings drop the expansion's text.
  const begin = () => {
    if (!word) {
      const continues = i < expansionEnd;
      word = { text: '', quoted: false, expanded: continues, continues, readings: EXPANSION_READINGS.map(() => '') };
    }
    return word;
  };
  // Append `text`, read from the command at `at`, to the current word.
  const add = (text, at) => {
    const current = begin();
    current.text += text;
    if (at >= expansionEnd) {
      for (let r = 0; r < current.readings.length; r++) current.readings[r] += text;
    }
  };
  // At an unquoted or double-quoted `$` at `at`: a parameter expansion there
  // adds its value under each reading, its blanks splitting the word only
  // when unquoted. Returns the index after a `$$` pair, which is the PID and
  // opens nothing, or -1. A pair before `(` is left to the substitution
  // check, which reads `$(` there as before.
  const readDollar = (at, doubleQuoted) => {
    if (at < expansionEnd) return -1;
    if (command[at + 1] === '$' && command[at + 2] !== '(') {
      add('$$', at);
      return at + 2;
    }
    if (openBraceExpansion && command[at + 1] === '{') return -1;
    const span = parameterExpansionSpan(command, at, powershell);
    if (!span) return -1;
    if (span.unterminated) {
      openBraceExpansion = true;
      return -1;
    }
    const current = begin();
    current.expanded = true;
    readingContext.split = !doubleQuoted && !powershell;
    EXPANSION_READINGS.forEach((reading, r) => { current.readings[r] += expansionValue(span, reading, 0, readingContext); });
    expansionEnd = span.end;
    return -1;
  };

  let i = 0;
  while (i < command.length) {
    const char = command[i];
    const next = command[i + 1];

    if (char === '\n') {
      flush();
      tokens.push(i < expansionEnd ? { type: 'op', text: '\n', inExpansion: true } : { type: 'op', text: '\n' });
      if (!powershell && !inComment) expansion.step(command, i);
      i++;
      inComment = false;
      if (pendingHeredocs.length) {
        // PowerShell has no heredocs, and its backtick is an escape character.
        i = skipHeredocBodies(command, i, pendingHeredocs, powershell ? undefined : substitutions);
        pendingHeredocs = [];
      }
      continue;
    }
    // bash splits words only on space and tab (newline is handled above); any
    // other character, a no-break space or other Unicode space included, stays
    // inside the word. PowerShell separates words on Unicode space separators
    // too, which /\s/ approximates.
    if (powershell ? /\s/.test(char) : char === ' ' || char === '\t') {
      if (!powershell && !inComment) expansion.step(command, i);
      flush();
      i++;
      continue;
    }
    if (!powershell && !inComment && word === null && arithmeticDepth === 0 && expansion.depth === 0
      && startsPosixComment(command, i)) {
      inComment = true;
    }
    if (inComment) {
      // The shell runs nothing in a comment: its quotes, operators and `<<`
      // are plain text. Its words are still returned, so a path named there
      // is checked as before; only the next line is a command again.
      add(char, i);
      i++;
      continue;
    }
    if (!powershell) expansion.step(command, i);
    if (char === "'") {
      const current = begin();
      current.quoted = true;
      i++;
      while (i < command.length) {
        if (command[i] === "'") {
          // PowerShell writes a literal apostrophe inside '...' as ''.
          if (powershell && command[i + 1] === "'") {
            add("'", i);
            i += 2;
            continue;
          }
          break;
        }
        add(command[i], i);
        i++;
      }
      i++;
      continue;
    }
    if (char === '"') {
      const current = begin();
      current.quoted = true;
      i++;
      while (i < command.length && command[i] !== '"') {
        const inner = command[i];
        const after = command[i + 1];
        if (!powershell && inner === '\\' && after !== undefined && '"\\$`\n'.includes(after)) {
          add(after, i);
          i += 2;
        } else if (powershell && inner === '`' && after !== undefined) {
          add(after, i);
          i += 2;
        } else if (inner === '$' && after === '(') {
          const body = readParenBody(command, i + 2, powershell);
          substitutions.push(body.inner);
          i = body.end;
        } else if (!powershell && inner === '`') {
          // Bash removes the backslash of `\"` in a double-quoted backtick
          // body but keeps it inside `"${...}"`; both readings are checked.
          const body = readBacktickBody(command, i + 1, true);
          const kept = readBacktickBody(command, i + 1).inner;
          substitutions.push(body.inner);
          if (kept !== body.inner) substitutions.push(kept);
          i = body.end;
        } else {
          const pairEnd = inner === '$' ? readDollar(i, true) : -1;
          if (pairEnd !== -1) {
            i = pairEnd;
            continue;
          }
          add(inner, i);
          i++;
        }
      }
      i++;
      continue;
    }
    // An unquoted POSIX command substitution yields unknown text, read as
    // empty: bash drops a word that expands to nothing, so the next word may
    // be the command (`` `true` ls dist `` runs `ls dist`). Each reading of
    // the word (see expansionReading) leaves the substitution out.
    if (char === '$' && next === '(') {
      begin().expanded ||= !powershell;
      const body = readParenBody(command, i + 2, powershell);
      substitutions.push(body.inner);
      i = body.end;
      continue;
    }
    if (char === '`') {
      if (powershell) {
        add(next === undefined ? '' : next, i);
        i += 2;
      } else {
        begin().expanded = true;
        const body = readBacktickBody(command, i + 1);
        substitutions.push(body.inner);
        i = body.end;
      }
      continue;
    }
    // A POSIX backslash escapes a shell metacharacter; before an ordinary
    // character it is kept, so Windows-style `dist\app.js` still reads as a path.
    if (!powershell && char === '\\' && next !== undefined && ` \t'"\\$\`${OPERATOR_CHARS}`.includes(next)) {
      add(next, i);
      i += 2;
      continue;
    }
    // PowerShell parentheses group an expression inside the same command
    // (`Get-Content -Path ("node_modules")`), so they only end a word.
    if (powershell && (char === '(' || char === ')')) {
      flush();
      i++;
      continue;
    }
    if (OPERATOR_CHARS.includes(char)) {
      flush();
      const op = command.slice(i).match(/^(<<<|<<-|<<|&>>|&>|>>|>&|>\||<&|&&|\|\||\|&|;;|[&|;()<>])/)[0];
      tokens.push(i < expansionEnd ? { type: 'op', text: op, inExpansion: true } : { type: 'op', text: op });
      i += op.length;
      if (!powershell && op === '(' && (arithmeticDepth > 0 || command[i] === '(')) {
        arithmeticDepth++;
      } else if (op === ')' && arithmeticDepth > 0) {
        arithmeticDepth--;
      } else if (arithmeticDepth === 0 && expansion.depth === 0 && (op === '<<' || op === '<<-')) {
        const heredoc = readHeredocDelimiter(command, i, op === '<<-');
        if (heredoc.word) pendingHeredocs.push(heredoc);
        i = heredoc.end;
      }
      continue;
    }
    if (char === '$') {
      const pairEnd = readDollar(i, false);
      if (pairEnd !== -1) {
        i = pairEnd;
        continue;
      }
    }
    add(char, i);
    i++;
  }
  flush();
  return { tokens, substitutions, tooDeep: readingContext.tooDeep };
}

/**
 * The quoted array-subscript substitutions of a POSIX command line (see
 * collectSubscriptSubstitutions), for checkers with their own path reading.
 * @param {string} command
 * @returns {(string[]|null)} null when expansions nest too deeply to read;
 *   the caller fails closed
 */
function quotedSubscriptSubstitutions(command) {
  const found = [];
  // Only a `$(` or a backtick can start a substitution; skip the tokenizer
  // for the common segment that has neither.
  if (!command.includes('$(') && !command.includes('`')) return found;
  const { tokens, tooDeep } = tokenizeShell(command, false);
  if (tooDeep) return null;
  for (const tok of tokens) {
    if (tok.subscriptSubstitutions) for (const inner of tok.subscriptSubstitutions) found.push(inner);
  }
  return found;
}

/**
 * Split a `--flag=value` word into its flag and value.
 * @param {string} text
 * @returns {{ flag: string, value: (string|null) }}
 */
function splitFlagValue(text) {
  const eq = text.indexOf('=');
  if (!text.startsWith('-') || eq === -1) return { flag: text, value: null };
  return { flag: text.slice(0, eq), value: text.slice(eq + 1) };
}

/**
 * The paths a raw command word can name. A POSIX backslash before an ordinary
 * character is kept by the tokenizer so `dist\app.js` still reads as a
 * Windows path, but Bash removes it (`node\_modules` opens `node_modules`),
 * so a word with a backslash is also checked with its escapes removed.
 *
 * @param {string} raw - Word as the tokenizer produced it
 * @param {boolean} powershell - PowerShell dialect (backtick escapes)
 * @returns {string[]} Normalized candidate paths
 */
function pathCandidates(raw, powershell) {
  const normalized = normalizeExtractedPath(raw);
  if (powershell || typeof raw !== 'string' || !raw.includes('\\')) return [normalized];
  const unescaped = normalizeExtractedPath(raw.replace(/\\([\s\S])/g, '$1'));
  return unescaped && unescaped !== normalized ? [normalized, unescaped] : [normalized];
}

/**
 * The command's words under one of EXPANSION_READINGS, or null when that
 * reading changes no word. A word that continues an expansion (`continues`)
 * joins the word before it, and an operator inside an expansion is dropped,
 * so `ls ${x/(/}dist` reads `ls dist`. A reading is split where an unquoted
 * expansion yielded a blank (FIELD_BREAK), even next to quoted text
 * (`"x"${x:- dist}` reads `x` and `dist`), and an empty word is dropped
 * unless quoted text kept it, as bash splits and removes the words an
 * unquoted expansion yields. A `;` before the reading starts a fresh
 * command, so one pass over the original words and every reading keeps each
 * in its own command context.
 * @param {Array<{type: string, text: string, quoted?: boolean, readings?: string[], continues?: boolean, inExpansion?: boolean}>} tokens
 * @param {number} r - Index into EXPANSION_READINGS
 * @returns {Array<object>|null}
 */
function expansionReading(tokens, r) {
  const changed = tok => tok.readings && (r === 0 || tok.readings[r] !== tok.readings[0]);
  if (!tokens.some(changed)) return null;
  const words = [{ type: 'op', text: ';' }];
  let pending = null;
  const flushPending = () => {
    if (!pending) return;
    const pieces = pending.text.split(new RegExp(`${FIELD_BREAK}+`)).filter(Boolean);
    if (pieces.length === 0 && (!pending.expanded || pending.tok.quoted)) pieces.push('');
    for (const text of pieces) words.push({ ...pending.tok, text, expanded: pending.expanded });
    pending = null;
  };
  for (const tok of tokens) {
    if (tok.type === 'op') {
      if (tok.inExpansion) continue;
      flushPending();
      words.push(tok);
      continue;
    }
    const text = tok.readings ? tok.readings[r] : tok.text;
    if (tok.continues && pending) {
      pending.text += text;
      if (tok.readings) pending.expanded = true;
      if (tok.quoted) pending.tok = { ...pending.tok, quoted: true };
      continue;
    }
    flushPending();
    pending = { tok, text, expanded: Boolean(tok.readings) };
  }
  flushPending();
  return words;
}

/**
 * Extract path-like segments from a Bash command string.
 *
 * The command is split into shell words first (see tokenizeShell), so quotes
 * pair only with their own type and an apostrophe inside a double-quoted path
 * cannot reach into later arguments.
 *
 * Uses pipe-segment-aware command context: for filesystem commands (cd, cat, ls, rm, etc.)
 * bare blocked directory names are extracted with priority. For non-filesystem commands
 * (echo, sed, etc.) only tokens that structurally look like paths are extracted,
 * preventing false positives on search terms and string arguments. grep, rg, ag and ack
 * operands are read by position: the pattern operand is a search term, and every later
 * operand is a path, bare blocked names included. Values of free-text
 * flags (-m, --body, --repro, ... on git/gh/ak and similar) and quoted echo/printf
 * arguments are text, never paths. Inline scripts (`node -e "..."`) are treated as text
 * too, so a script that reads a blocked file itself is not detected. Redirect targets
 * (`> dist/x`) are always checked. A word with a parameter expansion is also
 * checked under each of EXPANSION_READINGS, since its value is unknown
 * (`ls dist${x}` can list `dist`, `ls ${x:-dist}` lists `dist`).
 *
 * PowerShell commands additionally recognize the filesystem cmdlets and their
 * aliases (Get-ChildItem node_modules, gc dist\app.js), Select-String's
 * -Pattern as a search term, and the `-Path:value` single-token form.
 *
 * @param {string} command - The command string
 * @param {Object} [options]
 * @param {string} [options.dialect] - 'posix' (default) or 'powershell'
 * @returns {string[]} Array of extracted paths
 */
function extractFromCommand(command, options = {}) {
  if (!command || typeof command !== 'string') {
    return [];
  }

  const powershell = options.dialect === POWERSHELL_DIALECT;
  const isFilesystemCommand = name => FILESYSTEM_COMMANDS.includes(name)
    || (powershell && POWERSHELL_FILESYSTEM_COMMANDS.includes(name));
  const isPatternArgCommand = name => PATTERN_ARG_COMMANDS.includes(name)
    || (powershell && POWERSHELL_PATTERN_ARG_COMMANDS.includes(name));
  const isPatternFlag = flag => isExcludeFlag(flag, powershell) || PATTERN_ARG_FLAGS.includes(flag)
    || (powershell && POWERSHELL_PATTERN_ARG_FLAGS.includes(powerShellParameterName(flag)));
  const paths = [];
  // Append one at a time: push(...array) overflows the stack on a large array.
  const addAll = items => { for (const item of items) paths.push(item); };
  const addPath = raw => addAll(pathCandidates(raw, powershell));

  // Whether the command (or the one holding this substitution) defines a
  // function named test, [ or [[: its operands are then checked as usual.
  const testCommandsRedefined = Boolean(options.testCommandsRedefined) || definesTestCommand(command);
  const ownsTestState = !options.testState;
  const testState = options.testState || createTestOperandState();
  const { tokens, substitutions, tooDeep } = tokenizeShell(command, powershell);
  if (tooDeep) {
    throw new Error(`parameter expansions are nested too deeply to check (more than ${MAX_EXPANSION_DEPTH})`);
  }

  // One token budget for the command and every substitution in it.
  const tokenBudget = options.tokenBudget || { remaining: MAX_COMMAND_TOKENS };
  tokenBudget.remaining -= tokens.length + substitutions.length;
  if (tokenBudget.remaining < 0) {
    throw new Error(`command has too many words to check (more than ${MAX_COMMAND_TOKENS})`);
  }

  // A command substitution runs as a command of its own. Past the nesting cap
  // its text is checked whole, so deep nesting cannot overflow the stack.
  const depth = options.substitutionDepth || 0;
  const checkSubstitution = inner => {
    if (depth >= MAX_SUBSTITUTION_DEPTH) {
      for (const word of inner.split(/[\s;&|()<>'"$\x60]+/)) {
        if (--tokenBudget.remaining < 0) throw new Error('command has too many words to check');
        if (word) addPath(word);
      }
    } else {
      addAll(extractFromCommand(inner, { ...options, tokenBudget, substitutionDepth: depth + 1, testCommandsRedefined, testState }));
    }
  };
  for (const inner of substitutions) checkSubstitution(inner);
  // Quoted substitutions a word may run when read as an array subscript,
  // checked once per word (a reading copies the word and shares the list).
  const checkedSubscripts = new Set();

  // Track command context per pipe segment
  let commandName = null;
  // The search command `commandName` names, computed once per command word:
  // recomputing it for every token costs time in the word's length each time.
  let searchNameFor = null;
  let searchName = null;
  const currentSearchName = () => {
    if (commandName === null) return null;
    if (searchNameFor !== commandName) {
      searchNameFor = commandName;
      searchName = searchCommandName(commandName);
    }
    return searchName;
  };
  let isFsCommand = false;
  let skipNextToken = false;
  let nextIsPathValue = false;
  let nextIsPattern = false;
  let nextIsRedirectTarget = false;
  let wrapper = null;
  let wrapperPositionals = 0;
  let startTitleSeen = false;
  // grep/rg operand reading: how many operands so far, whether an option
  // supplied the pattern, and whether `--` ended the options.
  let searchOperands = 0;
  let searchPatternSupplied = false;
  let searchOptionsEnded = false;
  let searchOptionValueNext = false;
  // Inside the operands of test, [ or [[, and the word that ends them there
  // (null: the end of the command). A reserved word (`if`, `!`, `do`, ...)
  // keeps the next word in command position, so `if [ -d x ]` is a test too.
  // segmentWords counts every word of the current simple command, assignments,
  // wrappers and redirect targets included: `[[` is a keyword only as its
  // first word or right after a reserved word.
  let inTestOperands = false;
  let testCloser = null;
  let afterReservedWord = false;
  let segmentWords = 0;
  const isTextFlag = flag => TEXT_FLAG_COMMANDS.includes(commandName) && TEXT_ARG_FLAGS.includes(flag);

  const resetSegment = () => {
    inTestOperands = false;
    testCloser = null;
    afterReservedWord = false;
    segmentWords = 0;
    commandName = null;
    isFsCommand = false;
    skipNextToken = false;
    nextIsPathValue = false;
    nextIsPattern = false;
    nextIsRedirectTarget = false;
    wrapper = null;
    wrapperPositionals = 0;
    startTitleSeen = false;
    searchOperands = 0;
    searchPatternSupplied = false;
    searchOptionsEnded = false;
    searchOptionValueNext = false;
  };

  const addIfPath = value => {
    if (isBlockedDirName(value.trim()) || looksLikePath(value)) addPath(value);
  };

  // Read one option of a grep-family command: note whether it supplies the
  // pattern and consume the value it takes, so operands are counted right.
  const readSearchOption = token => {
    if (token === '--') {
      searchOptionsEnded = true;
      return;
    }
    const name = currentSearchName();
    const kinds = SEARCH_PATTERN_OPTIONS[name];
    const valueOptions = SEARCH_VALUE_OPTIONS[name];
    // An option value is not an operand, but it is still checked as a path
    // when it looks like one, and as a path whatever it looks like when the
    // command opens it as a file.
    const takeValue = option => {
      if (SEARCH_FILE_VALUE_OPTIONS.includes(option) && valueOptions.includes(option)) nextIsPathValue = true;
      else searchOptionValueNext = true;
    };
    if (token.startsWith('--')) {
      const { flag, value } = splitFlagValue(token);
      const kind = kinds[flag];
      if (kind) searchPatternSupplied = true;
      if (value !== null) {
        if (kind === 'file' || (SEARCH_FILE_VALUE_OPTIONS.includes(flag) && valueOptions.includes(flag))) addIfPath(value);
        else if (!isExcludeFlag(flag, powershell) && !kind && looksLikePath(value)) addPath(value);
        return;
      }
      if (kind === 'pattern') nextIsPattern = true;
      else if (kind === 'file') nextIsPathValue = true;
      else if (isExcludeFlag(flag, powershell)) skipNextToken = true;
      else if (valueOptions.includes(flag)) takeValue(flag);
      return;
    }
    // A short cluster (`-rn`, `-rne`, `-A3`, `-efoo`): the first letter that
    // takes a value takes the rest of the word, or the next word.
    for (let index = 1; index < token.length; index += 1) {
      const option = `-${token[index]}`;
      const kind = kinds[option];
      if (kind) searchPatternSupplied = true;
      if (!(kind && kind !== 'none') && !valueOptions.includes(option)) continue;
      const rest = token.slice(index + 1);
      if (rest) {
        if (kind === 'file' || (!kind && SEARCH_FILE_VALUE_OPTIONS.includes(option))) addIfPath(rest);
        else if (!kind && looksLikePath(rest)) addPath(rest);
      } else if (kind === 'pattern') {
        nextIsPattern = true;
      } else if (kind === 'file') {
        nextIsPathValue = true;
      } else {
        takeValue(option);
      }
      return;
    }
  };

  const words = tokens.slice();
  for (let r = 0; r < EXPANSION_READINGS.length; r++) {
    const reading = expansionReading(tokens, r);
    if (!reading) continue;
    tokenBudget.remaining -= reading.length;
    if (tokenBudget.remaining < 0) {
      throw new Error(`command has too many words to check (more than ${MAX_COMMAND_TOKENS})`);
    }
    for (const tok of reading) words.push(tok);
  }
  // closedLater[i]: an unquoted `]]` follows word i before any operator other
  // than `&&`/`||` (each reading starts with `;`). An unclosed `[[` is a
  // syntax error, but its words are still checked as an ordinary command so a
  // missing `]]` never hides the rest of the line. One backward pass keeps
  // this linear however many `[[` the command holds.
  // In an expansion reading (words past the original tokens) `&&` and `||`
  // always end the command: a [[ there may come from an expansion's value.
  const closedLater = new Array(words.length);
  for (let i = words.length - 1, closed = false; i >= 0; i--) {
    closedLater[i] = closed;
    const word = words[i];
    if (word.type === 'op') {
      if ((word.text !== '&&' && word.text !== '||') || i >= tokens.length) closed = false;
    } else if (!word.quoted && word.text === ']]') {
      closed = true;
    }
  }
  for (const [wordIndex, tok] of words.entries()) {
    if (tok.type === 'op') {
      if (['<<<'].includes(tok.text)) {
        skipNextToken = true; // a here-string is text fed on stdin
      } else if (/^&?[<>]/.test(tok.text)) {
        // A redirect target is a file the shell opens, whatever the command.
        if (tok.text !== '<<' && tok.text !== '<<-') nextIsRedirectTarget = true;
      } else if (inTestOperands && testCloser === ']]' && wordIndex < tokens.length && (tok.text === '&&' || tok.text === '||')) {
        // `[[ -d a && -d b ]]`: these join conditions inside [[ ]] and end
        // no command, so the operands continue until `]]`.
      } else {
        resetSegment(); // command, pipe, and subshell boundaries
      }
      continue;
    }

    segmentWords += 1;
    const keywordPosition = segmentWords === 1 || afterReservedWord;
    afterReservedWord = false;

    const rawToken = tok.text;
    // Checked for every word, a commit message's included: a function can
    // shadow the command (`git(){ (( $2 )); }`), and an unquoted
    // `${a['$(cmd)']}` runs before any command does.
    if (tok.subscriptSubstitutions && !checkedSubscripts.has(tok.subscriptSubstitutions)) {
      checkedSubscripts.add(tok.subscriptSubstitutions);
      tokenBudget.remaining -= tok.subscriptSubstitutions.length;
      if (tokenBudget.remaining < 0) {
        throw new Error(`command has too many words to check (more than ${MAX_COMMAND_TOKENS})`);
      }
      for (const inner of tok.subscriptSubstitutions) checkSubstitution(inner);
    }
    if (nextIsRedirectTarget) {
      nextIsRedirectTarget = false;
      if (isBlockedDirName(rawToken.trim()) || looksLikePath(rawToken)) {
        addPath(rawToken);
      }
      continue;
    }
    const afterPatternFlag = nextIsPattern;
    nextIsPattern = false;

    // `-Path:node_modules` names its path in the same token as the parameter.
    const colonParameter = powershell ? rawToken.match(POWERSHELL_COLON_PARAMETER) : null;
    let token = colonParameter ? colonParameter[2] : rawToken;
    const isPathValue = nextIsPathValue || Boolean(colonParameter && isPowerShellPathParameter(colonParameter[1], powershell));
    nextIsPathValue = false;

    // A PowerShell -Path/-LiteralPath value is a path for every cmdlet.
    if (isPathValue && !isSkippableToken(token)) {
      const bare = token.trim();
      if (isBlockedDirName(bare) || looksLikePath(token)) {
        addPath(token);
      }
      continue;
    }
    if (colonParameter) continue;

    // Skip the value after exclude and free-text flags
    if (skipNextToken) {
      skipNextToken = false;
      continue;
    }

    // test, [ and [[ operands are never paths; redirect targets and command
    // substitutions in them are checked above as usual.
    if (inTestOperands) {
      if (!tok.quoted && testCloser !== null && token === testCloser) inTestOperands = false;
      else testState.skipped.push(token);
      continue;
    }
    // Only a literal test, [ or [[ as the first word of its command or right
    // after a reserved word starts test operands. A wrapper (`sudo test`,
    // `xargs -J test`, `time -o [`), an assignment (`FOO=1 [`) or a word that
    // holds an expansion (`$x [[`, `[${x}[`) keeps every operand checked. [[
    // is a keyword only unquoted and closed by a later `]]`.
    if (
      !powershell && !testCommandsRedefined && TEST_COMMAND_CLOSERS.has(token)
      && keywordPosition && !tok.readings && !tok.expanded
      && (token === '[[' ? !tok.quoted && closedLater[wordIndex] : true)
    ) {
      inTestOperands = true;
      testCloser = TEST_COMMAND_CLOSERS.get(token);
      if (commandName === null) commandName = token;
      continue;
    }
    // Outside test operands, an expansion may be or build a command word
    // (`$e "$f"`, `command -p $e`, `printf -v "$n" cat`, a for loop over a
    // nameref): only echo prints its words, anything else turns the skip off.
    if (!testState.expansion && (tok.readings || tok.expanded || /[$`]/.test(tok.text))
      && commandName !== 'echo') {
      testState.expansion = true;
    }
    if (keywordPosition && !powershell && !tok.quoted && !tok.readings && !tok.expanded && RESERVED_WORDS.has(token)) {
      afterReservedWord = true;
    }

    // grep/rg/ag/ack: the first operand is the pattern unless an option
    // supplied it; every later operand is a file or directory the command
    // reads, so a bare blocked name there (`grep -rn foo node_modules`) is a
    // path. The pattern itself (`npm run build | grep dist`) is not.
    const afterSearchOptionValue = searchOptionValueNext;
    searchOptionValueNext = false;
    if (currentSearchName()) {
      if (afterSearchOptionValue) {
        if (looksLikePath(token)) addPath(token);
        continue;
      }
      if (!tok.quoted && !searchOptionsEnded && token.startsWith('-') && token !== '-') {
        readSearchOption(token);
        continue;
      }
      if (!afterPatternFlag && !/^[|&<>;]/.test(token)) {
        searchOperands += 1;
        const isPattern = !searchPatternSupplied && searchOperands === 1;
        if (!isPattern && isBlockedDirName(token.trim())) {
          addPath(token.trim());
          continue;
        }
        // An operand after `--` that starts with `-` is not an option.
        if (token.startsWith('-')) continue;
      }
    }

    // cmd's `start ["title"] [/B /WAIT ...] [/D dir] app`: the title and
    // switches come before the program, and /D names the directory it runs in.
    if (commandName === null && wrapper === 'start-process' && !powershell) {
      const startDirectory = /^\/[Dd]/.test(token) ? wrapperPathOptionValue(wrapper, token) : null;
      if (startDirectory === '') {
        nextIsPathValue = true;
        continue;
      }
      if (startDirectory) {
        if (isBlockedDirName(startDirectory.trim()) || looksLikePath(startDirectory)) addPath(startDirectory);
        continue;
      }
      if (tok.quoted && !startTitleSeen && !isBlockedDirName(token.trim()) && !looksLikePath(token)) {
        startTitleSeen = true;
        continue;
      }
      const startSwitch = /^\/([A-Za-z]+)$/.exec(token);
      if (startSwitch && CMD_START_SWITCHES.has(startSwitch[1].toLowerCase())) {
        if (CMD_START_VALUE_SWITCHES.has(startSwitch[1].toLowerCase())) skipNextToken = true;
        continue;
      }
    }
    // Flags: `--exclude node_modules`, `-m "message"`, `--body=text`, ...
    if (token.startsWith('-')) {
      // A wrapper's own path option (`xargs -a list`, `env -C dir`) names a
      // file the wrapper opens, whatever runs after it.
      const wrapperPath = commandName === null && wrapper ? wrapperPathOptionValue(wrapper, token) : null;
      if (wrapperPath) {
        if (isBlockedDirName(wrapperPath.trim()) || looksLikePath(wrapperPath)) addPath(wrapperPath);
        continue;
      }
      if (wrapperPath === '') {
        nextIsPathValue = true;
        continue;
      }
      const { flag, value } = splitFlagValue(token);
      if (value !== null) {
        if (isTextFlag(flag) || isPatternFlag(flag)) continue;
        // A quoted `--out="dist/x"` value is a path; an unquoted one stays a flag.
        if (tok.quoted && looksLikePath(value)) addPath(value);
        continue;
      }
      if (isPowerShellPathParameter(token, powershell)) {
        nextIsPathValue = true;
      } else if (commandName === null && wrapper) {
        // A wrapper's own option: `sudo -u bob`, `timeout -s KILL` take a
        // value, which is not the command; none is an exclude flag.
        if (wrapperOptionTakesNext(wrapper, token)) skipNextToken = true;
      } else if (isTextFlag(token) || isExcludeFlag(token, powershell)) {
        skipNextToken = true;
      } else if (isPatternFlag(token)) {
        nextIsPattern = true;
      }
      continue;
    }

    // Environment assignments and wrappers (sudo, env, time, ...) come before the command.
    if (commandName === null && /^\w+=/.test(token)) {
      const value = token.slice(token.indexOf('=') + 1);
      if (tok.quoted && looksLikePath(value)) addPath(value);
      continue;
    }
    // bash removes a backslash escape from the command name (`e\nv`, `\c\at`).
    // The tokenizer keeps it so Windows paths still read as paths, so it is
    // removed only where that names a command this extractor knows.
    if (commandName === null && !powershell && !tok.quoted && token.includes('\\')) {
      const unescaped = unescapeShellWord(token);
      const name = unescaped.toLowerCase();
      if (wrapperName(unescaped) || isFilesystemCommand(name) || isCommandKeyword(unescaped)) token = unescaped;
    }
    const tokenWrapper = commandName === null && !tok.quoted && !powershell ? wrapperName(token) : null;
    if (tokenWrapper || (commandName === null && !tok.quoted && COMMAND_WRAPPERS.includes(token.toLowerCase()))) {
      // A wrapper run from a path (`./dist/env`, `node_modules/.bin/xargs`)
      // is a program in that directory, so the path is checked too.
      if (/[\/\\]/.test(token) && (isBlockedDirName(token.trim()) || looksLikePath(token))) addPath(token);
      wrapper = tokenWrapper || token.toLowerCase();
      wrapperPositionals = wrapperPositionalCount(wrapper);
      continue;
    }
    // `chroot NEWROOT`, `taskset MASK`, `chrt PRIO` come before the command.
    // The new root is a directory the command runs in, so it is a path.
    if (commandName === null && wrapperPositionals > 0) {
      wrapperPositionals--;
      if (wrapper === 'chroot' && (isBlockedDirName(token.trim()) || looksLikePath(token))) addPath(token);
      continue;
    }

    if (tok.quoted) {
      // Quoted words keep spaces in real paths. A quoted argument is only a
      // path where the command takes a path: arguments to filter/pattern
      // commands, pattern-flag values, and text to print are not.
      if (commandName === null) {
        commandName = token.toLowerCase();
        isFsCommand = isFilesystemCommand(commandName);
        if (isFsCommand) continue;
      } else {
        if (/^s[\/|@#,]/.test(token)) continue; // sed/awk substitution
        if (isPatternArgCommand(commandName) || TEXT_ARG_COMMANDS.includes(commandName)) continue;
        if (afterPatternFlag) continue;
        const bare = token.trim();
        if (isFsCommand && isBlockedDirName(bare)) {
          addPath(bare);
          continue;
        }
      }
      if (looksLikePath(token)) {
        addPath(token);
      }
      continue;
    }

    // Skip operators glued to words and numeric values
    if (isSkippableToken(token)) continue;

    // Determine the command for this pipe segment (first non-flag token)
    if (commandName === null) {
      commandName = token.toLowerCase();
      isFsCommand = isFilesystemCommand(commandName);
      // Skip the command word itself
      if (isCommandKeyword(token) || isFsCommand) continue;
      // Non-keyword command (e.g., ./script.sh) — fall through to path check
    }

    // For filesystem commands, extract blocked dir names with priority.
    // "cd build", "ls dist", "cat node_modules/..." — "build"/"dist" are paths here.
    if (isFsCommand && isBlockedDirName(token)) {
      addPath(token);
      continue;
    }

    // Skip common non-path command words
    if (isCommandKeyword(token)) continue;

    // Unquoted sed/awk substitution or address expressions (s/pat/repl/,
    // s|pat|repl|, ...) are structurally never real paths. An unquoted
    // argument to a filter command is NOT exempted in general, since an
    // unquoted trailing argument is usually the real target file.
    if (commandName && isPatternArgCommand(commandName) && /^s[\/|@#,]/.test(token)) {
      continue;
    }

    // Check if it looks like a path
    if (looksLikePath(token)) {
      addPath(token);
    }
  }

  if (ownsTestState) addAll(testOperandPaths(testState, powershell));
  return paths;
}

/**
 * Resolve the command context that governs a quoted string at a given index.
 *
 * Only the current pipe/compound segment is considered — the text after the
 * last &&, ||, ;, |, or newline boundary preceding the quote — so a quoted arg
 * is classified by the command it actually belongs to. On pathological quoting
 * the split can land inside an earlier quoted string and misresolve the
 * governing command; the usual outcome is a non-command token, which preserves
 * extraction rather than suppressing it.
 *
 * @param {string} command - Full command string
 * @param {number} index - Start index of the opening quote in `command`
 * @param {Object} [options]
 * @param {string} [options.dialect] - 'posix' (default) or 'powershell'
 * @returns {{ command: (string|null), precededByPatternFlag: boolean, precededByPathParameter: boolean }}
 */
function quotedArgContext(command, index, options = {}) {
  const prefix = command.slice(0, index);
  const segments = prefix.split(/&&|\|\||;|\||\n/);
  const segment = segments[segments.length - 1];
  const words = segment.trim().split(/\s+/).filter(Boolean);

  let commandName = null;
  for (const word of words) {
    if (/^\w+=/.test(word)) continue;              // env assignment (KEY=value)
    if (COMMAND_WRAPPERS.includes(word)) continue; // sudo/env/time/...
    if (word.startsWith('-')) continue;            // flags
    commandName = word.toLowerCase();
    break;
  }

  // The flag immediately before the quote (with a trailing `=` stripped so the
  // `--exclude="..."` and `--exclude "..."` forms both match).
  const powershell = options.dialect === POWERSHELL_DIALECT;
  const lastWord = words.length ? words[words.length - 1] : '';
  const normalizedFlag = lastWord.replace(/=$/, '');
  const precededByPatternFlag =
    isExcludeFlag(normalizedFlag, powershell) || PATTERN_ARG_FLAGS.includes(normalizedFlag) ||
    (powershell && POWERSHELL_PATTERN_ARG_FLAGS.includes(powerShellParameterName(normalizedFlag)));
  const precededByPathParameter = isPowerShellPathParameter(normalizedFlag, powershell);

  return { command: commandName, precededByPatternFlag, precededByPathParameter };
}

// Common blocked directory names that should be extracted even if they
// match command keywords (e.g., "build" is both a subcommand and a dir name)
// Keep in sync with DEFAULT_PATTERNS in pattern-matcher.cjs
const BLOCKED_DIR_NAMES = [
  'node_modules', '__pycache__', '.git', 'dist', 'build',
  '.next', '.nuxt', '.venv', 'venv', 'vendor', 'target', 'coverage'
];

/**
 * Check if token is exactly a blocked directory name
 * This takes priority over command keyword filtering
 *
 * @param {string} token - Token to check
 * @returns {boolean}
 */
function isBlockedDirName(token) {
  return BLOCKED_DIR_NAMES.includes(token);
}

/**
 * Check if a string looks like a file path
 *
 * @param {string} str - String to check
 * @returns {boolean}
 */
function looksLikePath(str) {
  if (!str || str.length < 2) return false;

  // Contains path separator
  if (str.includes('/') || str.includes('\\')) return true;

  // Starts with relative path indicator
  if (str.startsWith('./') || str.startsWith('../')) return true;

  // Has file extension (likely a file)
  if (/\.\w{1,6}$/.test(str)) return true;

  // Looks like a directory path
  if (/^[a-zA-Z0-9_-]+\//.test(str)) return true;

  return false;
}

/**
 * Check if token should be skipped (flags, operators)
 *
 * @param {string} token - Token to check
 * @returns {boolean}
 */
function isSkippableToken(token) {
  // Flags
  if (token.startsWith('-')) return true;

  // Shell operators
  if (['|', '||', '&&', '>', '>>', '<', '<<', '&', ';'].includes(token)) return true;
  if (token.startsWith('|') || token.startsWith('>') || token.startsWith('<')) return true;
  if (token.startsWith('&')) return true;

  // Numeric values
  if (/^\d+$/.test(token)) return true;

  return false;
}

/**
 * Check if token is a common command keyword (not a path)
 *
 * @param {string} token - Token to check
 * @returns {boolean}
 */
function isCommandKeyword(token) {
  const keywords = [
    // Shell commands
    'echo', 'cat', 'ls', 'cd', 'rm', 'cp', 'mv', 'find', 'grep', 'head', 'tail',
    'wc', 'du', 'tree', 'touch', 'mkdir', 'rmdir', 'pwd', 'which', 'env', 'export',
    'source', 'bash', 'sh', 'zsh', 'true', 'false', 'test', 'xargs', 'tee', 'sort',
    'uniq', 'cut', 'tr', 'sed', 'awk', 'diff', 'chmod', 'chown', 'ln', 'file',

    // Package managers and their subcommands
    'npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'node',
    'run', 'build', 'test', 'lint', 'dev', 'start', 'install', 'ci', 'exec',
    'add', 'remove', 'update', 'publish', 'pack', 'init', 'create',

    // Build tools
    'tsc', 'esbuild', 'vite', 'webpack', 'rollup', 'turbo', 'nx',
    'jest', 'vitest', 'mocha', 'eslint', 'prettier',

    // Git
    'git', 'commit', 'push', 'pull', 'merge', 'rebase', 'checkout', 'branch',
    'status', 'log', 'diff', 'add', 'reset', 'stash', 'fetch', 'clone',

    // Docker
    'docker', 'compose', 'up', 'down', 'ps', 'logs', 'exec', 'container', 'image',

    // Misc
    'sudo', 'time', 'timeout', 'watch', 'make', 'cargo', 'python', 'python3', 'pip',
    'ruby', 'gem', 'go', 'rust', 'java', 'javac', 'mvn', 'gradle'
  ];

  return keywords.includes(token.toLowerCase());
}

/**
 * Normalize an extracted path
 * - Remove surrounding quotes
 * - Normalize path separators to forward slash
 *
 * @param {string} path - Path to normalize
 * @returns {string} Normalized path
 */
function normalizeExtractedPath(path) {
  if (!path) return '';

  let normalized = path.trim();

  // Remove surrounding quotes
  if ((normalized.startsWith('"') && normalized.endsWith('"')) ||
      (normalized.startsWith("'") && normalized.endsWith("'"))) {
    normalized = normalized.slice(1, -1);
  }

  // Strip shell metacharacters from edges (backticks, parens, braces)
  normalized = normalized.replace(/^[`({\[]+/, '').replace(/[`)};\]]+$/, '');

  // Normalize path separators to forward slash
  normalized = normalized.replace(/\\/g, '/');

  // Remove trailing slash for consistency
  if (normalized.endsWith('/') && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

module.exports = {
  extractFromToolInput,
  extractFromCommand,
  definesTestCommand,
  createTestOperandState,
  testOperandPaths,
  tokenizeShell,
  quotedSubscriptSubstitutions,
  quotedArgContext,
  looksLikePath,
  isSkippableToken,
  isCommandKeyword,
  isBlockedDirName,
  normalizeExtractedPath,
  readHeredocDelimiter,
  unmodelledHeredocs,
  skipHeredocBodies,
  substitutionReadingOn,
  withBaseSubstitutionReading,
  collectHeredocSubstitutions,
  readBacktickBody,
  createExpansionTracker,
  startsPosixComment,
  COMMENT_START_AFTER,
  BLOCKED_DIR_NAMES,
  EXCLUDE_FLAGS,
  FILESYSTEM_COMMANDS,
  PATTERN_ARG_COMMANDS,
  PATTERN_ARG_FLAGS,
  TEXT_ARG_FLAGS,
  TEXT_ARG_COMMANDS,
  MAX_COMMAND_TOKENS,
  POWERSHELL_FILESYSTEM_COMMANDS,
  POWERSHELL_PATTERN_ARG_COMMANDS
};
