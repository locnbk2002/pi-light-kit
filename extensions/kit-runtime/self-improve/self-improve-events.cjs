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
const DOGFOOD_SKILL_ID = 'dogfood';
// Sessions recorded before the skill was renamed still name it this way.
const DOGFOOD_SKILL_IDS = new Set([DOGFOOD_SKILL_ID, 'ak-dogfood']); // crossref-guard: ignore

const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,48}$/;
const SKILL_FILE = /(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/;
const SNAPSHOT_ENTRY_TYPE = 'pi-kit-skill-digest';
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

const MAX_LINK_HOPS = 40;

/**
 * The real path of `file`, or null when a symbolic link on the way to it was
 * created or retargeted after `since`: the path then no longer leads where it
 * led when the session used it.
 */
function stableRealPath(file, since) {
  const split = (absolute) => {
    const { root } = path.parse(absolute);
    return { root, parts: absolute.slice(root.length).split(path.sep).filter(Boolean) };
  };
  let { root: current, parts: pending } = split(path.resolve(file));
  let hops = 0;
  while (pending.length) {
    const next = path.join(current, pending.shift());
    const info = fs.lstatSync(next);
    if (!info.isSymbolicLink()) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS || info.ctimeMs > since) return null;
    const target = split(path.resolve(current, fs.readlinkSync(next)));
    pending = [...target.parts, ...pending];
    current = target.root;
  }
  return current;
}

/**
 * Digest of a skill file as the session loaded it, or `unresolved` when that
 * cannot be established. The digest of newer content is never reported for
 * older trouble.
 *
 * The snapshot the runtime wrote into the session when the skill was invoked
 * settles it. Without one (an older session, or recording was off then) the
 * file is trusted only when nothing about it changed since: not the file, not
 * its folder, not a link on the way to it.
 */
function skillDigestAsOf(skill, snapshots) {
  const recorded = snapshots.get(pathRef(skill.file));
  if (recorded) return recorded.size === 1 ? [...recorded][0] : 'unresolved';
  const since = skill.invokedAt;
  if (!Number.isFinite(since)) return 'unresolved';
  try {
    if (stableRealPath(skill.requested, since) !== skill.file) return 'unresolved';
    const file = fs.statSync(skill.file);
    const folder = fs.statSync(path.dirname(skill.file));
    if (Math.max(file.mtimeMs, file.ctimeMs, folder.ctimeMs) > since) return 'unresolved';
  } catch {
    return 'unresolved';
  }
  return skillDigest(skill.file);
}

function realPathOrSelf(file) {
  try { return fs.realpathSync(file); } catch { return file; }
}

/** Opaque ref of a skill file's real path, so a snapshot holds no path. */
function pathRef(realFile) {
  return `skp_${shortHash(`skill-file\0${realFile}`)}`;
}

/**
 * What the runtime appends to a session when a skill is invoked: which file
 * (as an opaque ref) had which digest at that moment. Null when `location`
 * is not a readable skill file.
 * @returns {{ path_ref: string, digest: string } | null}
 */
function skillSnapshot(location, cwd) {
  const resolved = resolveSkillFile(location, cwd);
  if (!resolved) return null;
  const file = realPathOrSelf(resolved.file);
  const digest = skillDigest(file);
  return digest === 'unresolved' ? null : { path_ref: pathRef(file), digest };
}

/** The `location` of a `/skill:` expansion at the start of a prompt, or null. */
function expandedSkillLocation(prompt) {
  const tag = typeof prompt === 'string' ? SKILL_TAG.exec(prompt.slice(0, 8192)) : null;
  return tag ? tag[1] : null;
}

const MAX_FAILED_CHAIN = 5000;

/** True when `key` failed earlier on this conversation branch. */
function failedOnBranch(failed, key) {
  let steps = 0;
  for (let node = failed; node && steps < MAX_FAILED_CHAIN; node = node.previous, steps += 1) {
    if (node.key === key) return true;
  }
  return false;
}

/** `<skill id>@<digest>`: the key of a skill version in the location index. */
function skillVersionKey(skillId, digest) {
  return `${skillId}@${digest}`;
}

