'use strict';

/**
 * The skill self-improve commands, shared by the `/self-improve` slash command
 * and the script the review skill runs. `run` never throws: it returns an exit
 * code, the text to show and the same result as data for `--json`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SKILL_ID, sessionRef } = require('./self-improve-events.cjs');
const store = require('./self-improve-store.cjs');
const screening = require('./self-improve-screening.cjs');

const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 1000;
const MAX_EVIDENCE_IDS = 32;
const MAX_SCANNED_RESULT_CHARS = 2000;
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_FILES = 20_000;
const HEADER_BYTES = 8 * 1024;
const EVENT_ID = /^sie_[0-9a-f]{16}$/;

const USAGE = [
  'Skill self-improve: record skill trouble at session end and suggest a review.',
  '',
  '  enable | disable            turn event recording on or off in the user config',
  '  status                      consent and the skills worth a review',
  '  history [--skill <id>] [--limit <n>]',
  '                              recorded events, newest first',
  '  evidence <event-id>[,...]   facts about the transcript lines those events point at',
  '  review [list]               screened skills with their decision',
  '  review inspect <skill>      one screened skill: reasons and event ids',
  '  review approve|reject <skill>',
  '  review defer <skill> [--days <n>]',
  '                              add --digest <prefix> when two versions of one skill are screened',
  '',
  'Add --json for machine-readable output. Off by default; a project',
  '.pikit.json can only turn it off ("skillSelfImprove": { "enabled": false }).',
].join('\n');

class UsageError extends Error {}

// What a failure is called and how it is explained. The underlying parser or
// filesystem message is never shown: it can quote a config value or a path.
const FAILURES = Object.freeze({
  config_invalid: 'the user .pikit.json is not a JSON object; fix it by hand, nothing was changed.',
  write_failed: 'the self-improve state or the user config could not be written.',
  unreadable: 'a self-improve file could not be read.',
  not_regular_file: 'a self-improve file is not a regular file.',
  too_large: 'a self-improve file is larger than its limit.',
  failed: 'an unexpected error occurred.',
});

function parseArguments(argv) {
  const positional = [];
  const flags = { json: false, skill: null, limit: null, days: null, digest: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') flags.json = true;
    else if (arg === '--skill' || arg === '--limit' || arg === '--days' || arg === '--digest') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--skill') {
        if (!SKILL_ID.test(value)) throw new UsageError('--skill is not a skill id');
        flags.skill = value;
      } else if (arg === '--digest') {
        if (!/^[0-9a-fA-F]{6,64}$/.test(value)) throw new UsageError('--digest needs 6 to 64 hex characters of the digest');
        flags.digest = value;
      } else {
        if (!/^\d{1,6}$/.test(value) || Number(value) < 1) throw new UsageError(`${arg} needs a positive integer`);
        flags[arg.slice(2)] = Number(value);
      }
    } else if (arg.startsWith('--')) throw new UsageError(`unknown flag ${arg}`);
    else positional.push(arg);
  }
  return { positional, flags };
}

function shortDigest(digest) {
  return digest.startsWith('sha256:') ? digest.slice(7, 19) : digest;
}

function describeReason(reason) {
  const scope = reason.strength === 'strong' ? 'strong' : `weak, ${reason.sessions} sessions`;
  return `${reason.type}/${reason.error_class} (${scope})`;
}

function describeDecision(decision) {
  if (!decision) return 'undecided';
  if (decision.decision === 'defer') return `deferred until ${decision.until.slice(0, 10)}`;
  return decision.decision === 'approve' ? 'approved' : 'rejected';
}

function consentLine(consent) {
  if (consent.enabled) return 'skill self-improve is on';
  return consent.reason === 'project_disabled'
    ? 'skill self-improve is off for this project (project_disabled in its .pikit.json)'
    : 'skill self-improve is off (user_disabled); turn it on with: /self-improve enable';
}

function candidateLines(candidate) {
  return [
    `${candidate.skill} (${shortDigest(candidate.digest)}): ${describeDecision(candidate.decision)}`,
    ...candidate.reasons.map((reason) => `  - ${describeReason(reason)}`),
    `  review: ${candidate.command}`,
  ];
}

function commandConsent(enabled, context) {
  const written = store.writeConsent(enabled, context.env);
  const lines = [`skill self-improve is now ${enabled ? 'on' : 'off'} in ${written.file}`];
  if (written.backup) lines.push(`previous config saved as ${written.backup}`);
  if (enabled) lines.push('events are recorded from the next session end; nothing is changed in a skill.');
  return { data: { enabled, ...written }, lines };
}

function commandStatus(context) {
  const consent = store.readConsent(context);
  const candidates = consent.enabled ? screening.screen(context) : [];
  const lines = [consentLine(consent)];
  if (consent.enabled) {
    if (!candidates.length) lines.push('no skill crossed the review threshold in the last 7 days.');
    for (const candidate of candidates) lines.push(...candidateLines(candidate));
  }
  return { data: { consent, candidates }, lines };
}

function commandHistory(flags, context) {
  const { events, invalid } = store.readEvents(context.env);
  const matching = events.filter((event) => !flags.skill || event.skill.id === flags.skill).reverse();
  const limit = Math.min(flags.limit || DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT);
  const listed = matching.slice(0, limit);
  const lines = listed.map((event) => `${event.recorded_at} ${event.event_id} ${event.skill.id} (${shortDigest(event.skill.digest)}) `
    + `${event.signal.type}/${event.signal.error_class} ${event.signal.strength} x${event.signal.count} ${event.session_kind} ${event.session_ref}`);
  lines.push(`${listed.length} of ${matching.length} event(s)${invalid ? `; ${invalid} invalid line(s) skipped` : ''}`);
  return { data: { total: matching.length, invalid, events: listed }, lines };
}

function commandReview(positional, flags, context) {
  const action = positional[0] || 'list';
  if (action === 'list') {
    const candidates = screening.screen(context);
    const lines = candidates.length ? candidates.flatMap(candidateLines) : ['no screened skill to review.'];
    return { data: { candidates }, lines };
  }
  const skill = positional[1];
  if (!skill || !SKILL_ID.test(skill)) throw new UsageError(`review ${action} needs a skill id`);
  const ambiguous = (digests) => ({
    code: 5,
    data: { ok: false, reason: 'ambiguous', skill, digests },
    lines: [`${skill} has ${digests.length} screened versions (${digests.map(shortDigest).join(', ')}); add --digest <prefix> to pick one. Nothing was recorded.`],
  });
  if (action === 'inspect') {
    const matches = screening.selectCandidates(screening.screen(context), skill, flags.digest);
    if (!matches.length) return { code: 5, data: { skill }, lines: [`${skill} is not a screened skill.`] };
    if (matches.length > 1) return ambiguous(matches.map((item) => item.digest));
    const [candidate] = matches;
    return { data: { candidate }, lines: [...candidateLines(candidate), `  events: ${candidate.event_ids.join(',')}`] };
  }
  if (!screening.DECISIONS.includes(action)) throw new UsageError(`unknown review action ${action}`);
  const outcome = screening.decide({
    ...context, skill, decision: action, days: flags.days === null ? undefined : flags.days, digest: flags.digest === null ? undefined : flags.digest,
  });
  if (!outcome.ok) {
    if (outcome.reason === 'busy') return { code: 4, data: outcome, lines: ['another writer holds the self-improve store; try again.'] };
    if (outcome.reason === 'ambiguous') return ambiguous(outcome.digests);
    return { code: 5, data: outcome, lines: [`${skill} is not a screened skill; nothing was recorded.`] };
  }
  const lines = [`${skill} (${shortDigest(outcome.digest)}): ${describeDecision(outcome.entry)}. Its nudge is silenced; no skill file was changed.`];
  if (action === 'approve') lines.push('Apply the accepted proposal as a reviewed change on a branch of the skill\'s source.');
  return { data: outcome, lines };
}

function agentDirectory(env) {
  return path.resolve(env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'));
}

/** Session files whose header id hashes to one of `refs`. */
function locateSessions(refs, env) {
  const found = new Map();
  const root = path.join(agentDirectory(env), 'sessions');
  let scanned = 0;
  let directories;
  try { directories = fs.readdirSync(root, { withFileTypes: true }); } catch { return found; }
  const buffer = Buffer.alloc(HEADER_BYTES);
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    let files;
    try { files = fs.readdirSync(path.join(root, directory.name), { withFileTypes: true }); } catch { continue; }
    for (const file of files) {
      if (found.size === refs.size || scanned >= MAX_SESSION_FILES) return found;
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      scanned += 1;
      const full = path.join(root, directory.name, file.name);
      try {
        const descriptor = fs.openSync(full, 'r');
        let header;
        try { header = buffer.subarray(0, fs.readSync(descriptor, buffer, 0, HEADER_BYTES, 0)).toString('utf8'); } finally { fs.closeSync(descriptor); }
        const entry = JSON.parse(header.split('\n', 1)[0]);
        if (entry && entry.type === 'session' && typeof entry.id === 'string') {
          const ref = sessionRef(entry.id);
          if (refs.has(ref) && !found.has(ref)) found.set(ref, full);
        }
      } catch { /* not a session file */ }
    }
  }
  return found;
}

