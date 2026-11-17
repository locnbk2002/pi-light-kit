'use strict';

/**
 * Local state of skill self-improve: consent, the event store, review
 * decisions and the record of nudges already shown.
 *
 * Everything lives under `$PI_KIT_HOME/state/self-improve/` (default
 * ~/.pi/agent/pi-light-kit), mode 0600 in a 0700 directory. Writers take one
 * short lock; a busy or broken store is an ordinary state that callers skip.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { eventProblem } = require('./self-improve-events.cjs');

const CONFIG_FILE = '.pikit.json';
const CONFIG_KEY = 'skillSelfImprove';
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_STORE_BYTES = 16 * 1024 * 1024;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_EVENTS = 5000;
const RETAIN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 600;
const LOCK_POLL_MS = 25;
const STATE_NAMES = Object.freeze(['review', 'nudge']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function kitHome(env = process.env) {
  return path.resolve(env.PI_KIT_HOME || path.join(os.homedir(), '.pi', 'agent', 'pi-light-kit'));
}

function statePaths(env = process.env) {
  const dir = path.join(kitHome(env), 'state', 'self-improve');
  return {
    dir,
    events: path.join(dir, 'events.jsonl'),
    lock: path.join(dir, '.lock'),
    review: path.join(dir, 'review.json'),
    nudge: path.join(dir, 'nudge.json'),
    config: path.join(kitHome(env), CONFIG_FILE),
  };
}

/** Nearest directory at or above `cwd` holding `.git`, or null. */
function gitRoot(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The directory that identifies the project of `cwd`. */
function projectDirectory(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  return gitRoot(resolved) || resolved;
}

/** A regular, bounded file's text; null when absent. Throws on anything else. */
function readRegularFile(file, maxBytes) {
  let info;
  try {
    info = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile()) throw new Error('not a regular file');
  if (info.size > maxBytes) throw new Error('file is too large');
  return fs.readFileSync(file, 'utf8');
}

/** The `skillSelfImprove` map of one config file, or null. Never throws. */
function configSection(file) {
  try {
    const text = readRegularFile(file, MAX_CONFIG_BYTES);
    if (text === null) return null;
    const value = JSON.parse(text);
    const section = isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, CONFIG_KEY) ? value[CONFIG_KEY] : null;
    return isPlainObject(section) ? section : null;
  } catch {
    return null;
  }
}

/**
 * Effective consent. Off unless the user config turns it on; a project config
 * can only turn it off, so it is read whatever the project's trust.
 * @returns {{ enabled: boolean, reason: 'enabled'|'user_disabled'|'project_disabled' }}
 */
function readConsent(options = {}) {
  const env = options.env || process.env;
  const user = configSection(statePaths(env).config);
  if (!user || user.enabled !== true) return { enabled: false, reason: 'user_disabled' };
  const root = gitRoot(options.cwd || process.cwd());
  const project = root ? configSection(path.join(root, CONFIG_FILE)) : null;
  if (project && project.enabled === false) return { enabled: false, reason: 'project_disabled' };
  return { enabled: true, reason: 'enabled' };
}

function ensureDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('state directory is not a directory');
}

function writeFileAtomic(file, text) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* nothing to clean */ }
    throw error;
  }
}

/**
 * Turn recording on or off in the user config, after a backup. A config file
 * that exists but does not parse is left untouched.
 * @returns {{ file: string, backup: string|null }}
 */
function writeConsent(enabled, env = process.env) {
  const { config } = statePaths(env);
  const existing = readRegularFile(config, MAX_CONFIG_BYTES);
  let value = {};
  let backup = null;
  if (existing !== null) {
    value = JSON.parse(existing);
    if (!isPlainObject(value)) throw new Error('user config is not a JSON object');
    backup = `${config}.self-improve.bak`;
    writeFileAtomic(backup, existing);
  } else {
    fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  }
  const section = isPlainObject(value[CONFIG_KEY]) ? value[CONFIG_KEY] : {};
  value[CONFIG_KEY] = { ...section, enabled: enabled === true };
  writeFileAtomic(config, `${JSON.stringify(value, null, 2)}\n`);
  return { file: config, backup };
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Run `action` holding the store lock.
 * @returns {{ ok: true, value: any } | { ok: false, reason: 'busy' }}
 */
function withLock(env, action) {
  const paths = statePaths(env);
  ensureDirectory(paths.dir);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let descriptor = null;
  for (;;) {
    try {
      descriptor = fs.openSync(paths.lock, 'wx', 0o600);
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.lstatSync(paths.lock).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(paths.lock);
          continue;
        }
      } catch { /* the holder released it between the two calls */ }
      if (Date.now() >= deadline) return { ok: false, reason: 'busy' };
      sleep(LOCK_POLL_MS);
    }
  }
  try {
    return { ok: true, value: action(paths) };
  } finally {
    try { fs.closeSync(descriptor); } catch { /* already closed */ }
    try { fs.unlinkSync(paths.lock); } catch { /* already removed */ }
  }
}

/**
 * Every stored event that passes the schema, oldest first.
 * @returns {{ events: object[], invalid: number }}
 */
function readEvents(env = process.env) {
  const text = readRegularFile(statePaths(env).events, MAX_STORE_BYTES);
  const events = [];
  let invalid = 0;
  if (text === null) return { events, invalid };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { invalid += 1; continue; }
    if (eventProblem(event)) invalid += 1; else events.push(event);
  }
  return { events, invalid };
}

/**
 * Store the events of one session, replacing what an earlier shutdown of the
 * same session recorded, and drop events past retention.
 * @returns {{ ok: true, stored: number } | { ok: false, reason: string }}
 */
function replaceSessionEvents(env, sessionReference, events, now = new Date()) {
  const fresh = events.filter((event) => !eventProblem(event) && event.session_ref === sessionReference);
  const outcome = withLock(env, (paths) => {
    const cutoff = now.getTime() - RETAIN_DAYS * DAY_MS;
    const kept = readEvents(env).events.filter((event) => event.session_ref !== sessionReference && Date.parse(event.recorded_at) >= cutoff);
    const next = [...kept, ...fresh].slice(-MAX_EVENTS);
    writeFileAtomic(paths.events, next.map((event) => `${JSON.stringify(event)}\n`).join(''));
    return fresh.length;
  });
  return outcome.ok ? { ok: true, stored: outcome.value } : outcome;
}

function emptyState(name) {
  return name === 'review' ? { version: 1, skills: {} } : { version: 1, shown: {} };
}

/** The `review` or `nudge` state; an absent or malformed file reads as empty. */
function readState(env, name) {
  if (!STATE_NAMES.includes(name)) throw new Error('unknown state');
  const fallback = emptyState(name);
  try {
    const text = readRegularFile(statePaths(env)[name], MAX_STATE_BYTES);
    if (text === null) return fallback;
    const value = JSON.parse(text);
    const key = name === 'review' ? 'skills' : 'shown';
    if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value[key])) return fallback;
    return { version: 1, [key]: { ...value[key] } };
  } catch {
    return fallback;
  }
}

/** Rewrite one state file under the lock with what `update` returns. */
function updateState(env, name, update) {
  return withLock(env, (paths) => {
    const next = update(readState(env, name));
    writeFileAtomic(paths[name], `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

module.exports = {
  CONFIG_KEY,
  DAY_MS,
  RETAIN_DAYS,
  gitRoot,
  kitHome,
  projectDirectory,
  readConsent,
  readEvents,
  readRegularFile,
  readState,
  replaceSessionEvents,
  statePaths,
  updateState,
  withLock,
  writeConsent,
};
