'use strict';

/**
 * Skill self-improve screening: record a finished session, decide which skills
 * are worth a review, and build the one-line session-start nudge.
 *
 * No model runs here and nothing is changed in a skill. A skill qualifies on
 * one strong signal, or on the same weak fingerprint in at least two sessions,
 * within the last seven days, for a digest that is still installed where the
 * session loaded it.
 */

const crypto = require('crypto');
const { DOGFOOD_SKILL_ID, extractSessionEvents, sessionRef, skillDigest, skillVersionKey } = require('./self-improve-events.cjs');
const store = require('./self-improve-store.cjs');

const WINDOW_DAYS = 7;
const WEAK_SESSION_THRESHOLD = 2;
const MAX_NUDGE_SKILLS = 3;
const MAX_COMMAND_EVENT_IDS = 8;
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const DEFAULT_DEFER_DAYS = 14;
const DECISIONS = Object.freeze(['approve', 'reject', 'defer']);

function candidateKey(skillId, digest, fingerprints) {
  return crypto.createHash('sha256').update([skillId, digest, ...fingerprints].join('\0')).digest('hex').slice(0, 16);
}

function reviewCommand(skillId, eventIds) {
  return `/skill:${DOGFOOD_SKILL_ID} --skill ${skillId} --evidence ${eventIds.slice(0, MAX_COMMAND_EVENT_IDS).join(',')}`;
}

/** The stored decision that still applies to `candidate`, or null. Decisions are per skill version. */
function activeDecision(review, candidate, now) {
  const versionKey = skillVersionKey(candidate.skill, candidate.digest);
  const entry = Object.prototype.hasOwnProperty.call(review.skills, versionKey) ? review.skills[versionKey] : null;
  if (!entry || typeof entry !== 'object' || !DECISIONS.includes(entry.decision)) return null;
  if (entry.decision === 'defer') {
    const until = Date.parse(entry.until);
    return !Number.isNaN(until) && until > now.getTime() ? { decision: 'defer', until: new Date(until).toISOString() } : null;
  }
  return entry.digest === candidate.digest ? { decision: entry.decision } : null;
}

/**
 * Skills whose recent events crossed the threshold. An event counts only when
 * its digest is resolved and a skill file a session loaded it from still has
 * it, so a removed, replaced or edited skill never qualifies on old trouble.
 * @returns {object[]} candidates, most recently troubled first
 */