const STOP_REASONS = Object.freeze(['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred']);
const EXIT_CODE = /\bexit(?:ed)?(?: with)?(?: code| status)?[ :=]+(\d{1,3})\b/i;

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join(' ');
}

/**
 * What one evidence ref points at, checked against the kind the event
 * recorded. Only facts about the line are returned, never its text: a tool
 * result or a tool call can hold a credential in any shape, and no filter
 * removes every one. The reviewer gets the kind of trouble, not its wording.
 */
function describeRef(ref, lines) {
  const base = { kind: ref.kind, line: ref.line, tool: ref.tool };
  let entry;
  try { entry = JSON.parse(lines[ref.line - 1]); } catch { return { ...base, status: 'unreadable' }; }
  const message = entry && entry.type === 'message' ? entry.message : null;
  if (!message || typeof message !== 'object') return { ...base, status: 'mismatch' };
  if (ref.kind === 'tool_result') {
    if (message.role !== 'toolResult' || message.isError !== true) return { ...base, status: 'mismatch' };
    const text = contentText(message.content);
    const exit = EXIT_CODE.exec(text.slice(-MAX_SCANNED_RESULT_CHARS));
    const size = text.length < 200 ? 'short' : text.length < 2000 ? 'medium' : 'long';
    return { ...base, status: 'ok', detail: `failed result, ${size} output${exit ? `, exit code ${Number(exit[1])}` : ''}` };
  }
  if (message.role !== 'assistant') return { ...base, status: 'mismatch' };
  if (ref.kind === 'assistant') {
    return STOP_REASONS.includes(message.stopReason)
      ? { ...base, status: 'ok', detail: `turn ended with stop reason ${message.stopReason}` } : { ...base, status: 'mismatch' };
  }
  const repeated = (Array.isArray(message.content) ? message.content : [])
    .some((block) => block && block.type === 'toolCall' && String(block.name || '').toLowerCase() === ref.tool);
  return repeated ? { ...base, status: 'ok', detail: 'a call that already failed with the same arguments was made again' } : { ...base, status: 'mismatch' };
}

