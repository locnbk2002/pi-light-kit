/**
 * Preferences stub for pi-light-kit.
 *
 * Upstream AgentKit read preferences by running the `ak` binary. pi-light-kit
 * runs without `ak`, so this module keeps the same exports but never starts a
 * process: every consumer already falls back to its defaults when preferences
 * are unavailable (`resolvePrefs` -> null, `resolvePrefsSection` -> {}).
 */

// Kept for API compatibility with callers and tests.
const SUPPORTED_SCHEMA_VERSION = 1;
const RESOLVE_TIMEOUT_MS = 2000;
const ACK_TIMEOUT_MS = 1500;
const AK_OPERATIONS = Object.freeze({});

/** No `ak` binary is ever used. */
function resolveAkBinary() {
  return null;
}

/** Preferences are unavailable; callers use their defaults. */
function resolvePrefs(_options = {}) {
  return null;
}

/** An empty section; callers use their defaults. */
function resolvePrefsSection(_name, _options) {
  return {};
}

/** Auto-update acknowledgement belongs to `ak`; nothing to do. */
function acknowledgeAutoUpdate() {
  return null;
}

/** No cache exists; kept so callers and tests can reset safely. */
function resetPrefsCache() {}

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
