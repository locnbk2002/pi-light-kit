/**
 * Preferences for pi-light-kit, read from `.pikit.json` files without `ak`.
 *
 * Upstream AgentKit asked the `ak` binary, which merged the project config over
 * the user config. pi-light-kit reads the same settings itself and never starts
 * a process:
 *   - user:    `$PI_KIT_HOME/.pikit.json` (default ~/.pi/agent/pi-light-kit);
 *   - project: `<git-root>/.pikit.json`, deep-merged over the user file.
 * The result has the shape `ak config prefs resolve --json` returned in
 * `.prefs` (the kit-config.schema.json keys: plan, paths, locale, hooks, ...).
 *
 * The project file can switch guards off (`privacyBlock: false`,
 * `hooks.<name>: false`, `simplify.gate`) and inject instructions
 * (`assertions`, `locale`), so it is honoured only for an explicitly trusted
 * project: the bridge sets PI_KIT_PROJECT_TRUSTED=1 in a hook's environment
 * when Pi's trust plus project-trust.mjs say so (same rule as `.pi/rules`).
 * Scripts run from a bash tool get no flag and read the user file only.
 *
 * Top-level values whose JSON type contradicts the schema are dropped; an
 * unreadable, oversized or malformed file is ignored. No file at all returns
 * null, so callers fall back to their defaults as before.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { MAX_JSON_BYTES, validateJsonShape } = require('./bounded-json-file.cjs');

// Kept for API compatibility with callers and tests.
const SUPPORTED_SCHEMA_VERSION = 1;
const RESOLVE_TIMEOUT_MS = 2000;
const ACK_TIMEOUT_MS = 1500;
const AK_OPERATIONS = Object.freeze({});

const CONFIG_FILE = '.pikit.json';
const SCHEMA_FILE = path.join(__dirname, '..', '..', 'sidecars', 'schemas', 'kit-config.schema.json');
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const cache = new Map();
let schemaTypes;

/** No `ak` binary is ever used. */
function resolveAkBinary() {
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Top-level `type` per key from kit-config.schema.json (empty when unreadable). */
function topLevelTypes() {
  if (schemaTypes) return schemaTypes;
  schemaTypes = new Map();
  try {
    const schema = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'));
    for (const [key, spec] of Object.entries(schema.properties || {})) {
      if (spec && typeof spec.type === 'string') schemaTypes.set(key, spec.type);
    }
  } catch {
    // No schema: values are still shape-checked by validateJsonShape.
  }
  return schemaTypes;
}

function matchesType(value, type) {
  switch (type) {
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    default: return true;
  }
}

/** Parse one config file; null when absent, unreadable, oversized or not a valid object. */
function readConfigFile(filePath) {
  try {
    const info = fs.statSync(filePath);
    if (!info.isFile() || info.size > MAX_JSON_BYTES) return null;
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isPlainObject(value) || !validateJsonShape(value)) return null;
    const types = topLevelTypes();
    const config = {};
    for (const [key, entry] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const type = types.get(key);
      if (type && !matchesType(entry, type)) continue;
      config[key] = entry;
    }
    return config;
  } catch {
    return null;
  }
}

/** Objects merge recursively (source wins); arrays and scalars replace. */
function deepMerge(target, source) {
  const result = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (UNSAFE_KEYS.has(key)) continue;
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? deepMerge(result[key], value) : value;
  }
  return result;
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

function kitHome(environment) {
  return path.resolve(environment.PI_KIT_HOME || path.join(os.homedir(), '.pi', 'agent', 'pi-light-kit'));
}

/**
 * Resolved preferences: user file, then the trusted project file over it.
 * @param {{ cwd?: string, env?: object }} [options]
 * @returns {object|null} null when no config file is readable
 */
function resolvePrefs(options = {}) {
  const environment = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const trusted = environment.PI_KIT_PROJECT_TRUSTED === '1';
  const userFile = path.join(kitHome(environment), CONFIG_FILE);
  const root = trusted ? gitRoot(cwd) : null;
  const projectFile = root ? path.join(root, CONFIG_FILE) : null;
  const key = `${userFile}\0${projectFile || ''}`;
  if (cache.has(key)) return cache.get(key);

  const user = readConfigFile(userFile);
  const project = projectFile ? readConfigFile(projectFile) : null;
  const prefs = user || project ? deepMerge(user || {}, project || {}) : null;
  cache.set(key, prefs);
  return prefs;
}

/** One preference section, or {} when it is absent or not a map. */
function resolvePrefsSection(name, options) {
  const prefs = resolvePrefs(options);
  const section = prefs ? prefs[name] : null;
  return isPlainObject(section) ? section : {};
}

/** Auto-update acknowledgement belongs to `ak`; nothing to do. */
function acknowledgeAutoUpdate() {
  return null;
}

/** Forget resolved preferences (tests, long-lived callers after a config edit). */
function resetPrefsCache() {
  cache.clear();
}

module.exports = {
  AK_OPERATIONS,
  ACK_TIMEOUT_MS,
  SUPPORTED_SCHEMA_VERSION,
  RESOLVE_TIMEOUT_MS,
  acknowledgeAutoUpdate,
  resolveAkBinary,
  resolvePrefs,
  resolvePrefsSection,
  resetPrefsCache
};
