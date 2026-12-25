/**
 * hook-logger.cjs - Zero-dependency structured logger for hooks
 *
 * Logs to $PI_KIT_HOOK_LOG_DIR, default $PI_KIT_HOME/logs (~/.pi/agent/pi-light-kit/logs),
 * as hook-log.jsonl (JSON Lines). Auto-creates the directory and rotates (1000 lines max → 500 last)
 * The log holds hook targets such as file paths, so it is created owner-only
 * (0600). A lock left behind by a hook stopped mid-write is replaced once it
 * is older than LOCK_STALE_MS, so later hooks neither wait for it nor skip
 * rotation.
 * Uses only Node builtins (fs, path) — no external dependencies
 *
 * Export: logHook(hookName, data), createHookTimer(hookName, baseData), logHookCrash(hookName, error, data)
 */

const fs = require('fs');
const path = require('path');

const os = require('os');

/** Hook log directory: PI_KIT_HOOK_LOG_DIR, else <PI_KIT_HOME>/logs (never inside the package checkout). */
function resolveLogDir(environment = process.env) {
  if (environment.PI_KIT_HOOK_LOG_DIR) return environment.PI_KIT_HOOK_LOG_DIR;
  const kitHome = environment.PI_KIT_HOME || path.join(os.homedir(), '.pi', 'agent', 'pi-light-kit');
  return path.join(kitHome, 'logs');
}

const LOG_DIR = resolveLogDir();
const LOG_FILE = path.join(LOG_DIR, 'hook-log.jsonl');
const LOCK_FILE = path.join(LOG_DIR, 'hook-log.lock');
const MAX_LINES = 1000;
const TRUNCATE_TO = 500;
const LOCK_TIMEOUT_MS = 250;
const LOCK_RETRY_MS = 10;
// A log write takes milliseconds; a lock this old belongs to a stopped hook.
const LOCK_STALE_MS = 5000;
const MAX_TARGET_CHARS = 200;
const LOG_FILE_MODE = 0o600;

function sleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function withLogLock(fn) {
  ensureLogDir();
  const startedAt = Date.now();

  while (Date.now() - startedAt < LOCK_TIMEOUT_MS) {
    let fd;
    try {
      fd = fs.openSync(LOCK_FILE, 'wx');
      try {
        return fn();
      } finally {
        try { fs.closeSync(fd); } catch (_) {}
        try { fs.unlinkSync(LOCK_FILE); } catch (_) {}
      }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error;
      }
      if (removeStaleLock()) continue;
      sleep(LOCK_RETRY_MS);
    }
  }

  return null;
}

/**
 * Remove the lock file when it is older than LOCK_STALE_MS.
 * @returns {boolean} true when a stale lock was removed
 */
function removeStaleLock() {
  try {
    const info = fs.lstatSync(LOCK_FILE);
    if (!info.isFile() || Date.now() - info.mtimeMs < LOCK_STALE_MS) return false;
    fs.unlinkSync(LOCK_FILE);
    return true;
  } catch (_) {
    // Gone already (another hook removed it) or unreadable: retry normally.
    return false;
  }
}

/**
 * Append to the log, creating it owner-only and tightening a log that an
 * earlier version created readable by others.
 */
function appendLog(serialized) {
  fs.appendFileSync(LOG_FILE, serialized, { encoding: 'utf-8', mode: LOG_FILE_MODE });
  if (process.platform === 'win32') return;
  try {
    const info = fs.lstatSync(LOG_FILE);
    if (info.isFile() && (info.mode & 0o077) !== 0) fs.chmodSync(LOG_FILE, LOG_FILE_MODE);
  } catch (_) {
    // Logging must still proceed
  }
}

/**
 * Name a shell command for the log by its program only. Arguments and leading
 * VAR=value assignments are left out because they can carry tokens. A quoted
 * or substituted assignment (`AUTH="Bearer x" cmd`) cannot be split on blanks
 * safely, and a program word that is not a plain path is not trusted, so both
 * are logged as `(command)`.
 * @param {string} command
 * @returns {string}
 */
function commandLogLabel(command) {
  const words = String(command || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) {
    if (/['"`$\\]/.test(words[index])) return '(command)';
    index++;
  }
  const program = words[index];
  if (!program || !/^[\w./-]+$/.test(program)) return '(command)';
  const name = path.basename(program).slice(0, 40);
  return index + 1 < words.length ? `${name} (arguments omitted)` : name;
}

function boundedTarget(target) {
  const text = String(target || '');
  return text.length > MAX_TARGET_CHARS ? `${text.slice(0, MAX_TARGET_CHARS)}…` : text;
}

/**
 * Ensure log directory exists
 */
function ensureLogDir() {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    }
  } catch (_) {
    // Fail silently — never crash
  }
}

/**
 * Rotate log file if it exceeds MAX_LINES
 */
function rotateIfNeeded() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const lines = fs.readFileSync(LOG_FILE, 'utf-8').split('\n').filter(Boolean);
    if (lines.length >= MAX_LINES) {
      const truncated = lines.slice(-TRUNCATE_TO).join('\n') + '\n';
      fs.writeFileSync(LOG_FILE, truncated, 'utf-8');
    }
  } catch (_) {
    // Fail silently
  }
}

/**
 * Log a hook event
 * @param {string} hookName - Hook filename (e.g., 'scout-block')
 * @param {object} data - Log data { event?, tool?, target?, note?, dur?, status, exit?, error? }
 */
function logHook(hookName, data) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      hook: hookName,
      event: data.event || '',
      tool: data.tool || '',
      target: boundedTarget(data.target),
      note: data.note || '',
      dur: data.dur || 0,
      status: data.status || 'ok',
      exit: data.exit !== undefined ? data.exit : 0,
      error: data.error || ''
    };

    const serialized = JSON.stringify(entry) + '\n';
    const wroteWithLock = withLogLock(() => {
      appendLog(serialized);
      rotateIfNeeded();
      return true;
    });

    if (wroteWithLock === null) {
      appendLog(serialized);
    }
  } catch (_) {
    // Never crash — fail silently
  }
}

/**
 * Create a duration timer for a hook
 * @param {string} hookName - Hook filename
 * @param {object} [baseData] - Shared fields applied to every end() call
 * @returns {{ end: (data) => void }} Timer object with end() method
 */
function createHookTimer(hookName, baseData = {}) {
  const start = Date.now();
  let ended = false;
  return {
    end(data = {}) {
      if (ended) return;
      ended = true;
      const dur = Date.now() - start;
      logHook(hookName, { ...baseData, ...data, dur });
    }
  };
}

/**
 * Log a crash entry with normalized error handling.
 * @param {string} hookName
 * @param {unknown} error
 * @param {object} [data]
 */
function logHookCrash(hookName, error, data = {}) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error || 'unknown error');
  logHook(hookName, {
    ...data,
    status: 'crash',
    exit: data.exit !== undefined ? data.exit : 0,
    error: message
  });
}

module.exports = {
  LOCK_FILE,
  LOCK_STALE_MS,
  LOG_FILE,
  resolveLogDir,
  commandLogLabel,
  logHook,
  createHookTimer,
  logHookCrash
};
