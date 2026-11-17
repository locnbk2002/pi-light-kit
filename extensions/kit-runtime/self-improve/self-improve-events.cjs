'use strict';

/**
 * Skill self-improve events: the schema and the extraction from one Pi session.
 *
 * An event says "this session invoked this skill, and this kind of trouble
 * followed". It carries no prompt, transcript text, tool input or output, path
 * or session id: only opaque refs, the skill id and digest, a closed signal
 * category and 1-based line pointers into the session file. Transcript text is
 * read here only to pick a category and is never copied into an event.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;
const RUNTIME = 'pi';
const MAX_EVIDENCE_REFS = 8;
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const DOGFOOD_SKILL_ID = 'ak-dogfood';

const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,48}$/;
const SKILL_FILE = /(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/;
const SKILL_TAG = /^<skill name="[^"\n]{1,128}" location="([^"\n]{1,4096})">/;

const SESSION_KINDS = Object.freeze(['main', 'subagent']);
const REF_KINDS = Object.freeze(['assistant', 'tool_call', 'tool_result']);
const STRENGTHS = Object.freeze(['strong', 'weak', 'observation']);

/** Every signal type with the error classes it may carry and their strength. */
const SIGNALS = Object.freeze({
  none: Object.freeze({ none: 'observation' }),
  explicit_dogfood: Object.freeze({ none: 'observation' }),
  denied_tool_call: Object.freeze({ user_denied: 'weak', policy_denied: 'weak', hook_block: 'weak' }),
  user_interrupt: Object.freeze({ aborted: 'weak' }),
  task_failure: Object.freeze({ model_error: 'weak', output_limit: 'weak' }),
  // A failing call that targets the skill's own folder points at the skill
  // itself (a stale script, a reference that does not exist), so it is the one
  // signal a single session is enough for.
  tool_error: Object.freeze({
    skill_resource: 'strong', timeout: 'weak', not_found: 'weak', edit_mismatch: 'weak',
    command_failed: 'weak', unclassified: 'weak',
  }),
  retry: Object.freeze({ repeated_call: 'weak' }),
});

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function shortHash(text) {
  return sha256(text).slice(0, 16);
}

function sessionRef(sessionId) {
  return `ses_${shortHash(`session\0${sessionId}`)}`;
}

function projectRef(projectDir) {
  return `prj_${shortHash(`project\0${projectDir}`)}`;
}

function fingerprintOf(skillId, digest, type, errorClass) {
  return `fp_${shortHash([skillId, digest, type, errorClass].join('\0'))}`;
}

function eventIdOf(sessionReference, fingerprint) {
  return `sie_${shortHash(`${sessionReference}\0${fingerprint}`)}`;
}