function commandEvidence(positional, context) {
  const ids = [...new Set(positional.flatMap((value) => value.split(',')).filter(Boolean))];
  if (!ids.length) throw new UsageError('evidence needs at least one event id');
  if (ids.length > MAX_EVIDENCE_IDS) throw new UsageError(`evidence takes at most ${MAX_EVIDENCE_IDS} event ids`);
  const byId = new Map(store.readEvents(context.env).events.map((event) => [event.event_id, event]));
  const wanted = ids.map((id) => ({ id, event: EVENT_ID.test(id) ? byId.get(id) : undefined }));
  const sessions = locateSessions(new Set(wanted.filter((item) => item.event).map((item) => item.event.session_ref)), context.env);
  const transcripts = new Map();
  const results = [];
  const lines = ['Facts about the recorded lines; no transcript text is shown.'];
  for (const { id, event } of wanted) {
    if (!event) {
      results.push({ event_id: EVENT_ID.test(id) ? id : null, status: EVENT_ID.test(id) ? 'not_found' : 'malformed_id' });
      lines.push(`${EVENT_ID.test(id) ? id : '(malformed id)'}: ${EVENT_ID.test(id) ? 'not found' : 'not an event id'}`);
      continue;
    }
    const file = sessions.get(event.session_ref);
    let refs = [];
    let status = 'ok';
    if (!file) status = 'session_unavailable';
    else {
      try {
        if (!transcripts.has(file)) transcripts.set(file, store.readRegularFile(file, MAX_SESSION_BYTES).split('\n'));
        refs = event.evidence_refs.map((ref) => describeRef(ref, transcripts.get(file)));
      } catch {
        status = 'session_unavailable';
      }
    }
    results.push({ event_id: id, status, event, refs });
    lines.push(`${id} ${event.skill.id} ${event.signal.type}/${event.signal.error_class} x${event.signal.count}: ${status}`);
    for (const ref of refs) lines.push(`  line ${ref.line} ${ref.kind}${ref.tool ? ` ${ref.tool}` : ''}: ${ref.status === 'ok' ? ref.detail : ref.status}`);
  }
  return { data: { results }, lines };
}

