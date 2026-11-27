'use strict';

/**
 * signals.cjs - Deterministic blast-radius signals for the context firewall.
 *
 * A signal is a fact about how much output a tool call can return, derived only
 * from the call itself plus `fs.statSync`. Nothing here guesses intent, and the
 * same inputs always produce the same signals, so a verdict is reproducible and
 * unit-testable.
 *
 * Three operation kinds carry blast radius:
 * - read   : whole-file reads with no offset/limit window
 * - search : pattern searches whose breadth and result bound are both loose
 * - shell  : commands that dump files, logs, or recursive trees
 */

const fs = require('fs');
const path = require('path');

const {
  SHELL_DIALECT_POSIX,
  SHELL_DIALECT_POWERSHELL,
  shellDialect,
  shellEscapeChar,
  normalizeShellCommand,
  stripCommandPrefix,
  unwrapShellExecutorWithDialect,
  isAllowedCommand,
  detectBroadPatternIssue
} = require('../scout-checker.cjs');
const { readHeredocDelimiter, collectHeredocSubstitutions } = require('../../scout-block/path-extractor.cjs');
const { readPosixExecutorBody, stripPosixWrappers, isTerminalTarget } = require('./posix-executor.cjs');

// Commands that print a whole file with no built-in bound.
const WHOLE_FILE_DUMP_COMMANDS = new Set(['cat', 'bat', 'less', 'more', 'nl']);

// Log readers that stream everything unless explicitly bounded, mapped to the
// flag that bounds them.
const LOG_STREAM_COMMANDS = {
  journalctl: ['-n', '--lines'],
  dmesg: ['-n', '--lines'],
  'docker logs': ['--tail'],
  'kubectl logs': ['--tail'],
  'docker compose logs': ['--tail']
};

// Recursive walkers that traverse everything below their starting point.
const RECURSIVE_WALK_COMMANDS = new Set(['find', 'tree']);

// PowerShell spellings of the same operations. PowerShell resolves command and
// parameter names case-insensitively and accepts any unambiguous parameter
// prefix, so commands are keyed lower-cased and parameters are matched by
// isPowerShellParameter.
const POWERSHELL_FILE_DUMP_COMMANDS = new Set(['get-content', 'gc', 'type', 'cat']);
// Get-Content parameters (with their aliases) that bound how much is read.
const POWERSHELL_READ_BOUND_PARAMETERS = ['-TotalCount', '-Head', '-First', '-Tail', '-Last'];
const POWERSHELL_LOG_STREAM_COMMANDS = {
  'get-winevent': ['-MaxEvents'],
  'get-eventlog': ['-Newest']
};
// Get-ChildItem and its aliases walk the tree only with -Recurse; -Depth bounds it.
const POWERSHELL_WALK_COMMANDS = new Set(['get-childitem', 'gci', 'dir', 'ls']);
// Final pipeline stages that bound (or discard) whatever came before them.
const POWERSHELL_BOUNDING_STAGES = {
  'select-object': ['-First', '-Last', '-Index'],
  select: ['-First', '-Last', '-Index'],
  'measure-object': [],
  measure: [],
  'out-null': []
};
// Final pipeline stages that write the output to a file, like `tee` and `>`.
const POWERSHELL_FILE_SINK_STAGES = new Set([
  'out-file', 'set-content', 'sc', 'add-content', 'ac', 'tee-object', 'tee'
]);

/**
 * Whether a PowerShell token names one of `parameters`, in any case, by any
 * unambiguous prefix of at least two letters, and in the `-Name:value` form.
 *
 * @param {string} token
 * @param {string[]} parameters - parameter names with the leading dash
 * @returns {boolean}
 */
function isPowerShellParameter(token, parameters) {
  if (!/^-[A-Za-z]/.test(token)) return false;
  const name = token.toLowerCase().replace(/:.*$/, '');
  return name.length >= 3 && parameters.some(parameter => parameter.toLowerCase().startsWith(name));
}

/**
 * An operand as PowerShell would bind it: the value of `-Path:x`, without the
 * quotes the caller wrapped it in.
 *
 * @param {string} token
 * @returns {string}
 */
