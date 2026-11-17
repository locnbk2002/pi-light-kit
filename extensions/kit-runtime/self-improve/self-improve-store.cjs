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
const { eventProblem, skillVersionKey } = require('./self-improve-events.cjs');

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
const MAX_PATH_CHARS = 4096;
const MAX_LOCATIONS_PER_VERSION = 8;
// Each state file holds one map under one key.
const STATE_KEYS = Object.freeze({ review: 'skills', nudge: 'shown', locations: 'files' });

/**
 * A failure with a closed `code`. Callers show a fixed sentence per code and
 * never the underlying parser or filesystem message, which can quote a config
 * value or a path.
 */
class StoreError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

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
    locations: path.join(dir, 'locations.json'),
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

/** A regular, bounded file's text; null when absent. Throws a StoreError on anything else. */
function readRegularFile(file, maxBytes) {
  let info;
  try {
    info = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new StoreError('unreadable');
  }
  if (!info.isFile()) throw new StoreError('not_regular_file');
  if (info.size > maxBytes) throw new StoreError('too_large');
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw new StoreError('unreadable');
  }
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
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new StoreError('write_failed');
  }
}

function writeFileAtomic(file, text) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.unlinkSync(temporary); } catch { /* nothing to clean */ }
    throw new StoreError('write_failed');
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
    try { value = JSON.parse(existing); } catch { throw new StoreError('config_invalid'); }
    if (!isPlainObject(value)) throw new StoreError('config_invalid');
    backup = `${config}.self-improve.bak`;
    writeFileAtomic(backup, existing);
  } else {
    ensureDirectory(path.dirname(config));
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
 * Run `action` holding the store lock. With `wait: false` a held lock is
 * reported at once instead of after a short wait.
 * @param {{ wait?: boolean }} [options]
 * @returns {{ ok: true, value: any } | { ok: false, reason: 'busy' }}
 */
function withLock(env, action, options = {}) {
  const paths = statePaths(env);
  ensureDirectory(paths.dir);
  const deadline = Date.now() + (options.wait === false ? 0 : LOCK_WAIT_MS);
  let descriptor = null;
  for (;;) {
    try {
      descriptor = fs.openSync(paths.lock, 'wx', 0o600);
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw new StoreError('write_failed');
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

/** The SKILL.md paths recorded for one skill version; a malformed entry reads as none. */
function knownLocations(files, versionKey) {
  const value = Object.prototype.hasOwnProperty.call(files, versionKey) ? files[versionKey] : null;
  return Array.isArray(value) ? value.filter((file) => typeof file === 'string').slice(0, MAX_LOCATIONS_PER_VERSION) : [];
}

function emptyState(name) {
  return { version: 1, [STATE_KEYS[name]]: {} };
}

/** The `review`, `nudge` or `locations` state; an absent or malformed file reads as empty. */
function readState(env, name) {
  if (!Object.prototype.hasOwnProperty.call(STATE_KEYS, name)) throw new StoreError('unknown_state');
  const key = STATE_KEYS[name];
  try {
    const text = readRegularFile(statePaths(env)[name], MAX_STATE_BYTES);
    if (text === null) return emptyState(name);
    const value = JSON.parse(text);
    if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value[key])) return emptyState(name);
    return { version: 1, [key]: { ...value[key] } };
  } catch {
    return emptyState(name);
  }
}

function writeState(paths, name, state) {
  writeFileAtomic(paths[name], `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Rewrite one state file under the lock with what `update` returns; a null
 * return leaves the file as it is.
 */
function updateState(env, name, update, options) {
  return withLock(env, (paths) => {
    const next = update(readState(env, name));
    if (next) writeState(paths, name, next);
    return next;
  }, options);
}

/**
 * Store the events of one session, replacing what an earlier shutdown of the
 * same session recorded, and drop events past retention. `skillFiles` says
 * where each recorded skill version is installed; it is kept in its own file
 * so that no event ever holds a path.
 * @param {Map<string, string[]>} skillFiles `<skill id>@<digest>` -> SKILL.md paths
 * @returns {{ ok: true, stored: number } | { ok: false, reason: string }}
 */
function replaceSessionEvents(env, sessionReference, events, skillFiles, now = new Date(), options) {
  const fresh = events.filter((event) => !eventProblem(event) && event.session_ref === sessionReference);
  const outcome = withLock(env, (paths) => {
    const cutoff = now.getTime() - RETAIN_DAYS * DAY_MS;
    const kept = readEvents(env).events.filter((event) => event.session_ref !== sessionReference && Date.parse(event.recorded_at) >= cutoff);
    const next = [...kept, ...fresh].slice(-MAX_EVENTS);
    writeFileAtomic(paths.events, next.map((event) => `${JSON.stringify(event)}\n`).join(''));
    const known = readState(env, 'locations').files;
    const files = {};
    for (const event of next) {
      const key = skillVersionKey(event.skill.id, event.skill.digest);
      if (Object.prototype.hasOwnProperty.call(files, key)) continue;
      const paths = [...knownLocations(known, key), ...((skillFiles && skillFiles.get(key)) || [])];
      const valid = [...new Set(paths)].filter((file) => typeof file === 'string' && path.isAbsolute(file) && file.length <= MAX_PATH_CHARS);
      // The newest copies win when one version was seen in more places than are kept.
      if (valid.length) files[key] = valid.slice(-MAX_LOCATIONS_PER_VERSION);
    }
    writeState(paths, 'locations', { version: 1, files });
    return fresh.length;
  }, options);
  return outcome.ok ? { ok: true, stored: outcome.value } : outcome;
}

module.exports = {
  StoreError,
  CONFIG_KEY,
  DAY_MS,
  RETAIN_DAYS,
  gitRoot,
  kitHome,
  knownLocations,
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