/** `sha256:<hex>` of a skill's SKILL.md, or `unresolved`. */
function skillDigest(skillFile) {
  try {
    const info = fs.statSync(skillFile);
    if (!info.isFile() || info.size > MAX_SKILL_FILE_BYTES) return 'unresolved';
    return `sha256:${sha256(fs.readFileSync(skillFile))}`;
  } catch {
    return 'unresolved';
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

/**
 * Null when `event` is a well-formed schema v1 event, else the reason. An
 * unknown field, a value outside the enums or any free text is invalid.
 */
function eventProblem(event) {
  if (!isPlainObject(event)) return 'not an object';
  if (!hasExactKeys(event, [
    'schema_version', 'event_id', 'recorded_at', 'session_ref', 'project_ref', 'runtime', 'session_kind',
    'skill', 'signal', 'fingerprint', 'evidence_refs',
  ])) return 'unexpected or missing field';
  if (event.schema_version !== SCHEMA_VERSION) return 'unsupported schema_version';
  if (typeof event.event_id !== 'string' || !/^sie_[0-9a-f]{16}$/.test(event.event_id)) return 'bad event_id';
  if (typeof event.recorded_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.recorded_at)
    || Number.isNaN(Date.parse(event.recorded_at))) return 'bad recorded_at';
  if (typeof event.session_ref !== 'string' || !/^ses_[0-9a-f]{16}$/.test(event.session_ref)) return 'bad session_ref';
  if (typeof event.project_ref !== 'string' || !/^prj_[0-9a-f]{16}$/.test(event.project_ref)) return 'bad project_ref';
  if (event.runtime !== RUNTIME) return 'bad runtime';
  if (!SESSION_KINDS.includes(event.session_kind)) return 'bad session_kind';
  const { skill, signal } = event;
  if (!isPlainObject(skill) || !hasExactKeys(skill, ['id', 'digest'])) return 'bad skill';
  if (typeof skill.id !== 'string' || !SKILL_ID.test(skill.id)) return 'bad skill.id';
  if (typeof skill.digest !== 'string' || !/^(unresolved|sha256:[0-9a-f]{64})$/.test(skill.digest)) return 'bad skill.digest';
  if (!isPlainObject(signal) || !hasExactKeys(signal, ['type', 'strength', 'error_class', 'count'])) return 'bad signal';
  const classes = Object.prototype.hasOwnProperty.call(SIGNALS, signal.type) ? SIGNALS[signal.type] : null;
  if (!classes) return 'bad signal.type';
  if (!Object.prototype.hasOwnProperty.call(classes, signal.error_class)) return 'bad signal.error_class';
  if (signal.strength !== classes[signal.error_class]) return 'bad signal.strength';
  if (!Number.isInteger(signal.count) || signal.count < 0 || signal.count > 1_000_000) return 'bad signal.count';
  if (event.fingerprint !== fingerprintOf(skill.id, skill.digest, signal.type, signal.error_class)) return 'bad fingerprint';
  if (!Array.isArray(event.evidence_refs) || event.evidence_refs.length > MAX_EVIDENCE_REFS) return 'bad evidence_refs';
  for (const ref of event.evidence_refs) {
    if (!isPlainObject(ref) || !hasExactKeys(ref, ['kind', 'line', 'tool'])) return 'bad evidence ref';
    if (!REF_KINDS.includes(ref.kind)) return 'bad evidence ref kind';
    if (!Number.isInteger(ref.line) || ref.line < 1 || ref.line > 100_000_000) return 'bad evidence ref line';
    if (ref.tool !== null && (typeof ref.tool !== 'string' || !TOOL_NAME.test(ref.tool))) return 'bad evidence ref tool';
  }
  return null;
}

function safeToolName(name) {
  return typeof name === 'string' && TOOL_NAME.test(name) ? name : 'other';
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n');
}

/** The closed `[type, error_class]` of a failed tool result. Text is only matched, never kept. */
function classifyToolError(toolName, text) {
  if (text.startsWith('[pi-permission-system] The user denied')) return ['denied_tool_call', 'user_denied'];
  if (text.startsWith('[pi-permission-system]')) return ['denied_tool_call', 'policy_denied'];
  if (text.startsWith('NOTE: This is not an error - this block') || /^pi-light-kit (rule|security|owned)/.test(text)
    || /\.cjs failed closed with exit \d+$/.test(text)) return ['denied_tool_call', 'hook_block'];
  if (/\btimed out\b|\btimeout\b/i.test(text)) return ['tool_error', 'timeout'];
  if (/\bENOENT\b|No such file or directory|\bnot found\b/i.test(text)) return ['tool_error', 'not_found'];
  if (toolName === 'edit') return ['tool_error', 'edit_mismatch'];
  if (toolName === 'bash') return ['tool_error', 'command_failed'];
  return ['tool_error', 'unclassified'];
}

function resolveSkillFile(location, cwd) {
  if (typeof location !== 'string' || !location || location.includes('\0')) return null;
  const match = SKILL_FILE.exec(location);
  if (!match || !SKILL_ID.test(match[1])) return null;
  const expanded = location.startsWith('~/') ? path.join(require('os').homedir(), location.slice(2)) : location;
  return { id: match[1], file: path.resolve(cwd || '/', expanded) };
}

/** True when a tool call's own arguments point inside `skillDir`. */
function callTargetsDirectory(args, skillDir) {
  if (!isPlainObject(args)) return false;
  const prefix = `${skillDir}${path.sep}`;
  for (const key of ['path', 'file_path', 'command']) {
    const value = args[key];
    if (typeof value === 'string' && value.length <= 64 * 1024 && value.includes(prefix)) return true;
  }
  return false;
}

/**
 * Events of one finished session.
 *
 * @param {object} input
 * @param {string[]} input.lines raw JSONL lines of the session file, in order
 * @param {string} input.sessionId
 * @param {string} input.projectDir directory that identifies the project
 * @param {string} input.cwd directory relative skill paths resolve against
 * @param {'main'|'subagent'} input.sessionKind
 * @param {Date} [input.now]
 * @returns {object[]} one event per invoked skill and signal category
 */
function extractSessionEvents(input) {
  const { lines, sessionId, projectDir, cwd } = input;
  const sessionKind = SESSION_KINDS.includes(input.sessionKind) ? input.sessionKind : 'main';
  const recordedAt = (input.now || new Date()).toISOString();
  const skills = new Map(); // id -> { id, file, dir, signals: Map<"type\0class", { count, refs }> }
  const calls = new Map(); // toolCallId -> { key, name, args, skillId, counted }
  const failedKeys = new Set();
  let active = null;
  let sessionStart = Number.NaN;
  let lastAssistant = null;

  const invoke = (resolved) => {
    if (!resolved) return;
    let skill = skills.get(resolved.id);
    if (!skill) {
      skill = { id: resolved.id, file: resolved.file, dir: path.dirname(resolved.file), signals: new Map() };
      skills.set(resolved.id, skill);
    }
    active = skill;
  };
  const addSignal = (skill, type, errorClass, ref) => {
    if (!skill) return;
    const key = `${type}\0${errorClass}`;
    let signal = skill.signals.get(key);
    if (!signal) {
      signal = { type, errorClass, count: 0, refs: [] };
      skill.signals.set(key, signal);
    }
    signal.count += 1;
    if (ref && signal.refs.length < MAX_EVIDENCE_REFS) signal.refs.push(ref);
  };

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (!raw || raw.length < 2) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    if (!isPlainObject(entry)) continue;
    const line = index + 1;
    if (entry.type === 'session') {
      if (Number.isNaN(sessionStart)) sessionStart = Date.parse(entry.timestamp);
      continue;
    }
    if (entry.type !== 'message' || !isPlainObject(entry.message)) continue;
    const message = entry.message;
    // A fork or a context-inheriting child copies its parent's history. Skill
    // invocations in that history still say which skill is in force, but its
    // trouble belongs to the parent session and is not counted twice.
    const entryTime = Date.parse(entry.timestamp);
    const inherited = !Number.isNaN(sessionStart) && !Number.isNaN(entryTime) && entryTime < sessionStart;

    if (message.role === 'user') {
      const tag = SKILL_TAG.exec(messageText(message.content).slice(0, 8192));
      if (tag) invoke(resolveSkillFile(tag[1], cwd));
      continue;
    }
    if (message.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!isPlainObject(block) || block.type !== 'toolCall') continue;
        const name = String(block.name || '').toLowerCase();
        const args = isPlainObject(block.arguments) ? block.arguments : {};
        if (name === 'read') invoke(resolveSkillFile(args.path || args.file_path, cwd));
        let key;
        try { key = shortHash(`${name}\0${JSON.stringify(args)}`); } catch { key = null; }
        if (typeof block.id === 'string') calls.set(block.id, { key, name, args, skillId: active ? active.id : null });
        if (key && failedKeys.has(key) && !inherited) {
          addSignal(active, 'retry', 'repeated_call', { kind: 'tool_call', line, tool: safeToolName(name) });
        }
      }
      if (!inherited) {
        lastAssistant = { stopReason: message.stopReason, line, skill: active };
        if (message.stopReason === 'aborted') addSignal(active, 'user_interrupt', 'aborted', { kind: 'assistant', line, tool: null });
      }
      continue;
    }
    if (message.role === 'toolResult' && message.isError === true) {
      const call = calls.get(message.toolCallId);
      if (call && call.key) failedKeys.add(call.key);
      if (inherited) continue;
      const name = String(message.toolName || (call && call.name) || '').toLowerCase();
      const ref = { kind: 'tool_result', line, tool: safeToolName(name) };
      let [type, errorClass] = classifyToolError(name, messageText(message.content).slice(0, 4096));
      let owner = call && call.skillId ? skills.get(call.skillId) : active;
      if (type === 'tool_error' && call) {
        for (const skill of skills.values()) {
          if (callTargetsDirectory(call.args, skill.dir)) {
            owner = skill;
            errorClass = 'skill_resource';
            break;
          }
        }
      }
      addSignal(owner, type, errorClass, ref);
    }
  }

  if (lastAssistant && lastAssistant.stopReason === 'error') {
    addSignal(lastAssistant.skill, 'task_failure', 'model_error', { kind: 'assistant', line: lastAssistant.line, tool: null });
  } else if (lastAssistant && lastAssistant.stopReason === 'length') {
    addSignal(lastAssistant.skill, 'task_failure', 'output_limit', { kind: 'assistant', line: lastAssistant.line, tool: null });
  }

  const sessionReference = sessionRef(sessionId);
  const projectReference = projectRef(projectDir);
  const dogfoodRan = skills.has(DOGFOOD_SKILL_ID);
  const events = [];
  for (const skill of skills.values()) {
    const digest = skillDigest(skill.file);
    const signals = [...skill.signals.values()];
    if (dogfoodRan && skill.id !== DOGFOOD_SKILL_ID) signals.push({ type: 'explicit_dogfood', errorClass: 'none', count: 1, refs: [] });
    if (!signals.length) signals.push({ type: 'none', errorClass: 'none', count: 0, refs: [] });
    for (const signal of signals) {
      const fingerprint = fingerprintOf(skill.id, digest, signal.type, signal.errorClass);
      events.push({
        schema_version: SCHEMA_VERSION,
        event_id: eventIdOf(sessionReference, fingerprint),
        recorded_at: recordedAt,
        session_ref: sessionReference,
        project_ref: projectReference,
        runtime: RUNTIME,
        session_kind: sessionKind,
        skill: { id: skill.id, digest },
        signal: { type: signal.type, strength: SIGNALS[signal.type][signal.errorClass], error_class: signal.errorClass, count: signal.count },
        fingerprint,
        evidence_refs: signal.refs,
      });
    }
  }
  return events;
}

module.exports = {
  DOGFOOD_SKILL_ID,
  MAX_EVIDENCE_REFS,
  SCHEMA_VERSION,
  SIGNALS,
  SKILL_ID,
  STRENGTHS,
  eventProblem,
  extractSessionEvents,
  projectRef,
  sessionRef,
  shortHash,
  skillDigest,
};