function powerShellOperand(token) {
  const bound = token.match(/^-[A-Za-z][\w-]*:(.+)$/);
  const value = bound ? bound[1] : token;
  const quoted = value.match(/^(["'])(.*)\1$/);
  return quoted ? quoted[2] : value;
}

/**
 * Size a path on disk, returning null when it is missing or not a regular file.
 *
 * @param {string} target
 * @returns {number|null}
 */
function fileBytes(target) {
  try {
    const info = fs.statSync(target);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

// Short flags that take no value, per search tool. Anything outside these sets
// may consume the next token (`-C 2`, `-t json`, `-g '*.ts'`), which would shift
// the pattern into the path list, so an unknown flag keeps the warning.
const SEARCH_BOOLEAN_SHORT_FLAGS = {
  grep: 'abcHhiIlLnoqrRsUvwxzEFGPZ',
  rg: 'abcHhiIlLnoqsSuUvwxzFNP0.',
  ag: 'abcHhiilLnoqsSuUvwxzFQ0',
  ack: 'chHiIlLnoqsvwx'
};
const SEARCH_BOOLEAN_LONG_FLAGS = new Set([
  '--line-number', '--ignore-case', '--smart-case', '--case-sensitive', '--fixed-strings',
  '--word-regexp', '--line-regexp', '--invert-match', '--with-filename', '--no-filename',
  '--no-heading', '--heading', '--hidden', '--no-ignore', '--recursive', '--text',
  '--only-matching', '--quiet', '--no-messages', '--vimgrep', '--json', '--pcre2',
  '--extended-regexp', '--perl-regexp', '--basic-regexp', '--null', '--column', '--no-line-number'
]);

/**
 * True when a content search names explicit path operands and every one is an
 * existing regular file. Searching named files is bounded by those files, so
 * it is not the repository-wide walk the recursive-search signal targets.
 * The first operand is the pattern unless -e/-f/--regexp/--file supply it. Any
 * flag not known to take no value returns false: it might consume the next
 * token, and misreading the pattern as a path would hide a real broad search.
 *
 * @param {string[]} tokens - verb first
 * @param {string} cwd
 * @returns {boolean}
 */
function searchesOnlyFiles(tokens, cwd) {
  const tool = tokens[0] === 'egrep' ? 'grep' : tokens[0];
  const booleanShort = SEARCH_BOOLEAN_SHORT_FLAGS[tool] || '';
  let patternFromFlag = false;
  let endOfFlags = false;
  const operands = [];
  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (endOfFlags || !token.startsWith('-') || token === '-') {
      operands.push(token);
    } else if (token === '--') {
      endOfFlags = true;
    } else if (token === '-e' || token === '-f' || token === '--regexp' || token === '--file') {
      patternFromFlag = true;
      i++; // the next token is the pattern or pattern file, not a search path
    } else if (/^--(regexp|file)=/.test(token)) {
      patternFromFlag = true;
    } else if (token.startsWith('--')) {
      if (!SEARCH_BOOLEAN_LONG_FLAGS.has(token)) return false;
    } else {
      // A short cluster: boolean letters, optionally ending in an attached -e/-f value.
      const cluster = token.slice(1);
      let j = 0;
      while (j < cluster.length && booleanShort.includes(cluster[j])) j++;
      if (j === cluster.length) continue;
      if ((cluster[j] === 'e' || cluster[j] === 'f') && tool !== 'ack') {
        patternFromFlag = true;
        if (j === cluster.length - 1) i++;
        continue;
      }
      return false;
    }
  }
  const paths = (patternFromFlag ? operands : operands.slice(1)).map(unquote);
  return paths.length > 0 && paths.every(target => fileBytes(resolveAgainst(target, cwd)) !== null);
}

/**
 * Strip one pair of matching surrounding quotes.
 *
 * @param {string} token
 * @returns {string}
 */
function unquote(token) {
  const quoted = token.match(/^(["'])(.*)\1$/);
  return quoted ? quoted[2] : token;
}

/**
 * Resolve a possibly-relative path against the call's working directory.
 *
 * @param {string} target
 * @param {string} cwd
 * @returns {string}
 */
function resolveAgainst(target, cwd) {
  if (!target || typeof target !== 'string') return '';
  return path.isAbsolute(target) ? target : path.resolve(cwd || process.cwd(), target);
}

/**
 * Classify a tool call into the operation kind whose policy applies.
 *
 * Runtimes name their tools differently, so the name is only a hint; the shape
 * of `tool_input` decides when the name is unfamiliar.
 *
 * @param {string} toolName
 * @param {object} toolInput
 * @returns {'read'|'search'|'shell'|'other'}
 */
function classifyOperation(toolName, toolInput) {
  const name = String(toolName || '').toLowerCase();
  if (name.includes('bash') || name.includes('shell') || name.includes('terminal')) return 'shell';
  if (name.includes('grep') || name.includes('glob') || name.includes('search')) return 'search';
  if (name.includes('read')) return 'read';

  if (typeof toolInput?.command === 'string') return 'shell';
  if (typeof toolInput?.pattern === 'string') return 'search';
  if (typeof toolInput?.file_path === 'string') return 'read';
  return 'other';
}

/**
 * Signals for a whole-file read.
 *
 * A read that already carries an offset or limit is windowed by construction
 * and never flagged, however large the file is.
 */
function readSignals({ toolInput, cwd, thresholds }) {
  const filePath = toolInput?.file_path || toolInput?.path;
  if (typeof filePath !== 'string' || !filePath) return { signals: [], facts: {} };

  const hasWindow =
    Number.isFinite(Number(toolInput?.limit)) ||
    Number.isFinite(Number(toolInput?.offset)) ||
    typeof toolInput?.pages === 'string';

  const resolved = resolveAgainst(filePath, cwd);
  const bytes = fileBytes(resolved);
  const facts = { filePath, bytes, windowed: hasWindow };

  if (hasWindow || bytes === null) return { signals: [], facts };

  if (bytes >= thresholds.readBlockBytes) {
    return {
      signals: [{ id: 'read.unbounded', severity: 'block', bytes }],
      facts
    };
  }
  if (bytes >= thresholds.readWarnBytes) {
    return {
      signals: [{ id: 'read.unbounded', severity: 'warn', bytes }],
      facts
    };
  }
  return { signals: [], facts };
}

/**
 * Signals for a pattern search.
 *
 * Breadth reuses `scout-block`'s existing detector so the firewall and the
 * blocker agree on what "broad" means. Breadth alone is not a flood: it only
 * matters when the search also returns file *content* with no result bound.
 */
function searchSignals({ toolInput, thresholds }) {
  const pattern = toolInput?.pattern;
  if (typeof pattern !== 'string' || !pattern) return { signals: [], facts: {} };

  const outputMode = toolInput?.output_mode || 'files_with_matches';
  const headLimit = Number(toolInput?.head_limit);
  const bounded = Number.isFinite(headLimit) && headLimit > 0 && headLimit <= thresholds.searchHeadLimit;
  const searchPath = toolInput?.path || '.';

  let broad = false;
  try {
    broad = Boolean(detectBroadPatternIssue({ pattern, path: searchPath })?.blocked);
  } catch {
    broad = false;
  }

  const facts = { pattern, outputMode, headLimit: bounded ? headLimit : null, broad, searchPath };
  const returnsContent = outputMode === 'content';

  if (returnsContent && !bounded) {
    return {
      signals: [{ id: 'search.unbounded-content', severity: broad ? 'block' : 'warn', broad }],
      facts
    };
  }
  return { signals: [], facts };
}

/**
 * Read the token following a flag, supporting both `--tail 50` and `--tail=50`.
 *
 * @param {string[]} tokens
 * @param {string[]} flags
 * @returns {boolean} whether any of the flags is present with a value
 */
function hasBoundingFlag(tokens, flags) {
  return tokens.some((token, index) => {
    for (const flag of flags) {
      if (token === flag && tokens[index + 1] !== undefined) return true;
      if (token.startsWith(`${flag}=`) && token.length > flag.length + 1) return true;
    }
    return false;
  });
}

// cmd.exe syntax, used only to split a `cmd /c` body into its commands; each
// command is then judged in PowerShell rules like the rest of the body.
const SHELL_DIALECT_CMD = 'cmd';

/**
 * Whether the `&` at `index` ends a POSIX command (`a & b` runs `a` in the
 * background, then `b`) rather than being part of `&&`, a redirect such as
 * `2>&1`, `&>`, `<&3`, or the `|&` pipe.
 *
 * @param {string} command
 * @param {number} index
 * @returns {boolean}
 */
function isPosixBackgroundSeparator(command, index) {
  const next = command[index + 1];
  const previous = command[index - 1];
  return next !== '&' && next !== '>' && previous !== '&' && previous !== '>' &&
    previous !== '<' && previous !== '|';
}

// Characters after which a PowerShell `&` starts a command (the call operator,
// as in `$x = & tool`, `(& tool)` or `| & tool`) instead of ending one. A `;`
// already ends the pipeline, so an `&` after it opens a new one.
const POWERSHELL_CALL_OPERATOR_AFTER = new Set(['=', '(', '{', '|', ',']);

/**
 * Whether the `&` at `index` ends a PowerShell 7 command (`a & b` runs `a` as
 * a background job, then `b`) rather than being the call operator, part of
 * `&&`, or a handle redirect such as `2>&1` or `*>&1`. The call operator
 * starts a command: it opens the pipeline or follows `=`, `(`, `{`, `|` or `,`.
 *
 * @param {string} command
 * @param {number} index
 * @param {string} current - the pipeline text collected before `index`
 * @returns {boolean}
 */
function isPowerShellBackgroundSeparator(command, index, current) {
  const next = command[index + 1];
  const previous = command[index - 1];
  if (next === '&' || previous === '&' || previous === '>') return false;
  const before = current.trimEnd();
  return before !== '' && !POWERSHELL_CALL_OPERATOR_AFTER.has(before[before.length - 1]);
}

/**
 * Drop a leading PowerShell call operator (`& cmd`) or dot-source operator
 * (`. cmd`) and the quotes around a command name written without spaces
 * (`& 'Get-Content' x`), leaving the command the operator runs. `&&`, `./x`
 * and a quoted name that holds a space, such as a program path, are kept.
 *
 * @param {string} stage
 * @returns {string}
 */
function stripPowerShellInvocationOperator(stage) {
  const match = /^\s*(?:&(?!&)|\.(?=\s))\s*/.exec(stage);
  if (!match) return stage;
  return stage.slice(match[0].length).replace(/^(['"])([^\s'"]+)\1(?=\s|$)/, '$2');
}

/**
 * Mark each character the shell reads literally: everything inside quotes,
 * the quotes themselves, and an escape with the character it escapes. Shell
 * syntax (separators, pipes, redirects) only applies where the mark is false.
 *
 * - POSIX: `\` escapes outside quotes and inside `"..."` and ANSI-C `$'...'`;
 *   a plain `'...'` has no escape, so `'a\'` ends at its second quote.
 * - PowerShell: a backtick escapes outside quotes and inside `"..."`; `'...'`
 *   has none (a doubled `''` closes and reopens the string, same result).
 * - cmd.exe: `^` escapes outside quotes; only `"` quotes and has no escape.
 *
 * @param {string} text
 * @param {string} [dialect] - 'posix' (default), 'powershell' or 'cmd'
 * @returns {boolean[]}
 */
function literalMask(text, dialect) {
  return scanShellText(text, dialect).literal;
}

/**
 * Read `text` once in `dialect` and record what the shell reads literally.
 *
 * - `literal[i]`: see literalMask.
 * - `heredoc[i]`: POSIX heredoc text, from the newline that ends the line
 *   with `<<WORD` through the closing `WORD` line. That text is the input of
 *   the command that opened it, so it never splits a pipeline; splitPipelines
 *   hands it to that command, which judges it as a script only when it runs
 *   one (`bash <<X`). A body that never reaches its closing line
 *   (`$((1<<2))` read as a heredoc, a missing delimiter) is left as shell
 *   syntax, so it cannot hide the lines after it. A `<<` inside a comment,
 *   `((...))` or `${...}` opens no heredoc.
 * - `quotes`: the [start, end] offsets of each quoted string, both quotes
 *   included. PowerShell's doubled quote (`'it''s'`) is one string.
 *
 * @param {string} text
 * @param {string} [dialect] - 'posix' (default), 'powershell' or 'cmd'
 * @returns {{literal: boolean[], heredoc: boolean[], quotes: number[][],
 *   heredocs: Array<{opener: number, body: string, quoted: boolean}>}} `heredocs`
 *   holds each body with the offset of the `<<` that opened it and whether its
 *   delimiter word was quoted (`<<'X'`), which keeps the body from expanding
 */
function scanShellText(text, dialect) {
  const cmd = dialect === SHELL_DIALECT_CMD;
  const powerShell = dialect === SHELL_DIALECT_POWERSHELL;
  const posix = !cmd && !powerShell;
  const escape = cmd ? '^' : shellEscapeChar(dialect);
  const literal = new Array(text.length).fill(false);
  const heredoc = new Array(text.length).fill(false);
  const quotes = [];
  const heredocs = [];
  let quote = null;
  let quoteStart = -1;
  let quoteEscapes = false;
  let pendingHeredocs = [];
  // Parenthesis depth inside `((...))` / `$((...))`, where `<<` is a shift.
  let arithmeticDepth = 0;
  // Brace depth inside `${...}`, where `<<` is pattern text.
  let braceDepth = 0;
  // Bracket depth inside the old `$[...]` arithmetic, where `<<` is a shift.
  let bracketDepth = 0;
  // Every line's start offsets by its text, built on the first heredoc, so
  // finding a closing line is a lookup rather than a scan of the rest.
  let lines = null;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      literal[index] = true;
      if (quoteEscapes && char === escape && index + 1 < text.length) {
        literal[index + 1] = true;
        index += 1;
      } else if (char === quote) {
        quote = null;
        const previous = quotes[quotes.length - 1];
        if (powerShell && previous && previous[1] === quoteStart - 1 && text[quoteStart - 1] === char) {
          previous[1] = index;
        } else {
          quotes.push([quoteStart, index]);
        }
      }
      continue;
    }
    if (char === escape && index + 1 < text.length) {
      literal[index] = true;
      literal[index + 1] = true;
      index += 1;
      continue;
    }
    if (char === '"' || (char === "'" && !cmd)) {
      quote = char;
      quoteStart = index;
      quoteEscapes = char === '"' ? !cmd : posix && text[index - 1] === '$' && !literal[index - 1];
      literal[index] = true;
      continue;
    }
    if (!posix) continue;
    if (char === '#' && (index === 0 || /[\s;&|()]/.test(text[index - 1])) && !literal[index - 1]) {
      // A comment runs to the end of the line; nothing in it is shell syntax.
      while (index < text.length && text[index] !== '\n') literal[index++] = true;
      index -= 1;
    } else if (char === '$' && text[index + 1] === '{') {
      braceDepth += 1;
      index += 1;
    } else if (braceDepth > 0 && char === '}') {
      braceDepth -= 1;
    } else if (char === '$' && text[index + 1] === '[') {
      bracketDepth += 1;
      index += 1;
    } else if (bracketDepth > 0 && (char === '[' || char === ']')) {
      bracketDepth += char === '[' ? 1 : -1;
    } else if (arithmeticDepth === 0 && char === '(' && text[index + 1] === '(') {
      arithmeticDepth = 2;
      index += 1;
    } else if (arithmeticDepth > 0 && (char === '(' || char === ')')) {
      arithmeticDepth += char === '(' ? 1 : -1;
    } else if (char === '<' && text.startsWith('<<<', index)) {
      index += 2; // a here-string: its word is on the same line and opens no body
    } else if (arithmeticDepth === 0 && braceDepth === 0 && bracketDepth === 0 &&
      char === '<' && text[index + 1] === '<') {
      const dash = text[index + 2] === '-';
      const delimiter = readHeredocDelimiter(text, index + (dash ? 3 : 2), dash);
      if (delimiter.word) pendingHeredocs.push({ ...delimiter, opener: index });
      // The delimiter word's own quotes are read by the loop like any others.
      index += dash ? 2 : 1;
    } else if (char === '\n' && pendingHeredocs.length) {
      lines = lines || lineOffsets(text);
      const bodies = heredocBodies(text, index + 1, pendingHeredocs, lines);
      pendingHeredocs = [];
      if (bodies) {
        heredocs.push(...bodies.map(({ opener, quoted, start, end }) => ({ opener, quoted, body: text.slice(start, end) })));
        // The newline after the last closing line still ends the command.
        const last = bodies[bodies.length - 1].closeEnd;
        for (let body = index; body < last; body += 1) {
          literal[body] = true;
          heredoc[body] = true;
        }
        index = last - 1;
      }
    }
  }
  return { literal, heredoc, quotes, heredocs };
}

/**
 * Each line's start offsets by its exact text, and by its text without
 * leading tabs (for `<<-`), in ascending order.
 *
 * @param {string} text
 * @returns {{exact: Map<string, number[]>, tabbed: Map<string, number[]>}}
 */
function lineOffsets(text) {
  const exact = new Map();
  const tabbed = new Map();
  const add = (map, key, offset) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(offset);
  };
  for (let start = 0; start <= text.length;) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end);
    add(exact, line, start);
    add(tabbed, line.replace(/^\t+/, ''), start);
    if (newline === -1) break;
    start = newline + 1;
  }
  return { exact, tabbed };
}

/**
 * The bodies of the heredocs whose text starts at `index`, one after the
 * other, or null when one never reaches its closing line. Like the shell,
 * only an exact line closes a body: `<<-` strips leading tabs, nothing
 * strips spaces or a carriage return.
 *
 * @param {string} text
 * @param {number} index - just after the newline that ends the heredocs' command line
 * @param {Array<{word: string, dash: boolean, quoted: boolean, opener: number}>} delimiters - in the order opened
 * @param {{exact: Map<string, number[]>, tabbed: Map<string, number[]>}} lines - from lineOffsets
 * @returns {Array<{opener: number, quoted: boolean, start: number, end: number, closeEnd: number}>|null}
 *   `end` is where the closing line starts, `closeEnd` where it ends
 */
function heredocBodies(text, index, delimiters, lines) {
  const bodies = [];
  let start = index;
  for (const { word, dash, quoted, opener } of delimiters) {
    const offsets = (dash ? lines.tabbed : lines.exact).get(word) || [];
    let low = 0;
    let high = offsets.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (offsets[middle] < start) low = middle + 1;
      else high = middle;
    }
    if (low === offsets.length) return null;
    const end = offsets[low];
    const newline = text.indexOf('\n', end);
    const closeEnd = newline === -1 ? text.length : newline;
    bodies.push({ opener, quoted, start, end, closeEnd });
    start = closeEnd + 1;
  }
  return bodies;
}

/**
 * Find the outermost groupings of a command: PowerShell `(...)`, `$(...)` and
 * `@(...)`, POSIX `(...)` subshells, `$(...)` and backtick substitutions,
 * including the `$(...)` (and POSIX backtick) substitutions a double-quoted
 * string expands. Quotes inside a grouping start fresh, so the `"` of
 * `"$(Get-Content "a")"` does not close the outer string. A grouping left open
 * is not reported, so a malformed command keeps its plain split. cmd.exe
 * bodies have no groupings here.
 *
 * @param {string} text
 * @param {string} [dialect] - 'posix' (default), 'powershell' or 'cmd'
 * @returns {{start: number, end: number, opener: string, body: string, quoted: boolean}[]}
 *   `start` is the first character of the opener (`$`, `@`, `(` or a backtick),
 *   `end` the closing `)` or backtick, and `quoted` whether it sits inside a
 *   top-level double-quoted string.
 */
function findGroupings(text, dialect) {
  if (dialect === SHELL_DIALECT_CMD) return [];
  const powershell = dialect === SHELL_DIALECT_POWERSHELL;
  const escape = shellEscapeChar(dialect);
  const groupings = [];
  const stack = []; // 'paren' | 'tick' | 'dq' | 'brace'
  // Counters kept beside the stack so each character costs O(1).
  let groupDepth = 0;
  let dqDepth = 0;
  let open = null; // the outermost grouping being read
  let escapedAt = -1;

  const push = (entry, index, opener) => {
    if (entry === 'dq') {
      dqDepth += 1;
    } else {
      if (groupDepth === 0) open = { start: index - opener.length + 1, opener, quoted: dqDepth > 0 };
      groupDepth += 1;
    }
    stack.push(entry);
  };
  const pop = index => {
    const entry = stack.pop();
    if (entry === 'dq') {
      dqDepth -= 1;
      return;
    }
    groupDepth -= 1;
    if (groupDepth === 0 && open) {
      const bodyStart = open.start + open.opener.length;
      const body = text.slice(bodyStart, index);
      // A grouping that spans a line is left to the plain split: a `(` in a
      // comment or heredoc text must not hide the commands on later lines.
      if (!body.includes('\n')) groupings.push({ ...open, end: index, body });
      open = null;
    }
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const top = stack[stack.length - 1];
    if (top === 'dq') {
      if (char === escape && index + 1 < text.length) { index += 1; escapedAt = index; }
      else if (char === '"') pop(index);
      else if (char === '$' && escapedAt !== index && text[index + 1] === '(') { index += 1; push('paren', index, '$('); }
      else if (char === '`' && !powershell) push('tick', index, '`');
      continue;
    }
    if (char === escape && index + 1 < text.length) { index += 1; escapedAt = index; continue; }
    // A comment runs to the end of its line (`<# ... #>` in PowerShell); a
    // `(` inside it opens nothing.
    if (powershell && char === '<' && text[index + 1] === '#') {
      const close = text.indexOf('#>', index + 2);
      if (close === -1) break;
      index = close + 1;
      continue;
    }
    if (char === '#' && (index === 0 || /[\s;&|(]/.test(text[index - 1]))) {
      const close = text.indexOf('\n', index);
      if (close === -1) break;
      index = close;
      continue;
    }
    // Inside a parameter expansion (`${x:-(}`) a bare `(` opens nothing, but
    // a `$(...)` it holds still runs.
    if (char === '$' && text[index + 1] === '{') {
      index += 1;
      stack.push('brace');
      continue;
    }
    if (char === '}' && top === 'brace') {
      stack.pop();
      continue;
    }
    if (char === "'") {
      const close = text.indexOf("'", index + 1);
      if (close === -1) break;
      index = close;
    } else if (char === '"') {
      push('dq', index, '"');
    } else if (char === '`' && !powershell) {
      if (top === 'tick') pop(index);
      else push('tick', index, '`');
    } else if (char === '(') {
      const sigil = escapedAt === index - 1 ? '' : text[index - 1];
      const opener = (sigil === '$' || (sigil === '@' && powershell)) ? `${sigil}(` : '(';
      if (opener !== '(' || top !== 'brace') push('paren', index, opener);
    } else if (char === ')' && top === 'paren') {
      pop(index);
    }
  }
  return groupings;
}

/**
 * Mark which characters sit inside one of the outermost groupings, so the
 * splitters treat a grouping's `;`, `|` and quotes as part of one word.
 *
 * @param {string} text
 * @param {string} [dialect]
 * @returns {boolean[]}
 */
function groupedCharacters(text, dialect) {
  const grouped = new Array(text.length).fill(false);
  for (const { start, end } of findGroupings(text, dialect)) grouped.fill(true, start, end + 1);
  return grouped;
}

/**
 * Split a command into pipelines on `&&`, `||`, `;` and newlines, leaving each
 * pipeline's `|` stages intact. POSIX and PowerShell 7 also end a command at a
 * background `&`; a PowerShell `&` that starts a command is the call operator.
 * POSIX also drops heredoc text (see scanShellText) from the command that
 * opened it. The cmd dialect follows cmd.exe: a single `&` separates commands,
 * `;` does not, only `"` quotes and `^` escapes.
 *
 * `scout-checker`'s `splitCompoundCommand` also splits on `|`, which loses the
 * distinction between `cat big.log | head` (bounded) and `cat big.log; head`
 * (not). That distinction is the whole point here, so this splitter keeps it.
 * Quotes and escaped characters are respected so a separator inside a string,
 * or written as `\;`, is not a separator.
 *
 * @param {string} command
 * @param {string} [dialect] - 'posix' (default), 'powershell' or 'cmd'
 * @returns {string[]}
 */
function splitPipelines(command, dialect) {
  return splitPipelineEntries(command, dialect).map(entry => entry.pipeline);
}

/**
 * Replace each PowerShell block comment (`<# ... #>`) outside a string with
 * spaces of the same length, so a command after a leading or inline comment is
 * split and judged as if the comment were not there (`<# x #> Get-Content
 * big.log` is the same command as `Get-Content big.log`). A `<#` inside a
 * string or a `#` line comment is text. Where the reading is unsure (an
 * unclosed `<#`, a `$(...)` inside a double-quoted string) the scan stops and
 * leaves the rest as written, so it never hides more than a comment and stays
 * linear. scanShellText and findGroupings read PowerShell quotes for their own
 * purposes; keep the three in step when one changes.
 *
 * @param {string} text
 * @returns {string}
 */
function blankPowerShellBlockComments(text) {
  if (!text.includes('<#')) return text;
  let blanked = '';
  let from = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '`') {
      index += 1;
    } else if ((char === '@') && (text[index + 1] === "'" || text[index + 1] === '"') &&
      /^[ \t]*\r?\n/.test(text.slice(index + 2, index + 2 + 64))) {
      // A here-string runs to a line that starts with its closing quote and `@`.
      const close = text.indexOf(`\n${text[index + 1]}@`, index + 2);
      if (close === -1) break;
      index = close + 2;
    } else if (char === "'") {
      // `'it''s'` closes and reopens, which reads the same.
      const close = text.indexOf("'", index + 1);
      if (close === -1) break;
      index = close;
    } else if (char === '"') {
      // A `$(...)` inside the string may hold strings of its own; rather than
      // follow them, stop here and leave the rest as written.
      let close = index + 1;
      while (close < text.length && text[close] !== '"' && !(text[close] === '$' && text[close + 1] === '(')) {
        close += text[close] === '`' ? 2 : 1;
      }
      if (close >= text.length || text[close] !== '"') break;
      index = close;
    } else if (char === '<' && text[index + 1] === '#') {
      const close = text.indexOf('#>', index + 2);
      if (close === -1) break;
      blanked += text.slice(from, index) + ' '.repeat(close + 2 - index);
      from = close + 2;
      index = close + 1;
    } else if (char === '#') {
      // Any other `#` is read as a line comment, even where PowerShell would
      // not (`a#b`): a `<#` later on that line is then left as written.
      const close = text.indexOf('\n', index);
      if (close === -1) break;
      index = close;
    }
  }
  return blanked + text.slice(from);
}

/**
 * splitPipelines, keeping the heredoc text each pipeline opened as its `input`
 * and the `$(...)` and backtick substitutions its unquoted heredoc bodies run
 * as its `substitutions`.
 *
 * @param {string} text
 * @param {string} [dialect] - 'posix' (default), 'powershell' or 'cmd'
 * @returns {Array<{pipeline: string, input: string, substitutions: string[]}>}
 */
function splitPipelineEntries(text, dialect) {
  const cmd = dialect === SHELL_DIALECT_CMD;
  const powershell = dialect === SHELL_DIALECT_POWERSHELL;
  const posix = !cmd && !powershell;
  const command = powershell ? blankPowerShellBlockComments(text) : text;
  const { literal, heredoc, heredocs } = scanShellText(command, dialect);
  const grouped = groupedCharacters(command, dialect);
  const entries = [];
  let current = '';
  let from = 0;
  let next = 0;
  const end = index => {
    // Heredoc text is the input of the command whose `<<` opened it, not part
    // of any command line. Bodies are in opener order, like the commands.
    const bodies = [];
    const substitutions = [];
    while (next < heredocs.length && heredocs[next].opener < index) {
      const { opener, body, quoted } = heredocs[next];
      if (opener >= from) {
        bodies.push(body);
        // The shell expands an unquoted body (`<<X`), running its substitutions.
        if (!quoted) collectHeredocSubstitutions(body, substitutions);
      }
      next += 1;
    }
    const input = bodies.join('\n');
    entries.push({ pipeline: current.trim(), input, substitutions });
    current = '';
    from = index;
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (heredoc[index]) continue;
    // A separator inside `(...)`, `$(...)` or a backtick substitution belongs
    // to that grouping's own script, which pipelineSignals judges on its own.
    if (literal[index] || grouped[index]) {
      current += char;
      continue;
    }
    if (char === '\n' || (char === ';' && !cmd)) {
      end(index);
      continue;
    }
    if ((char === '&' && command[index + 1] === '&') || (char === '|' && command[index + 1] === '|')) {
      end(index);
      index += 1;
      continue;
    }
    // `2>&1`, `>&2` and `<&3` duplicate a handle in cmd.exe too; that `&` separates nothing.
    const cmdSeparator = cmd && command[index - 1] !== '>' && command[index - 1] !== '<';
    if (char === '&' && (cmdSeparator || (posix && isPosixBackgroundSeparator(command, index)) ||
      (powershell && isPowerShellBackgroundSeparator(command, index, current)))) {
      end(index);
      continue;
    }
    current += char;
  }
  end(command.length);

  return entries.filter(entry => entry.pipeline);
}

// Commands that read heredoc text as data: they store, send, filter or
// interpret it in a language other than shell, so its lines are not shell
// commands. Any other command (`bash`, `ssh`, `eval`, `source /dev/stdin`, a
// `{ ...; }` or `while ...; done` compound, `"$SHELL"`) may run it as a script.
const HEREDOC_DATA_COMMANDS = new Set([
  'cat', 'tee', 'echo', 'printf', 'read', 'true', ':', 'git', 'gh', 'glab', 'hg', 'jj', 'curl', 'mail',
  'wc', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'sort', 'uniq', 'head', 'tail', 'cut', 'tr', 'column',
  'base64', 'diff', 'patch', 'jq', 'yq', 'envsubst', 'sponge', 'dd', 'cp', 'install', 'crontab',
  'pbcopy', 'xclip', 'xsel', 'gpg', 'openssl',
  'python', 'node', 'deno', 'bun', 'tsx', 'ts-node', 'ruby', 'perl', 'php',
  'psql', 'mysql', 'sqlite3', 'duckdb', 'mongosh', 'redis-cli'
]);

// Words that run the command after them: their own name says nothing about
// what reads the heredoc. `NAME=value` arguments after them are skipped; a
// flag is not, since it may take a value (`sudo -u git`) or start a shell
// itself (`sudo -i`), so a runner with flags reads the text as a script.
const HEREDOC_COMMAND_RUNNERS = new Set([
  'sudo', 'env', 'nice', 'nohup', 'time', 'timeout', 'command', 'exec', 'npx', 'bunx', 'uvx'
]);
const HEREDOC_TWO_WORD_RUNNERS = /^(?:uv|poetry|pipenv|pdm|hatch)\s+run\s+|^(?:pnpm|npm|yarn)\s+(?:exec|dlx)\s+/;

/**
 * Where the substitution that starts at `index` ends in `text`, or -1 when
 * it does not end there.
 *
 * @param {string} text
 * @param {number} index - at the opening backtick, or at the `(` of `$(`
 * @returns {number} the index just past the closing `)` or backtick
 */
function substitutionEnd(text, index) {
  if (text[index] === '`') {
    const close = text.indexOf('`', index + 1);
    return close === -1 ? -1 : close + 1;
  }
  let depth = 0;
  let quote = null;
  for (let at = index; at < text.length; at += 1) {
    if (text[at] === '\\' && quote !== "'") at += 1;
    else if (quote) quote = text[at] === quote ? null : quote;
    else if (text[at] === '"' || text[at] === "'") quote = text[at];
    else if (text[at] === '(') depth += 1;
    else if (text[at] === ')' && --depth === 0) return at + 1;
  }
  return -1;
}

/**
 * The name of the command a pipeline stage runs: `cat` for `/bin/cat`,
 * `sudo tee`, `FOO=$(id -u) cat`, `{ cat`, `2>/dev/null cat`,
 * `/usr/bin/env python3.12` or `uv run python`. In `x=$(cat <<X ...)`, whose
 * substitution closes on a later line, the substituted command reads the
 * heredoc and the assignment stores its output.
 *
 * @param {string} stage
 * @returns {string}
 */
function heredocCommandName(stage) {
  let command = stage.trim();
  // Each pass strips at least one prefix; a stage with more than any real
  // command carries is read as a script rather than scanned on and on.
  for (let previous = null, passes = 0; previous !== command; passes += 1) {
    if (passes > 32) return '';
    previous = command;
    // Grouping, negation and compound keywords before the command.
    command = command.replace(/^(?:[{!(]|then|do|else|elif|if|while|until)(?:\s+|$)/, '');
    if (command !== previous) continue;
    // A redirection before the command (`2>/dev/null cat`); `<<X` is not one.
    command = command.replace(/^\d*(?:&>>?|>>?|<(?!<))\s*[^\s<>|;&]+\s+/, '');
    const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(command);
    if (assignment) {
      const value = assignment[0].length;
      if (command.startsWith('$(', value) || command[value] === '`') {
        const close = substitutionEnd(command, command[value] === '`' ? value : value + 1);
        command = close === -1
          ? command.slice(value + (command[value] === '`' ? 1 : 2))
          : command.slice(close).trim();
        if (close === -1) break;
      } else {
        command = command.replace(/^\S*?=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])*\s*/, '');
      }
      continue;
    }
    const runner = HEREDOC_TWO_WORD_RUNNERS.exec(command);
    if (runner) {
      command = command.slice(runner[0].length);
      continue;
    }
    const word = /^\S*/.exec(command)[0];
    if (HEREDOC_COMMAND_RUNNERS.has(word.split('/').pop())) {
      command = command.slice(word.length).trim();
      if (command.startsWith('-')) return '';
      command = command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '');
    }
  }
  const word = command.split(/[\s<>|;&()]/)[0];
  return word.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '').replace(/^python[\d.]*$/, 'python');
}

/**
 * The dialect a pipeline runs its heredoc text in, or null when every stage
 * only reads the text as data (`cat > s.sh <<X`, `git commit -F - <<X`).
 * A PowerShell host reads it as PowerShell; anything else as POSIX shell.
 *
 * @param {string} pipeline
 * @returns {string|null}
 */
function heredocScriptDialect(pipeline) {
  for (const stage of splitStages(pipeline, SHELL_DIALECT_POSIX)) {
    const name = heredocCommandName(stage);
    if (HEREDOC_DATA_COMMANDS.has(name)) continue;
    // `kubectl apply -f -` reads a manifest; `exec`, `oc rsh` or a plugin may run a shell.
    const verb = /^(?:kubectl|oc)$/.test(name) && /(?:^|[\s/])(?:kubectl|oc)\s+(\S+)/.exec(stage);
    if (verb && /^(?:apply|create|replace|patch|diff|delete)$/.test(verb[1])) continue;
    return /^(pwsh|powershell)$/.test(name) ? SHELL_DIALECT_POWERSHELL : SHELL_DIALECT_POSIX;
  }
  return null;
}

/**
 * Remove the backslashes a POSIX shell drops inside a double-quoted string
 * (before `"`, `\\`, `$`, a backtick or a newline), so the body of
 * `bash -c "echo \"a;b\"; cat big.log"` is read as `echo "a;b"; cat big.log`.
 *
 * @param {string} body
 * @returns {string}
 */
function unescapeDoubleQuotedBody(body) {
  return body.replace(/\\([\\"$`\n])/g, (_, char) => (char === '\n' ? '' : char));
}

// Escape sequences PowerShell decodes inside a double-quoted string.
const POWERSHELL_STRING_ESCAPES = { 0: '\0', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/**
 * The text a quoted string hands to the program it is passed to, decoded by
 * the rules of the shell that reads the quotes (the outer shell), not the
 * shell that later runs the text.
 *
 * - POSIX: `"..."` drops the backslash before `"`, `\`, `$`, a backtick or a
 *   newline; `'...'` is kept as written.
 * - PowerShell: `"..."` decodes backtick escapes and a doubled `""`; `'...'`
 *   turns a doubled `''` into one quote.
 * - cmd.exe: a quoted string has no escapes, so it is kept as written.
 *
 * @param {string} body - the text between the quotes
 * @param {string} quote
 * @param {string} outerDialect - 'posix', 'powershell' or 'cmd'
 * @returns {string}
 */
function decodeQuotedBody(body, quote, outerDialect) {
  if (outerDialect === SHELL_DIALECT_CMD) return body;
  if (outerDialect === SHELL_DIALECT_POWERSHELL) {
    if (quote === "'") return body.replace(/''/g, "'");
    return body.replace(/`([\s\S])|""/g, (match, char) => {
      if (char === undefined) return '"';
      return Object.prototype.hasOwnProperty.call(POWERSHELL_STRING_ESCAPES, char) ? POWERSHELL_STRING_ESCAPES[char] : char;
    });
  }
  return quote === '"' ? unescapeDoubleQuotedBody(body) : body;
}

// A trailing redirect that leaves stdout on the terminal: stderr to a file or
// null (`2>/dev/null`, `2>$null`, `2>"err log"`), or a handle duplicated or
// closed (`2>&1`, `>&2`, `>&-`). A stdout redirect never gets here, because
// redirectsToFile has already let that pipeline through. The blank before the
// redirect is checked apart from the pattern: a leading `\s+` would rescan a
// long run of blanks from each of its characters.
const TRAILING_STDERR_REDIRECT = /(?:(?<!\d)\d*>&(?:\d+|-)|2>>?\s*(?:"[^"]*"|'[^']*'|[^\s"'|&;<>]+))$/;

/**
 * Set aside the trailing redirects that leave stdout on the terminal, so
 * `bash -c "cat big.log" 2>&1` is still read as an executor.
 *
 * @param {string} stage
 * @returns {string}
 */
function stripTrailingStderrRedirects(stage) {
  let text = stage;
  for (;;) {
    const match = TRAILING_STDERR_REDIRECT.exec(text);
    if (!match || match.index === 0 || !/\s/.test(text[match.index - 1])) return text;
    text = text.slice(0, match.index).trimEnd();
  }
}

/**
 * Unwrap an executor (`bash -c "..."`, `pwsh -c '...'`, `cmd /c "..."`, ...)
 * whose body is one string quoted in the rules of the shell that reads the
 * stage, and decode that body the way that shell does before the inner shell
 * runs it. From the PowerShell tool, `bash -c "echo `"a;b`"; cat x"` runs
 * `echo "a;b"; cat x` in bash; from the Bash tool, `cmd /c "type \"x\" & y"`
 * runs `type "x" & y` in cmd.
 *
 * scout-checker recognises the executor itself: it is asked about the same
 * prefix with a one-word body, so the two never disagree about which
 * commands are executors. When the stage does not end in one such string
 * (an `-EncodedCommand`, an unquoted `cmd /c` body), its own reading stands.
 *
 * @param {string} stage
 * @param {string} outerDialect - 'posix', 'powershell' or 'cmd'
 * @returns {{command: string, dialect: (string|null), cmd?: boolean}}
 */
function unwrapExecutor(stage, outerDialect) {
  const text = stripTrailingStderrRedirects(String(stage || '').trim());
  const { quotes } = scanShellText(text, outerDialect);
  const last = quotes[quotes.length - 1];
  if (last && last[1] === text.length - 1 && last[0] > 0 && /\s/.test(text[last[0] - 1])) {
    const quote = text[last[0]];
    const probe = unwrapShellExecutorWithDialect(`${text.slice(0, last[0])}${quote}x${quote}`);
    if (probe.dialect && probe.command === 'x') {
      return { ...probe, command: decodeQuotedBody(text.slice(last[0] + 1, last[1]), quote, outerDialect) };
    }
  }
  const unwrapped = unwrapShellExecutorWithDialect(text);
  if (unwrapped.dialect && unwrapped.dialect !== SHELL_DIALECT_POWERSHELL && unwrapped.quote === '"') {
    return { ...unwrapped, command: unescapeDoubleQuotedBody(String(unwrapped.command || '')) };
  }
  return unwrapped;
}

/**
 * Split one pipeline into its `|` stages, respecting quotes and escapes. The
 * POSIX `|&` pipe (stdout and stderr) separates stages like `|`.
 *
 * @param {string} pipeline
 * @param {string} [dialect] - 'posix' (default), 'powershell' or 'cmd'; selects the quote and escape rules
 * @returns {string[]}
 */
function splitStages(pipeline, dialect) {
  const literal = literalMask(pipeline, dialect);
  const grouped = groupedCharacters(pipeline, dialect);
  const posix = dialect !== SHELL_DIALECT_POWERSHELL && dialect !== SHELL_DIALECT_CMD;
  const stages = [];
  let current = '';

  for (let index = 0; index < pipeline.length; index += 1) {
    const char = pipeline[index];
    if (char === '|' && !literal[index] && !grouped[index]) {
      stages.push(current);
      current = '';
      if (posix && pipeline[index + 1] === '&') index += 1;
      continue;
    }
    current += char;
  }
  stages.push(current);

  return stages.map(entry => entry.trim()).filter(Boolean);
}

/**
 * Replace every character the shell reads literally (quoted strings, their
 * quotes, escaped characters) or that sits inside a grouping, delimiters
 * included, with `_`, so text patterns only see the shell syntax of the
 * pipeline itself: a `>` inside `(...)` or `$(...)` redirects only that
 * grouping's output.
 *
 * @param {string} text
 * @param {string} [dialect] - 'posix' (default) or 'powershell'; selects the escape character
 * @returns {string}
 */
function maskQuoted(text, dialect) {
  const literal = literalMask(text, dialect);
  const grouped = groupedCharacters(text, dialect);
  return text.split('').map((char, index) => (literal[index] || grouped[index] ? '_' : char)).join('');
}

/**
 * Whether a pipeline sends its stdout to a file rather than back to the model.
 *
 * Output that never reaches context has no blast radius, so this is the single
 * strongest false-positive guard. `2>` is a stderr form and does not count as
 * a stdout redirect on its own; `&>` and `>&` send both streams to the file.
 *
 * PowerShell also writes a pipeline to a file by ending it in Out-File,
 * Set-Content, Add-Content, or Tee-Object.
 *
 * @param {string} pipeline
 * @param {string} [dialect] - 'posix' (default) or 'powershell'
 * @returns {boolean}
 */
function redirectsToFile(pipeline, dialect, depth = 0) {
  // A `>` inside quotes is text, not a redirect: in an executor
  // body (`bash -c "npm test > out; cat big.log"`) it only covers the inner
  // command it belongs to, which the body's own pipelines judge. Quoted text
  // is masked with a non-space stand-in so `> "out file"` still counts.
  const masked = maskQuoted(pipeline, dialect);
  if (dialect === SHELL_DIALECT_POWERSHELL) {
    const stages = splitStages(masked, dialect);
    const last = stages.length > 1 ? stages[stages.length - 1].split(/\s+/)[0].toLowerCase() : '';
    if (POWERSHELL_FILE_SINK_STAGES.has(last)) return true;
  }
  // Stderr redirects are blanked to the same length, so a match's offsets
  // still point at its target in the original text.
  const scanned = masked.replace(/2>\S+/g, match => ' '.repeat(match.length));
  const posix = dialect !== SHELL_DIALECT_POWERSHELL && dialect !== SHELL_DIALECT_CMD;
  for (const match of scanned.matchAll(STDOUT_FILE_REDIRECT)) {
    const start = match.index + match[0].length - match[1].length;
    const target = pipeline.slice(start, start + match[1].length);
    if (!posix || !redirectsToTerminal(target, depth)) return true;
  }
  return false;
}

// A redirect that sends stdout to a file: `>`, `>>`, `>|` and `1>` forms, and
// the POSIX `&>`, `&>>` and `>&` forms that send stdout and stderr together.
// `2>` sends only stderr, and `>&2`, `2>&1`, `>&-` duplicate or close a handle;
// so may `>&$fd` or `>&"$x"` (quoted text is masked as `_`), which therefore
// never count. The target is captured; a POSIX process substitution
// (`> >(cmd)`, masked as `>____`) is captured with its `>`.
const STDOUT_FILE_REDIRECT =
  /(?:^|[^0-9&<>])(?:1?>\||1?>>?|&>>?|1?>&(?=\s*[^\s\d&|<>;$_-]))\s*((?:>(?=_))?[^\s&|<>;]+)/g;

// How many nested process substitutions (`> >(x > >(y))`) a redirect check
// reads; a deeper one is taken to print what it reads.
const MAX_PROCESS_SUBSTITUTION_DEPTH = 4;

/**
 * Whether a POSIX redirect target hands the output back to the model: a
 * terminal device (`/dev/stdout`, `"/dev/stderr"`, `/dev/tty`, fd 1 or 2), or
 * a process substitution `>(cmd)` whose command prints what it reads, judged
 * as if the output were piped into it (`> >(cat)` floods, `> >(head)` or
 * `> >(gzip > f)` does not).
 *
 * @param {string} target - the redirect target as written
 * @param {number} depth - process substitutions already entered
 * @returns {boolean}
 */
function redirectsToTerminal(target, depth) {
  if (target.startsWith('>(')) {
    if (depth >= MAX_PROCESS_SUBSTITUTION_DEPTH) return true;
    const body = target.slice(2, -1);
    if (redirectsToFile(body, SHELL_DIALECT_POSIX, depth + 1)) return false;
    return !isTerminallyBounded(['-', ...splitStages(body)]);
  }
  return isTerminalTarget(target.replace(/^(['"])(.*)\1$/s, '$2'));
}

/**
 * Whether any short-flag cluster (`-rn`, `-li`) carries one of `letters`,
 * independent of the order the letters appear in.
 *
 * @param {string[]} tokens
 * @param {string} letters
 * @returns {boolean}
 */
function hasShortFlag(tokens, letters) {
  return tokens.some(token =>
    /^-[a-zA-Z]+$/.test(token) && [...token.slice(1)].some(letter => letters.includes(letter)));
}

// Final pipeline stages that bound whatever came before them.
const BOUNDING_STAGE_VERBS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'jq', 'column']);

/**
 * Whether a pipeline's last stage caps the volume that reaches the model.
 *
 * @param {string[]} stages
 * @param {string} [dialect] - 'posix' (default) or 'powershell'
 * @returns {boolean}
 */
function isTerminallyBounded(stages, dialect) {
  if (stages.length < 2) return false;
  const last = stripCommandPrefix(stages[stages.length - 1], dialect);
  const tokens = last.split(/\s+/).filter(Boolean);
  const verb = tokens[0];

  if (dialect === SHELL_DIALECT_POWERSHELL) {
    const key = String(verb || '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(POWERSHELL_BOUNDING_STAGES, key)) {
      const bounds = POWERSHELL_BOUNDING_STAGES[key];
      // Select-Object only bounds with -First/-Last/-Index; Measure-Object and
      // Out-Null never pass the content on.
      if (bounds.length === 0) return true;
      if (tokens.slice(1).some(token => isPowerShellParameter(token, bounds))) return true;
    }
  }

  if (BOUNDING_STAGE_VERBS.has(verb)) {
    // `sort` and `uniq` reorder without bounding; they only count when the
    // pipeline ends in something that truly caps the output.
    if (verb === 'sort' || verb === 'uniq') return false;
    return true;
  }
  // `grep -c` and `grep -l` return counts and names, not content.
  if (/^(grep|egrep|rg)$/.test(verb) && hasShortFlag(tokens, 'cl')) return true;
  return false;
}

/**
 * Size each operand of a whole-file dump and flag the ones that flood context.
 *
 * @param {object} args
 * @param {string[]} args.operands
 * @param {string} args.verb
 * @param {string} args.cwd
 * @param {object} args.thresholds
 * @param {object} [args.extra] - fields copied onto every signal
 * @returns {object[]}
 */
function fileDumpSignals({ operands, verb, cwd, thresholds, extra = {} }) {
  const signals = [];
  for (const target of operands) {
    const bytes = fileBytes(resolveAgainst(target, cwd));
    if (bytes === null) continue;
    if (bytes >= thresholds.shellDumpBlockBytes) {
      signals.push({ id: 'shell.file-dump', severity: 'block', bytes, target, verb, ...extra });
    } else if (bytes >= thresholds.shellDumpWarnBytes) {
      signals.push({ id: 'shell.file-dump', severity: 'warn', bytes, target, verb, ...extra });
    }
  }
  return signals;
}

/**
 * Signals for a PowerShell leading stage whose verb is a PowerShell file
 * reader, event-log reader, or directory walker, or null when the verb is
 * none of those and the shared checks (git, docker, grep, find, ...) apply.
 *
 * @param {object} args
 * @param {string[]} args.tokens
 * @param {string} args.cwd
 * @param {object} args.thresholds
 * @returns {object[]|null}
 */
function powerShellSignals({ tokens, cwd, thresholds }) {
  const verb = tokens[0];
  const key = String(verb || '').toLowerCase();
  const args = tokens.slice(1);
  const extra = { dialect: SHELL_DIALECT_POWERSHELL };

  if (POWERSHELL_FILE_DUMP_COMMANDS.has(key)) {
    if (args.some(token => isPowerShellParameter(token, POWERSHELL_READ_BOUND_PARAMETERS))) return [];
    const operands = args
      .filter(token => !/^-[A-Za-z]/.test(token) || /^-[A-Za-z][\w-]*:./.test(token))
      .map(powerShellOperand);
    return fileDumpSignals({ operands, verb, cwd, thresholds, extra });
  }

  if (Object.prototype.hasOwnProperty.call(POWERSHELL_LOG_STREAM_COMMANDS, key)) {
    const bounds = POWERSHELL_LOG_STREAM_COMMANDS[key];
    if (args.some(token => isPowerShellParameter(token, bounds))) return [];
    return [{ id: 'shell.log-stream', severity: 'warn', verb, boundFlag: bounds[0], ...extra }];
  }

  if (POWERSHELL_WALK_COMMANDS.has(key)) {
    const recursive = args.some(token => /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::\$true)?$/i.test(token));
    if (!recursive || args.some(token => isPowerShellParameter(token, ['-Depth']))) return [];
    return [{ id: 'shell.recursive-walk', severity: 'warn', verb, ...extra }];
  }

  return null;
}

// How many nested executor bodies (`bash -c "sh -c '...'"`) are read before
// the innermost body is judged as one command.
const MAX_EXECUTOR_DEPTH = 4;
// How many nested printed groupings (`((((cat big.log))))`) are read. Each
// level rescans its body once, so the bound keeps a hostile nesting linear
// while sitting far above anything a real command nests.
const MAX_GROUPING_DEPTH = 32;

// Commands that print their arguments, so a grouping passed to them reaches
// the console: `echo "$(cat big.log)"`, `Write-Output (Get-Content big.log)`.
// Any other command consumes its arguments (`git commit -m "$(cat msg)"`,
// `kill $(cat pid)`), so its groupings are left alone.
const POSIX_PRINT_COMMANDS = new Set(['echo', 'printf']);
const POWERSHELL_PRINT_COMMANDS = new Set([
  'write-output', 'write', 'echo', 'write-host', 'out-host', 'out-default', 'out-string'
]);

/**
 * Whether `rest` holds nothing but stderr redirects, handle duplications
 * (`2>&1`, `2>/dev/null`, `*>&1`) and stdout redirects to a console sink
 * (`>/dev/stderr`, `1>> /dev/tty`), all of which still let a grouping's output
 * reach the console. A stdout redirect to a file was ruled out before this point.
 *
 * @param {string} rest - the stage text after a grouping
 * @returns {boolean}
 */
function onlyHandleRedirects(rest) {
  const consoleSink = target => /^\/dev\/(?:stderr|stdout|tty|fd\/[12])$/.test(target);
  const words = rest.trim().split(/\s+/).filter(Boolean);
  for (let index = 0; index < words.length; index += 1) {
    if (/^[0-9*]>>?$/.test(words[index]) && index + 1 < words.length && (words[index][0] !== '1' || consoleSink(words[index + 1]))) index += 1;
    else if (/^1?>>?$/.test(words[index]) && index + 1 < words.length && consoleSink(words[index + 1])) index += 1;
    else if (!/^(?:[0-9*]?>&[0-9]|[02-9*]>>?\S+|1?>>?\/dev\/(?:stderr|stdout|tty|fd\/[12]))$/.test(words[index])) return false;
  }
  return true;
}

/**
 * The bodies of the groupings whose value a stage prints, or null when the
 * stage prints none and is judged as an ordinary command.
 *
 * A PowerShell stage that is one grouping (`(...)`, `$(...)`, `@(...)`) or one
 * double-quoted string prints its value; a POSIX `(...)` subshell runs its
 * body with the same output. A print command prints the groupings among its
 * arguments. A PowerShell grouping followed by member access or an index
 * (`(Get-Content big.log).Count`, `(...)[0]`) prints only that part, and an
 * assignment (`$x = (...)`, `x=$(cat big.log)`) prints nothing.
 *
 * @param {string} command - the stage after its prefix is stripped
 * @param {string} [dialect]
 * @returns {string[]|null}
 */
function printedGroupings(command, dialect) {
  const powershell = dialect === SHELL_DIALECT_POWERSHELL;
  const groupings = findGroupings(command, dialect);
  if (groupings.length === 0) return null;
  const bodies = list => list.map(grouping => readBody(grouping.body, dialect));

  // A POSIX subshell may follow a reserved word or a case pattern:
  // `then (cd x && cat big.log)`, `case $x in a) (cat big.log);; esac`.
  const lead = powershell ? 0 :
    (/^(?:(?:then|do|else|elif|if|while|until|!|\{)(?:\s+|(?=\())|case\s+[^\s;]+\s+in\s+|[^\s()]+\)\s*)*/.exec(command) || [''])[0].length;
  const whole = groupings.find(grouping =>
    grouping.start === lead && onlyHandleRedirects(command.slice(grouping.end + 1)));
  if (whole && (powershell ? whole.opener !== '`' : whole.opener === '(')) return bodies([whole]);
  if (powershell && /^"[^]*"$/.test(command) && groupings.every(grouping => grouping.quoted)) {
    return bodies(groupings);
  }

  // `Write-Output(...)` needs no space, and `/bin/echo`, `command echo` and a
  // module-qualified `Microsoft.PowerShell.Utility\Write-Output` still print.
  const words = /^(?:(?:command|builtin)\s+)?([^\s(]+)/.exec(command);
  if (!words) return null;
  const name = words[1].split(/[\\/]/).pop();
  const prints = powershell ? POWERSHELL_PRINT_COMMANDS.has(name.toLowerCase()) : POSIX_PRINT_COMMANDS.has(name);
  // `printf -v name` assigns instead of printing.
  if (!prints || (!powershell && name === 'printf' && /^-v/.test(command.slice(words[0].length).trim()))) return null;
  const printed = groupings
    .filter(grouping => grouping.start >= words[0].length)
    .filter(grouping => powershell ? grouping.opener !== '`' : grouping.opener !== '(')
    .filter(grouping => !powershell || grouping.quoted || !/^[.[]/.test(command.slice(grouping.end + 1)));
  return printed.length > 0 ? bodies(printed) : null;
}

/**
 * A grouping body as a script: bash reads `$(< file)` as `$(cat file)`.
 *
 * @param {string} body
 * @param {string} [dialect]
 * @returns {string}
 */
function readBody(body, dialect) {
  if (dialect === SHELL_DIALECT_POWERSHELL) return body;
  const redirect = /^[ \t]*<[ \t]*([^\s<>|&;]+)[ \t]*$/.exec(body);
  return redirect ? `cat ${redirect[1]}` : body;
}

/**
 * Signals for one pipeline: its leading stage, plus the heredoc text it runs
 * as a script (`bash <<X`), judged in that script's dialect.
 *
 * @param {object} args
 * @param {string} args.pipeline
 * @param {string} [args.input] - the heredoc text the pipeline opened
 * @returns {object[]}
 */
function pipelineSignals({ pipeline, input = '', substitutions = [], cwd, thresholds, dialect, depth = 0, groupingDepth = 0 }) {
  // A `cmd /c` command is staged in cmd.exe quote rules (only `"` quotes, `^`
  // escapes) and its command is judged in the PowerShell rules the body is read in.
  const judgeDialect = dialect === SHELL_DIALECT_CMD ? SHELL_DIALECT_POWERSHELL : dialect;

  // Output that lands in a file, or is capped by a final stage, cannot flood
  // the model's context whatever the leading command or its script is.
  if (redirectsToFile(pipeline, dialect)) return [];

  const stages = splitStages(pipeline, dialect);
  if (isTerminallyBounded(stages, judgeDialect)) return [];

  const scriptDialect = input && depth < MAX_EXECUTOR_DEPTH ? heredocScriptDialect(pipeline) : null;
  const script = scriptDialect
    ? splitPipelineEntries(input, scriptDialect).flatMap(inner =>
      pipelineSignals({ ...inner, cwd, thresholds, dialect: scriptDialect, depth: depth + 1, groupingDepth }))
    : [];
  // A command that prints the heredoc it reads (`cat <<X`) prints what the
  // substitutions of its unquoted body (`$(cat big.log)`) produce.
  const printed = !scriptDialect && substitutions.length && depth < MAX_EXECUTOR_DEPTH &&
    HEREDOC_ECHO_COMMANDS.has(heredocCommandName(stages[0]))
    ? substitutions.flatMap(body => splitPipelineEntries(body, SHELL_DIALECT_POSIX).flatMap(inner =>
      pipelineSignals({ ...inner, cwd, thresholds, dialect: SHELL_DIALECT_POSIX, depth: depth + 1, groupingDepth })))
    : [];
  return script.concat(printed, leadingStageSignals({ stages, cwd, thresholds, dialect, judgeDialect, depth, groupingDepth }));
}

// Commands that print the heredoc they read on stdin. Any other command
// (`python3 - <<X`, `psql <<X`, `git commit -F - <<X`, `echo <<X`) consumes
// or ignores it, so its substitutions' output does not reach the model.
const HEREDOC_ECHO_COMMANDS = new Set(['cat', 'tac', 'tee', 'nl', 'bat', 'less', 'more']);

/**
 * Signals for the leading stage of one pipeline whose output reaches the model.
 */
function leadingStageSignals({ stages, cwd, thresholds, dialect, judgeDialect, depth, groupingDepth }) {
  // An executor body (`bash -c "..."`) is a script of its own: split it into
  // pipelines and stages in the inner shell's dialect and judge each one, so
  // `bash -c "npm test; cat big.log"` sizes the `cat` and
  // `bash -c "cat big.log | head"` sees the bounding `head`.
  // A leading PowerShell call or dot-source operator runs the command it
  // names, quoted or not, so `& 'Get-Content' big.log` and
  // `. Get-Content big.log` are judged as `Get-Content big.log`.
  const first = dialect === SHELL_DIALECT_POWERSHELL ? stripPowerShellInvocationOperator(stages[0]) : stages[0];
  const posix = dialect !== SHELL_DIALECT_POWERSHELL && dialect !== SHELL_DIALECT_CMD;
  // A POSIX executor is read word by word, so wrappers before the shell
  // (`env A=1`, `sudo -u x`), option spellings (`-lc`, `-c --`), arguments
  // after the script (`bash -c '...' arg0`), `eval` with several words, and
  // `$'...'` or adjacent-string bodies all reach the script. Its body
  // arrives already unquoted.
  const posixBody = posix && depth < MAX_EXECUTOR_DEPTH ? readPosixExecutorBody(first) : null;
  if (posixBody) {
    const body = normalizeShellCommand(posixBody.body, SHELL_DIALECT_POSIX);
    return splitPipelineEntries(body, SHELL_DIALECT_POSIX).flatMap(inner =>
      pipelineSignals({ ...inner, cwd, thresholds, dialect: SHELL_DIALECT_POSIX, depth: depth + 1, groupingDepth }));
  }
  // Wrappers before a PowerShell or cmd executor (`sudo -u x pwsh -c ...`) or
  // a command (`sudo -u x cat f`, `timeout 30 cat f`) are read past the same
  // way; the option-blind prefix strip would leave `-u x cat f` or `30 cat f`.
  const unwrapped = unwrapExecutor((posix && stripPosixWrappers(first)) || first, dialect);
  if (unwrapped.dialect && depth < MAX_EXECUTOR_DEPTH) {
    const body = normalizeShellCommand(String(unwrapped.command || ''), unwrapped.dialect);
    // cmd.exe splits its body on its own separators (`a & b` is two commands).
    const bodyDialect = unwrapped.cmd ? SHELL_DIALECT_CMD : unwrapped.dialect;
    return splitPipelineEntries(body, bodyDialect).flatMap(inner =>
      pipelineSignals({ ...inner, cwd, thresholds, dialect: bodyDialect, depth: depth + 1, groupingDepth }));
  }
  const commandDialect = unwrapped.dialect || judgeDialect;
  const command = stripCommandPrefix(unwrapped.command || first, commandDialect);
  if (!command) return [];

  // A grouping whose value the stage prints (`(Get-Content big.log)`,
  // `Write-Output (...)`, `echo "$(cat big.log)"`) is a script of its own,
  // judged like an executor body, so a bound inside it still counts.
  const printed = printedGroupings(command, commandDialect);
  if (printed) {
    if (groupingDepth >= MAX_GROUPING_DEPTH) return [];
    return printed.flatMap(body => splitPipelines(body, commandDialect).flatMap(inner =>
      pipelineSignals({ pipeline: inner, cwd, thresholds, dialect: commandDialect, depth, groupingDepth: groupingDepth + 1 })));
  }

  const tokens = command.split(/\s+/).filter(Boolean);
  if (commandDialect === SHELL_DIALECT_POWERSHELL) {
    const powerShell = powerShellSignals({ tokens, cwd, thresholds });
    if (powerShell) return powerShell;
  }

  const verb = tokens[0];
  const twoWordVerb = tokens.length > 1 ? `${tokens[0]} ${tokens[1]}` : '';
  const logFlags = LOG_STREAM_COMMANDS[twoWordVerb] || LOG_STREAM_COMMANDS[verb];

  // Build and package-manager commands are the project's own tooling; their
  // output is the point of running them. Log subcommands are the exception:
  // `docker logs` and `kubectl logs` pass the tooling allowlist yet stream
  // without bound, which is exactly what this hook exists to catch.
  if (!logFlags) {
    try {
      if (isAllowedCommand(command, commandDialect)) return [];
    } catch { /* fall through to the signal checks */ }
  }

  const signals = [];

  // Whole-file dumps: size the operands and flag the ones that flood context.
  if (WHOLE_FILE_DUMP_COMMANDS.has(verb)) {
    const operands = tokens.slice(1).filter(token => !token.startsWith('-'));
    signals.push(...fileDumpSignals({ operands, verb, cwd, thresholds }));
  }

  // Log streams with no --tail/-n bound.
  if (logFlags && !hasBoundingFlag(tokens, logFlags)) {
    signals.push({
      id: 'shell.log-stream',
      severity: 'warn',
      verb: LOG_STREAM_COMMANDS[twoWordVerb] ? twoWordVerb : verb,
      boundFlag: logFlags[0]
    });
  }

  // Recursive walks with no depth bound. Breadth is not volume, so a walk is
  // never blocked outright — a small repository makes this harmless.
  if (RECURSIVE_WALK_COMMANDS.has(verb) && !hasBoundingFlag(tokens, ['-maxdepth', '-L'])) {
    signals.push({ id: 'shell.recursive-walk', severity: 'warn', verb });
  }

  // Recursive content search with no narrowing flag.
  if (/^(grep|egrep|rg|ag|ack)$/.test(verb)) {
    const recursive = verb !== 'grep' && verb !== 'egrep'
      ? !hasShortFlag(tokens, 'cl')
      : hasShortFlag(tokens, 'rR');
    const narrowed = hasShortFlag(tokens, 'clm') || tokens.some(token =>
      token.startsWith('--include') || token.startsWith('--exclude') ||
      token.startsWith('-m') || token.startsWith('--max-count'));
    if (recursive && !narrowed && !searchesOnlyFiles(tokens, cwd)) {
      signals.push({ id: 'shell.recursive-search', severity: 'warn', verb });
    }
  }

  // History commands that print full diffs when given no bound.
  if (verb === 'git' && ['log', 'diff', 'show'].includes(tokens[1])) {
    const bounded = tokens.some(token =>
      /^-\d+$/.test(token) || token.startsWith('--stat') || token.startsWith('--name-only') ||
      token.startsWith('--oneline') || token.startsWith('-n') || token.startsWith('--max-count'));
    if (!bounded && tokens.length <= 2) {
      signals.push({ id: 'shell.verbose-history', severity: 'warn', verb: `git ${tokens[1]}` });
    }
  }

  return signals;
}

/**
 * Signals for a shell call, evaluated per pipeline so `a && b` is judged on
 * each command rather than on the concatenated string.
 */
function shellSignals({ toolInput, cwd, thresholds, dialect }) {
  const command = toolInput?.command;
  if (typeof command !== 'string' || !command.trim()) return { signals: [], facts: {} };

  const entries = splitPipelineEntries(normalizeShellCommand(command, dialect), dialect);
  const signals = [];
  for (const entry of entries) {
    signals.push(...pipelineSignals({ ...entry, cwd, thresholds, dialect }));
  }
  return { signals, facts: { command, pipelines: entries.length } };
}

/**
 * Compute every blast-radius signal for one tool call.
 *
 * @param {object} args
 * @param {string} args.toolName
 * @param {object} args.toolInput
 * @param {string} args.cwd
 * @param {object} args.thresholds
 * @returns {{kind: string, signals: object[], facts: object}}
 */
function computeSignals({ toolName, toolInput, cwd, thresholds }) {
  const kind = classifyOperation(toolName, toolInput);
  if (kind === 'other' || !toolInput || typeof toolInput !== 'object') {
    return { kind, signals: [], facts: {} };
  }

  if (kind === 'read') return { kind, ...readSignals({ toolInput, cwd, thresholds }) };
  if (kind === 'search') return { kind, ...searchSignals({ toolInput, thresholds }) };
  return { kind, ...shellSignals({ toolInput, cwd, thresholds, dialect: shellDialect(toolName) }) };
}

module.exports = {
  computeSignals,
  classifyOperation,
  fileBytes,
  splitPipelines,
  splitStages,
  redirectsToFile,
  isTerminallyBounded,
  WHOLE_FILE_DUMP_COMMANDS,
  LOG_STREAM_COMMANDS,
  RECURSIVE_WALK_COMMANDS
};
