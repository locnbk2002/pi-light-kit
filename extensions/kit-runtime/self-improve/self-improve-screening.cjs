'use strict';

/**
 * Skill self-improve screening: record a finished session, decide which skills
 * are worth a review, and build the one-line session-start nudge.
 *
 * No model runs here and nothing is changed in a skill. A skill qualifies on
 * one strong signal, or on the same weak fingerprint in at least two sessions,
 * within the last seven days, for a digest that is still installed.
 */

const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { DOGFOOD_SKILL_ID, SKILL_ID, extractSessionEvents, sessionRef, skillDigest } = require('./self-improve-events.cjs');
const store = require('./self-improve-store.cjs');

const WINDOW_DAYS = 7;
const WEAK_SESSION_THRESHOLD = 2;
const MAX_NUDGE_SKILLS = 3;
const MAX_COMMAND_EVENT_IDS = 8;
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const DEFAULT_DEFER_DAYS = 14;
const DECISIONS = Object.freeze(['approve', 'reject', 'defer']);
const PACKAGE_SKILLS_DIR = path.join(__dirname, '..', '..', '..', 'skills');

function agentDirectory(env) {
  return path.resolve(env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'));
}

/** Directories a skill named in an event can be installed in. */
function skillRoots(cwd, env = process.env) {
  const roots = [PACKAGE_SKILLS_DIR, path.join(agentDirectory(env), 'skills'), path.join(os.homedir(), '.agents', 'skills')];
  const project = new Set([path.resolve(cwd || process.cwd()), store.projectDirectory(cwd)]);
  for (const dir of project) roots.push(path.join(dir, '.pi', 'skills'), path.join(dir, '.agents', 'skills'));
  return [...new Set(roots)];
}

/** Digests of every installed copy of `skillId`. */
function installedDigests(skillId, roots) {
  const digests = new Set();
  if (!SKILL_ID.test(skillId)) return digests;
  for (const root of roots) {
    const digest = skillDigest(path.join(root, skillId, 'SKILL.md'));
    if (digest !== 'unresolved') digests.add(digest);
  }
  return digests;
}

function candidateKey(skillId, digest, fingerprints) {
  return crypto.createHash('sha256').update([skillId, digest, ...fingerprints].join('\0')).digest('hex').slice(0, 16);
}

function reviewCommand(skillId, eventIds) {
  return `/skill:${DOGFOOD_SKILL_ID} --skill ${skillId} --evidence ${eventIds.slice(0, MAX_COMMAND_EVENT_IDS).join(',')}`;
}

/** The stored decision that still applies to `candidate`, or null. */
function activeDecision(review, candidate, now) {
  const entry = review.skills[candidate.skill];
  if (!entry || typeof entry !== 'object' || !DECISIONS.includes(entry.decision)) return null;
  if (entry.decision === 'defer') {
    const until = Date.parse(entry.until);
    return !Number.isNaN(until) && until > now.getTime() ? { decision: 'defer', until: entry.until } : null;
  }
  return entry.digest === candidate.digest ? { decision: entry.decision } : null;
}

/**
 * Skills whose recent events crossed the threshold.
 * @returns {object[]} candidates, most recently troubled first
 */
function screen(options = {}) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  const events = options.events || store.readEvents(env).events;
  const review = options.review || store.readState(env, 'review');
  const roots = skillRoots(options.cwd, env);
  const cutoff = now.getTime() - WINDOW_DAYS * store.DAY_MS;
  const groups = new Map(); // "skill\0digest" -> events
  for (const event of events) {
    if (Date.parse(event.recorded_at) < cutoff || event.signal.strength === 'observation') continue;
    const key = `${event.skill.id}\0${event.skill.digest}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  const installed = new Map();
  const candidates = [];
  for (const group of groups.values()) {
    const { id, digest } = group[0].skill;
    if (!installed.has(id)) installed.set(id, installedDigests(id, roots));
    const current = installed.get(id);
    if (digest !== 'unresolved' && current.size > 0 && !current.has(digest)) continue;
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
 * The session-start nudge: up to three screened skills that have no decision
 * and were not shown before at this digest and set of reasons.
 * @returns {{ line: string, skills: string[], markShown: () => void } | null}
 */
function pendingNudge(options = {}) {
  const env = options.env || process.env;
  if (!store.readConsent({ cwd: options.cwd, env }).enabled) return null;
  const shown = store.readState(env, 'nudge').shown;
  const fresh = screen(options).filter((candidate) => !candidate.decision && shown[candidate.skill] !== candidate.key)
    .slice(0, MAX_NUDGE_SKILLS);
  if (!fresh.length) return null;
  const skills = fresh.map((candidate) => candidate.skill);
  return {
    line: `Skill self-improve: ${skills.join(', ')} ${skills.length === 1 ? 'has' : 'have'} recurring trouble worth a review. Run /self-improve status for the review command.`,
    skills,
    markShown() {
      store.updateState(env, 'nudge', (state) => {
        for (const candidate of fresh) state.shown[candidate.skill] = candidate.key;
        return state;
      });
    },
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
  const events = extractSessionEvents({
    lines: text.split('\n'),
    sessionId: options.sessionId,
    projectDir: store.projectDirectory(cwd),
    cwd,
    sessionKind: options.sessionKind,
    now,
  });
  if (!events.length) return { ok: true, stored: 0 };
  return store.replaceSessionEvents(env, sessionRef(options.sessionId), events, now);
}

/** Record a review decision for a screened skill; it also silences its nudge. */
function decide(options) {
  const env = options.env || process.env;
  const now = options.now || new Date();
  if (!DECISIONS.includes(options.decision)) throw new Error('unknown decision');
  const candidate = screen({ ...options, env, now }).find((item) => item.skill === options.skill);
  if (!candidate) return { ok: false, reason: 'not_screened' };
  const entry = { decision: options.decision, digest: candidate.digest, key: candidate.key, decided_at: now.toISOString() };
  if (options.decision === 'defer') {
    const days = Number.isInteger(options.days) && options.days >= 1 && options.days <= 365 ? options.days : DEFAULT_DEFER_DAYS;
    entry.until = new Date(now.getTime() + days * store.DAY_MS).toISOString();
  }
  const outcome = store.updateState(env, 'review', (state) => {
    state.skills[candidate.skill] = entry;
    return state;
  });
  return outcome.ok ? { ok: true, skill: candidate.skill, entry } : outcome;
}

module.exports = {
  DECISIONS,
  DEFAULT_DEFER_DAYS,
  WEAK_SESSION_THRESHOLD,
  WINDOW_DAYS,
  decide,
  pendingNudge,
  recordSessionFile,
  screen,
  skillRoots,
};