/**
 * Events of one finished session.
 *
 * A session file is a tree: an entry continues the branch of its `parentId`.
 * The skill in force and the calls that already failed are therefore tracked
 * per branch, so trouble on one branch is never charged to a skill that was
 * only invoked on another.
 *
 * @param {object} input
 * @param {string[]} input.lines raw JSONL lines of the session file, in order
 * @param {string} input.sessionId
 * @param {string} input.projectDir directory that identifies the project
 * @param {string} input.cwd directory relative skill paths resolve against
 * @param {'main'|'subagent'} input.sessionKind
 * @param {Date} [input.now]
 * @returns {{ events: object[], skillFiles: Map<string, string[]> }} one event per
 *   invoked skill version and signal category, and where each resolved version
 *   is installed (kept beside the events, never inside one)
 */
function extractSessionEvents(input) {
  const { lines, sessionId, projectDir, cwd } = input;
  const sessionKind = SESSION_KINDS.includes(input.sessionKind) ? input.sessionKind : 'main';
  const recordedAt = (input.now || new Date()).toISOString();
  const skills = new Map(); // real SKILL.md path -> { key, id, file, requested, dirs, invokedAt, signals }
  const calls = new Map(); // toolCallId -> { key, name, args, skillKey }
  const states = new Map(); // entry id -> { skillKey: key into `skills`, failed }
  const snapshots = new Map(); // path ref -> digests the runtime recorded at invocation
  const root = Object.freeze({ skillKey: null, failed: null });
  let previous = root;
  let sessionStart = Number.NaN;
  let lastAssistant = null;

  // Two copies of one skill id are two skills: each is keyed by its real file.
  const invoke = (resolved, time) => {
    if (!resolved) return null;
    const file = realPathOrSelf(resolved.file);
    let skill = skills.get(file);
    if (!skill) {
      skill = {
        key: file, id: resolved.id, file, requested: resolved.file,
        dirs: new Set([path.dirname(file), path.dirname(resolved.file)]), invokedAt: Number.NaN, signals: new Map(),
      };
      skills.set(file, skill);
    }
    skill.dirs.add(path.dirname(resolved.file));
    if (Number.isFinite(time) && !(skill.invokedAt <= time)) skill.invokedAt = time;
    return skill;
  };
  const addSignal = (skillKey, type, errorClass, ref) => {
    const skill = skillKey ? skills.get(skillKey) : null;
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
    if (entry.type === 'custom' && entry.customType === SNAPSHOT_ENTRY_TYPE && isPlainObject(entry.data)) {
      const { path_ref: ref, digest } = entry.data;
      if (typeof ref === 'string' && /^skp_[0-9a-f]{16}$/.test(ref) && typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest)) {
        if (!snapshots.has(ref)) snapshots.set(ref, new Set());
        snapshots.get(ref).add(digest);
      }
    }
    let state = previous;
    if (entry.parentId === null) state = root;
    else if (typeof entry.parentId === 'string' && states.has(entry.parentId)) state = states.get(entry.parentId);
    const message = entry.type === 'message' && isPlainObject(entry.message) ? entry.message : null;
    // A fork or a context-inheriting child copies its parent's history. Skill
    // invocations in that history still say which skill is in force, but its
    // trouble belongs to the parent session and is not counted twice.
    const entryTime = Date.parse(entry.timestamp);
    const inherited = !Number.isNaN(sessionStart) && !Number.isNaN(entryTime) && entryTime < sessionStart;

    if (message && message.role === 'user') {
      const tag = SKILL_TAG.exec(messageText(message.content).slice(0, 8192));
      const skill = tag ? invoke(resolveSkillFile(tag[1], cwd), entryTime) : null;
      if (skill) state = { ...state, skillKey: skill.key };
    } else if (message && message.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!isPlainObject(block) || block.type !== 'toolCall') continue;
        const name = String(block.name || '').toLowerCase();
        const args = isPlainObject(block.arguments) ? block.arguments : {};
        const skill = name === 'read' ? invoke(resolveSkillFile(args.path || args.file_path, cwd), entryTime) : null;
        if (skill) state = { ...state, skillKey: skill.key };
        let key;
        try { key = shortHash(`${name}\0${JSON.stringify(args)}`); } catch { key = null; }
        if (typeof block.id === 'string') calls.set(block.id, { key, name, args, skillKey: state.skillKey });
        if (key && !inherited && failedOnBranch(state.failed, key)) {
          addSignal(state.skillKey, 'retry', 'repeated_call', { kind: 'tool_call', line, tool: safeToolName(name) });
        }
      }
      if (!inherited) {
        lastAssistant = { stopReason: message.stopReason, line, skillKey: state.skillKey };
        if (message.stopReason === 'aborted') addSignal(state.skillKey, 'user_interrupt', 'aborted', { kind: 'assistant', line, tool: null });
      }
    } else if (message && message.role === 'toolResult' && message.isError === true) {
      const call = calls.get(message.toolCallId);
      if (call && call.key) state = { ...state, failed: { key: call.key, previous: state.failed } };
      if (!inherited) {
        const name = String(message.toolName || (call && call.name) || '').toLowerCase();
        const ref = { kind: 'tool_result', line, tool: safeToolName(name) };
        let [type, errorClass] = classifyToolError(name, messageText(message.content).slice(0, 4096));
        let owner = call ? call.skillKey : state.skillKey;
        if (type === 'tool_error' && call) {
          for (const skill of skills.values()) {
            if ([...skill.dirs].some((dir) => callTargetsDirectory(call.args, dir))) {
              owner = skill.key;
              errorClass = 'skill_resource';
              break;
            }
          }
        }
        addSignal(owner, type, errorClass, ref);
      }
    }
    if (typeof entry.id === 'string') states.set(entry.id, state);
    previous = state;
  }

  if (lastAssistant && lastAssistant.stopReason === 'error') {
    addSignal(lastAssistant.skillKey, 'task_failure', 'model_error', { kind: 'assistant', line: lastAssistant.line, tool: null });
  } else if (lastAssistant && lastAssistant.stopReason === 'length') {
    addSignal(lastAssistant.skillKey, 'task_failure', 'output_limit', { kind: 'assistant', line: lastAssistant.line, tool: null });
  }

  const sessionReference = sessionRef(sessionId);
  const projectReference = projectRef(projectDir);
  const dogfoodRan = [...skills.values()].some((skill) => DOGFOOD_SKILL_IDS.has(skill.id));
  const byEventId = new Map();
  const skillFiles = new Map();
  for (const skill of skills.values()) {
    const digest = skillDigestAsOf(skill, snapshots);
    if (digest !== 'unresolved') {
      const versionKey = skillVersionKey(skill.id, digest);
      if (!skillFiles.has(versionKey)) skillFiles.set(versionKey, []);
      skillFiles.get(versionKey).push(skill.file);
    }
    const signals = [...skill.signals.values()];
    if (dogfoodRan && !DOGFOOD_SKILL_IDS.has(skill.id)) signals.push({ type: 'explicit_dogfood', errorClass: 'none', count: 1, refs: [] });
    if (!signals.length) signals.push({ type: 'none', errorClass: 'none', count: 0, refs: [] });
    for (const signal of signals) {
      const fingerprint = fingerprintOf(skill.id, digest, signal.type, signal.errorClass);
      const eventId = eventIdOf(sessionReference, fingerprint);
      // Identical copies of one skill share a version, so their signals are one event.
      const existing = byEventId.get(eventId);
      if (existing) {
        existing.signal.count += signal.count;
        existing.evidence_refs = [...existing.evidence_refs, ...signal.refs].slice(0, MAX_EVIDENCE_REFS);
        continue;
      }
      byEventId.set(eventId, {
        schema_version: SCHEMA_VERSION,
        event_id: eventId,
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
  return { events: [...byEventId.values()], skillFiles };
}

module.exports = {
  DOGFOOD_SKILL_ID,
  MAX_EVIDENCE_REFS,
  SCHEMA_VERSION,
  SIGNALS,
  SKILL_ID,
  SNAPSHOT_ENTRY_TYPE,
  STRENGTHS,
  eventProblem,
  expandedSkillLocation,
  extractSessionEvents,
  projectRef,
  sessionRef,
  shortHash,
  skillDigest,
  skillSnapshot,
  skillVersionKey,
  stableRealPath,
};