function screen(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  const events = options.events || store.readEvents(env).events;
  const review = options.review || store.readState(env, 'review');
  const locations = store.readState(env, 'locations').files;
  const cutoff = now.getTime() - WINDOW_DAYS * store.DAY_MS;
  const groups = new Map(); // "<skill>@<digest>" -> events
  for (const event of events) {
    if (Date.parse(event.recorded_at) < cutoff || event.signal.strength === 'observation' || event.skill.digest === 'unresolved') continue;
    const key = skillVersionKey(event.skill.id, event.skill.digest);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  const candidates = [];
  for (const [versionKey, group] of groups) {
    const { id, digest } = group[0].skill;
    if (!store.knownLocations(locations, versionKey).some((file) => skillDigest(file) === digest)) continue;
    const byFingerprint = new Map();
    for (const event of group) {
      if (!byFingerprint.has(event.fingerprint)) byFingerprint.set(event.fingerprint, []);
      byFingerprint.get(event.fingerprint).push(event);
    }
    const reasons = [];
    const qualifying = [];
    for (const [fingerprint, list] of byFingerprint) {
      const sessions = new Set(list.map((event) => event.session_ref)).size;
      const { type, strength, error_class: errorClass } = list[0].signal;
      if (strength !== 'strong' && sessions < WEAK_SESSION_THRESHOLD) continue;
      reasons.push({ fingerprint, type, error_class: errorClass, strength, sessions });
      qualifying.push(...list);
    }
    if (!reasons.length) continue;
    reasons.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
    qualifying.sort((a, b) => Date.parse(b.recorded_at) - Date.parse(a.recorded_at) || a.event_id.localeCompare(b.event_id));
    const eventIds = qualifying.map((event) => event.event_id);
    const candidate = {
      skill: id,
      digest,
      key: candidateKey(id, digest, reasons.map((reason) => reason.fingerprint)),
      latest: qualifying[0].recorded_at,
      reasons,
      event_ids: eventIds,
      command: reviewCommand(id, eventIds),
    };
    candidate.decision = activeDecision(review, candidate, now);
    candidates.push(candidate);
  }
  candidates.sort((a, b) => Date.parse(b.latest) - Date.parse(a.latest) || a.skill.localeCompare(b.skill));
  return candidates;
}

/**
 * Claim the session-start nudge: up to three screened skills that have no
 * decision and were not claimed before at this digest and set of reasons.
 * The claim is written under the store lock before the line is returned, so
 * two sessions starting together cannot both show one finding. A claimed
 * finding that then fails to display stays visible in `status`.
 * @param {{ cwd?: string, env?: object, now?: Date, wait?: boolean }} [options]
 * @returns {{ line: string, skills: string[] } | null}
 */
function claimNudge(options = {}) {
  const env = options.env || process.env;
  if (!store.readConsent({ cwd: options.cwd, env }).enabled) return null;
  let claimed = [];
  const outcome = store.updateState(env, 'nudge', (state) => {
    claimed = screen(options)
      .filter((candidate) => !candidate.decision && state.shown[skillVersionKey(candidate.skill, candidate.digest)] !== candidate.key)
      .slice(0, MAX_NUDGE_SKILLS);
    if (!claimed.length) return null;
    for (const candidate of claimed) state.shown[skillVersionKey(candidate.skill, candidate.digest)] = candidate.key;
    return state;
  }, { wait: options.wait });
  if (!outcome.ok || !claimed.length) return null;
  const skills = claimed.map((candidate) => candidate.skill);
  return {
    line: `Skill self-improve: ${skills.join(', ')} ${skills.length === 1 ? 'has' : 'have'} recurring trouble worth a review. Run /self-improve status for the review command.`,
    skills,
  };
}

/**
 * Record the events of a finished session from its session file. Does nothing
 * without consent, for an ephemeral session, or for a session with no skill.
 * @returns {{ ok: boolean, stored?: number, reason?: string }}
 */
function recordSessionFile(options) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  if (!store.readConsent({ cwd, env }).enabled) return { ok: false, reason: 'disabled' };
  if (typeof options.file !== 'string' || !options.file) return { ok: false, reason: 'no_session_file' };
  if (typeof options.sessionId !== 'string' || !options.sessionId) return { ok: false, reason: 'no_session_id' };
  const text = store.readRegularFile(options.file, MAX_SESSION_BYTES);
  if (text === null) return { ok: false, reason: 'no_session_file' };
  const now = options.now || new Date();
  const { events, skillFiles } = extractSessionEvents({
    lines: text.split('\n'),
    sessionId: options.sessionId,
    projectDir: store.projectDirectory(cwd),
    cwd,
    sessionKind: options.sessionKind,
    now,
  });
  if (!events.length) return { ok: true, stored: 0 };
  return store.replaceSessionEvents(env, sessionRef(options.sessionId), events, skillFiles, now, { wait: options.wait });
}

/**
 * The screened versions of one skill id, narrowed by a digest prefix when one
 * is given. More than one result means the caller has to say which version.
 */
function selectCandidates(candidates, skill, digestPrefix) {
  const prefix = typeof digestPrefix === 'string' ? digestPrefix.toLowerCase() : '';
  return candidates.filter((item) => item.skill === skill && item.digest.slice('sha256:'.length).startsWith(prefix));
}

/**
 * Record a review decision for one screened skill version; it also silences
 * that version's nudge.
 * @returns {{ ok: true, skill, digest, entry } | { ok: false, reason: 'not_screened'|'ambiguous'|'busy', digests? }}
 */
function decide(options) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  if (!DECISIONS.includes(options.decision)) throw new store.StoreError('unknown_decision');
  const matches = selectCandidates(screen({ ...options, env, now }), options.skill, options.digest);
  if (!matches.length) return { ok: false, reason: 'not_screened' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous', digests: matches.map((item) => item.digest) };
  const [candidate] = matches;
  const entry = { decision: options.decision, digest: candidate.digest, key: candidate.key, decided_at: now.toISOString() };
  if (options.decision === 'defer') {
    const days = Number.isInteger(options.days) && options.days >= 1 && options.days <= 365 ? options.days : DEFAULT_DEFER_DAYS;
    entry.until = new Date(now.getTime() + days * store.DAY_MS).toISOString();
  }
  const outcome = store.updateState(env, 'review', (state) => {
    state.skills[skillVersionKey(candidate.skill, candidate.digest)] = entry;
    return state;
  });
  return outcome.ok ? { ok: true, skill: candidate.skill, digest: candidate.digest, entry } : outcome;
}

module.exports = {
  DECISIONS,
  DEFAULT_DEFER_DAYS,
  WEAK_SESSION_THRESHOLD,
  WINDOW_DAYS,
  claimNudge,
  decide,
  recordSessionFile,
  screen,
  selectCandidates,
};