function dispatch(argv, context) {
  const { positional, flags } = parseArguments(argv);
  const command = positional[0];
  const rest = positional.slice(1);
  const noExtra = () => { if (rest.length) throw new UsageError(`${command} takes no argument`); };
  let result;
  switch (command) {
    case undefined:
    case 'help': result = { data: { usage: USAGE }, lines: [USAGE] }; break;
    case 'enable': noExtra(); result = commandConsent(true, context); break;
    case 'disable': noExtra(); result = commandConsent(false, context); break;
    case 'status': noExtra(); result = commandStatus(context); break;
    case 'history': noExtra(); result = commandHistory(flags, context); break;
    case 'review': result = commandReview(rest, flags, context); break;
    case 'evidence': result = commandEvidence(rest, context); break;
    default: throw new UsageError(`unknown command ${command}`);
  }
  return { json: flags.json, command: command || 'help', code: result.code || 0, data: result.data, lines: result.lines };
}

/**
 * Run one self-improve command.
 * @param {string[]} argv arguments after the command name
 * @param {{ cwd?: string, env?: object, now?: Date }} [options]
 * @returns {{ code: number, text: string, data: object }}
 */
function run(argv, options = {}) {
  const context = { cwd: options.cwd || process.cwd(), env: options.env || process.env, now: options.now || new Date() };
  const wantsJson = Array.isArray(argv) && argv.includes('--json');
  let outcome;
  try {
    outcome = dispatch(Array.isArray(argv) ? argv.map(String) : [], context);
  } catch (error) {
    const usage = error instanceof UsageError;
    const failure = error instanceof store.StoreError && Object.prototype.hasOwnProperty.call(FAILURES, error.code) ? error.code : 'failed';
    const message = usage ? error.message : `self-improve failed: ${FAILURES[failure]}`;
    const data = { ok: false, error: { code: usage ? 'invalid_input' : failure, message } };
    const text = usage ? `${message}\n\n${USAGE}` : message;
    return { code: usage ? 2 : 1, text: wantsJson ? JSON.stringify(data, null, 2) : text, data };
  }
  const data = { ok: outcome.code === 0, command: outcome.command, data: outcome.data };
  return { code: outcome.code, text: outcome.json ? JSON.stringify(data, null, 2) : outcome.lines.join('\n'), data };
}

/** Split a slash command's argument string on whitespace. */
function splitArguments(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean);
}

module.exports = { USAGE, run, splitArguments };

if (require.main === module) {
  const result = run(process.argv.slice(2));
  process.stdout.write(`${result.text}\n`);
  process.exitCode = result.code;
}
