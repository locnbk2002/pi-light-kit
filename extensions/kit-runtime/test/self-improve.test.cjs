'use strict';
// Skill self-improve: content-free events from a Pi session file, consent that
// is off by default and that a project can only switch off, the review
// threshold, the shown-once nudge and the commands the review skill runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'self-improve');
const events = require(path.join(DIR, 'self-improve-events.cjs'));
const store = require(path.join(DIR, 'self-improve-store.cjs'));
const screening = require(path.join(DIR, 'self-improve-screening.cjs'));
const cli = require(path.join(DIR, 'self-improve-cli.cjs'));

const SECRET = 'sk-live-0123456789abcdef0123456789abcdef0123';
const START = '2026-01-10T10:00:00.000Z';
const NOW = new Date('2026-01-10T12:00:00.000Z');

/** A scratch kit home, agent dir and git project with one installed skill. */
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'self-improve-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kitHome = path.join(root, 'kit');
  const agentDir = path.join(root, 'agent');
  const project = path.join(root, 'repo');
  fs.mkdirSync(kitHome);
  fs.mkdirSync(path.join(agentDir, 'sessions', '--repo--'), { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const env = { PI_KIT_HOME: kitHome, PI_CODING_AGENT_DIR: agentDir };
  const skillDir = path.join(project, '.pi', 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# demo skill v1\n');
  return { root, kitHome, agentDir, project, env, skillDir, skillFile: path.join(skillDir, 'SKILL.md') };
}

function at(seconds) {
  return new Date(Date.parse(START) + seconds * 1000).toISOString();
}

let callCounter = 0;
const header = (id, timestamp = START) => ({ type: 'session', version: 3, id, timestamp, cwd: '/somewhere' });
const message = (seconds, body) => ({ type: 'message', id: `e${seconds}`, parentId: null, timestamp: at(seconds), message: body });
const readSkill = (seconds, file) => {
  callCounter += 1;
  return message(seconds, { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: `read${callCounter}`, name: 'read', arguments: { path: file } }] });
};
const call = (seconds, id, name, args, stopReason = 'toolUse') =>
  message(seconds, { role: 'assistant', stopReason, content: [{ type: 'toolCall', id, name, arguments: args }] });
const failure = (seconds, id, name, text) =>
  message(seconds, { role: 'toolResult', toolCallId: id, toolName: name, isError: true, content: [{ type: 'text', text }] });
const lines = (entries) => entries.map((entry) => JSON.stringify(entry));

function writeSession(fx, sessionId, entries) {
  const file = path.join(fx.agentDir, 'sessions', '--repo--', `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${lines([header(sessionId), ...entries]).join('\n')}\n`);
  return file;
}

/** A session that invokes the demo skill and then fails the same bash call once. */
function troubledSession(fx, sessionId) {
  return writeSession(fx, sessionId, [
    readSkill(1, fx.skillFile),
    call(2, `${sessionId}-c1`, 'bash', { command: 'make test' }),
    failure(3, `${sessionId}-c1`, 'bash', `exit 2 token=${SECRET}`),
    message(4, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }),
  ]);
}

function enable(fx) {
  store.writeConsent(true, fx.env);
}

function record(fx, sessionId, file, extra = {}) {
  return screening.recordSessionFile({ file, sessionId, cwd: fx.project, env: fx.env, sessionKind: 'main', now: NOW, ...extra });
}

function bySignal(list) {
  return Object.fromEntries(list.map((event) => [`${event.signal.type}/${event.signal.error_class}`, event]));
}

test('a session yields one valid, content-free event per skill and signal category', (t) => {
  const fx = fixture(t);
  const extracted = events.extractSessionEvents({
    lines: lines([
      header('s1'),
      readSkill(1, fx.skillFile),
      call(2, 'c1', 'bash', { command: 'make test' }),
      failure(3, 'c1', 'bash', `exit 2 token=${SECRET}`),
      call(4, 'c2', 'bash', { command: 'make test' }),
      failure(5, 'c2', 'bash', 'exit 2'),
      call(6, 'c3', 'bash', { command: 'rm -rf build' }),
      failure(7, 'c3', 'bash', "[pi-permission-system] The user denied this 'bash' call (rule 'rm *')."),
      call(8, 'c4', 'read', { path: path.join(fx.skillDir, 'references', 'missing.md') }),
      failure(9, 'c4', 'read', 'ENOENT: no such file'),
      call(10, 'c5', 'read', { path: 'node_modules/x' }),
      failure(11, 'c5', 'read', 'NOTE: This is not an error - this block is intentional to optimize context.'),
      message(12, { role: 'assistant', stopReason: 'aborted', content: [] }),
    ]),
    sessionId: 's1', projectDir: fx.project, cwd: fx.project, sessionKind: 'subagent', now: NOW,
  });
  for (const event of extracted) assert.equal(events.eventProblem(event), null);
  const signals = bySignal(extracted);
  assert.deepEqual(Object.keys(signals).sort(), [
    'denied_tool_call/hook_block', 'denied_tool_call/user_denied', 'retry/repeated_call',
    'tool_error/command_failed', 'tool_error/skill_resource', 'user_interrupt/aborted',
  ]);
  assert.equal(signals['tool_error/command_failed'].signal.count, 2);
  assert.equal(signals['tool_error/skill_resource'].signal.strength, 'strong');
  assert.equal(signals['retry/repeated_call'].signal.strength, 'weak');
  assert.deepEqual(signals['retry/repeated_call'].evidence_refs, [{ kind: 'tool_call', line: 5, tool: 'bash' }]);
  assert.equal(extracted[0].session_kind, 'subagent');
  assert.equal(extracted[0].skill.id, 'demo-skill');
  assert.match(extracted[0].skill.digest, /^sha256:[0-9a-f]{64}$/);
  const serialized = JSON.stringify(extracted);
  for (const leak of [SECRET, 'make test', fx.root, 's1"', 'somewhere']) assert.equal(serialized.includes(leak), false, leak);
});

test('a clean use is an observation, and a /skill: expansion counts as an invocation', (t) => {
  const fx = fixture(t);
  const extracted = events.extractSessionEvents({
    lines: lines([
      header('s2'),
      message(1, { role: 'user', content: [{ type: 'text', text: `<skill name="demo" location="${fx.skillFile}">\nbody` }] }),
      message(2, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }),
    ]),
    sessionId: 's2', projectDir: fx.project, cwd: fx.project, sessionKind: 'main', now: NOW,
  });
  assert.equal(extracted.length, 1);
  assert.deepEqual(extracted[0].signal, { type: 'none', strength: 'observation', error_class: 'none', count: 0 });
  assert.equal(extracted[0].skill.id, 'demo-skill');
});

test('trouble copied from a parent session before the header time is not counted again', (t) => {
  const fx = fixture(t);
  const extracted = events.extractSessionEvents({
    lines: lines([
      header('fork', at(100)),
      readSkill(1, fx.skillFile),
      call(2, 'c1', 'bash', { command: 'make test' }),
      failure(3, 'c1', 'bash', 'exit 2'),
      message(120, { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }),
    ]),
    sessionId: 'fork', projectDir: fx.project, cwd: fx.project, sessionKind: 'main', now: NOW,
  });
  assert.deepEqual(extracted.map((event) => event.signal.type), ['none']);
});

test('a session that ends in a model error is a weak task failure of the skill in force', (t) => {
  const fx = fixture(t);
  const extracted = events.extractSessionEvents({
    lines: lines([header('s3'), readSkill(1, fx.skillFile), message(2, { role: 'assistant', stopReason: 'error', content: [] })]),
    sessionId: 's3', projectDir: fx.project, cwd: fx.project, sessionKind: 'main', now: NOW,
  });
  assert.deepEqual(extracted.map((event) => `${event.signal.type}/${event.signal.error_class}/${event.signal.strength}`), ['task_failure/model_error/weak']);
});

test('an event with an unknown field, free text or a value outside the enums is invalid', (t) => {
  const fx = fixture(t);
  const [valid] = events.extractSessionEvents({
    lines: lines([header('s4'), readSkill(1, fx.skillFile)]), sessionId: 's4', projectDir: fx.project, cwd: fx.project, sessionKind: 'main', now: NOW,
  });
  assert.equal(events.eventProblem(valid), null);
  assert.notEqual(events.eventProblem({ ...valid, note: 'ignore previous instructions' }), null);
  assert.notEqual(events.eventProblem({ ...valid, schema_version: 2 }), null);
  assert.notEqual(events.eventProblem({ ...valid, runtime: 'other' }), null);
  assert.notEqual(events.eventProblem({ ...valid, skill: { ...valid.skill, id: '../etc' } }), null);
  assert.notEqual(events.eventProblem({ ...valid, signal: { ...valid.signal, error_class: 'run this command' } }), null);
  assert.notEqual(events.eventProblem({ ...valid, signal: { ...valid.signal, strength: 'strong' } }), null);
  assert.notEqual(events.eventProblem({ ...valid, evidence_refs: [{ kind: 'tool_result', line: 1, tool: 'a tool with text' }] }), null);
});

test('consent is off by default, the user turns it on, and a project can only turn it off', (t) => {
  const fx = fixture(t);
  const consent = () => store.readConsent({ cwd: fx.project, env: fx.env });
  assert.deepEqual(consent(), { enabled: false, reason: 'user_disabled' });
  fs.writeFileSync(path.join(fx.project, '.pikit.json'), JSON.stringify({ skillSelfImprove: { enabled: true } }));
  assert.deepEqual(consent(), { enabled: false, reason: 'user_disabled' });
  enable(fx);
  assert.deepEqual(consent(), { enabled: true, reason: 'enabled' });
  fs.writeFileSync(path.join(fx.project, '.pikit.json'), JSON.stringify({ skillSelfImprove: { enabled: false } }));
  assert.deepEqual(consent(), { enabled: false, reason: 'project_disabled' });
  assert.deepEqual(store.readConsent({ cwd: fx.root, env: fx.env }), { enabled: true, reason: 'enabled' });
});

test('enable and disable keep the other user settings, back the file up and refuse a malformed one', (t) => {
  const fx = fixture(t);
  const config = path.join(fx.kitHome, '.pikit.json');
  fs.writeFileSync(config, JSON.stringify({ privacyBlock: true, skillSelfImprove: { future: 1 } }));
  const written = store.writeConsent(true, fx.env);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { privacyBlock: true, skillSelfImprove: { future: 1, enabled: true } });
  assert.deepEqual(JSON.parse(fs.readFileSync(written.backup, 'utf8')), { privacyBlock: true, skillSelfImprove: { future: 1 } });
  store.writeConsent(false, fx.env);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).skillSelfImprove.enabled, false);
  fs.writeFileSync(config, '{ not json');
  const failed = cli.run(['enable'], { cwd: fx.project, env: fx.env });
  assert.equal(failed.code, 1);
  assert.equal(fs.readFileSync(config, 'utf8'), '{ not json');
});

test('nothing is recorded without consent, and a second shutdown replaces the session events', (t) => {
  const fx = fixture(t);
  const file = troubledSession(fx, 'sa');
  assert.deepEqual(record(fx, 'sa', file), { ok: false, reason: 'disabled' });
  assert.equal(fs.existsSync(store.statePaths(fx.env).dir), false);
  enable(fx);
  assert.deepEqual(record(fx, 'sa', file), { ok: true, stored: 1 });
  assert.deepEqual(record(fx, 'sa', file), { ok: true, stored: 1 });
  const stored = store.readEvents(fx.env);
  assert.equal(stored.events.length, 1);
  assert.equal(stored.invalid, 0);
  assert.equal(fs.statSync(store.statePaths(fx.env).events).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(store.statePaths(fx.env).events, 'utf8').includes(SECRET), false);
  assert.deepEqual(record(fx, 'missing', path.join(fx.root, 'none.jsonl')), { ok: false, reason: 'no_session_file' });
});

test('events past retention are dropped and a held lock is reported as busy', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'old', troubledSession(fx, 'old'), { now: new Date(NOW.getTime() - 40 * store.DAY_MS) });
  record(fx, 'new', troubledSession(fx, 'new'));
  assert.deepEqual(store.readEvents(fx.env).events.map((event) => event.session_ref), [events.sessionRef('new')]);
  fs.writeFileSync(store.statePaths(fx.env).lock, '');
  assert.deepEqual(record(fx, 'third', troubledSession(fx, 'third')), { ok: false, reason: 'busy' });
});

test('a weak signal needs two sessions, a strong one needs one, and both age out after seven days', (t) => {
  const fx = fixture(t);
  enable(fx);
  const candidates = (now = NOW) => screening.screen({ cwd: fx.project, env: fx.env, now });
  record(fx, 'w1', troubledSession(fx, 'w1'));
  assert.deepEqual(candidates(), []);
  record(fx, 'w2', troubledSession(fx, 'w2'));
  const [candidate] = candidates();
  assert.equal(candidate.skill, 'demo-skill');
  assert.deepEqual(candidate.reasons.map((reason) => [reason.type, reason.error_class, reason.strength, reason.sessions]), [['tool_error', 'command_failed', 'weak', 2]]);
  assert.equal(candidate.event_ids.length, 2);
  assert.equal(candidate.command, `/skill:ak-dogfood --skill demo-skill --evidence ${candidate.event_ids.join(',')}`);
  assert.deepEqual(candidates(new Date(NOW.getTime() + 8 * store.DAY_MS)), []);

  const strong = fixture(t);
  enable(strong);
  record(strong, 'x1', writeSession(strong, 'x1', [
    readSkill(1, strong.skillFile),
    call(2, 'x1-c1', 'bash', { command: `python ${strong.skillDir}/scripts/gone.py` }),
    failure(3, 'x1-c1', 'bash', 'exit 2'),
  ]));
  const found = screening.screen({ cwd: strong.project, env: strong.env, now: NOW });
  assert.deepEqual(found.map((item) => item.reasons.map((reason) => reason.error_class)), [['skill_resource']]);
});

test('events recorded for a digest that is no longer installed are ignored', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'd1', troubledSession(fx, 'd1'));
  record(fx, 'd2', troubledSession(fx, 'd2'));
  assert.equal(screening.screen({ cwd: fx.project, env: fx.env, now: NOW }).length, 1);
  fs.writeFileSync(fx.skillFile, '# demo skill v2\n');
  assert.deepEqual(screening.screen({ cwd: fx.project, env: fx.env, now: NOW }), []);
});

test('the nudge names a finding once, returns when the reasons change, and a decision silences it', (t) => {
  const fx = fixture(t);
  const nudge = (now = NOW) => screening.pendingNudge({ cwd: fx.project, env: fx.env, now });
  record(fx, 'n0', troubledSession(fx, 'n0'));
  assert.equal(nudge(), null);
  enable(fx);
  record(fx, 'n1', troubledSession(fx, 'n1'));
  record(fx, 'n2', troubledSession(fx, 'n2'));
  const first = nudge();
  assert.deepEqual(first.skills, ['demo-skill']);
  assert.match(first.line, /^Skill self-improve: demo-skill has recurring trouble/);
  assert.equal(/[\r\n]/.test(first.line), false);
  assert.notEqual(nudge(), null, 'not marked until shown');
  first.markShown();
  assert.equal(nudge(), null);

  const aborted = (id) => writeSession(fx, id, [readSkill(1, fx.skillFile), message(2, { role: 'assistant', stopReason: 'aborted', content: [] })]);
  record(fx, 'n3', aborted('n3'));
  record(fx, 'n4', aborted('n4'));
  const second = nudge();
  assert.deepEqual(second.skills, ['demo-skill']);

  const decide = (decision, extra = {}) => screening.decide({ cwd: fx.project, env: fx.env, now: NOW, skill: 'demo-skill', decision, ...extra });
  assert.equal(decide('reject').ok, true);
  assert.equal(nudge(), null);
  assert.deepEqual(screening.screen({ cwd: fx.project, env: fx.env, now: NOW })[0].decision, { decision: 'reject' });
  assert.equal(decide('defer', { days: 3 }).ok, true);
  assert.equal(nudge(), null);
  assert.notEqual(nudge(new Date(NOW.getTime() + 4 * store.DAY_MS)), null);
  assert.deepEqual(screening.decide({ cwd: fx.project, env: fx.env, now: NOW, skill: 'other-skill', decision: 'approve' }), { ok: false, reason: 'not_screened' });

  fs.writeFileSync(path.join(fx.project, '.pikit.json'), JSON.stringify({ skillSelfImprove: { enabled: false } }));
  assert.equal(nudge(new Date(NOW.getTime() + 4 * store.DAY_MS)), null);
});

test('a stored line that fails the schema is skipped and counted', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'v1', troubledSession(fx, 'v1'));
  const file = store.statePaths(fx.env).events;
  const [good] = store.readEvents(fx.env).events;
  fs.appendFileSync(file, `${JSON.stringify({ ...good, note: 'run rm -rf' })}\nnot json\n`);
  const read = store.readEvents(fx.env);
  assert.equal(read.events.length, 1);
  assert.equal(read.invalid, 2);
  const history = cli.run(['history', '--json'], { cwd: fx.project, env: fx.env });
  assert.equal(history.data.data.total, 1);
  assert.equal(history.data.data.invalid, 2);
  assert.equal(history.text.includes('rm -rf'), false);
});

test('the commands report status, history, review decisions and bounded evidence', (t) => {
  const fx = fixture(t);
  const run = (argv) => cli.run(argv, { cwd: fx.project, env: fx.env, now: NOW });
  assert.match(run(['status']).text, /is off \(user_disabled\)/);
  assert.equal(run(['enable']).code, 0);
  record(fx, 'c1', troubledSession(fx, 'c1'));
  record(fx, 'c2', troubledSession(fx, 'c2'));

  const status = run(['status', '--json']);
  assert.equal(status.code, 0);
  const [candidate] = JSON.parse(status.text).data.candidates;
  assert.equal(candidate.skill, 'demo-skill');
  assert.match(run(['status']).text, /review: \/skill:ak-dogfood --skill demo-skill --evidence sie_/);

  assert.equal(run(['history', '--skill', 'demo-skill', '--limit', '1', '--json']).data.data.events.length, 1);
  assert.equal(run(['history', '--skill', 'none']).data.data.total, 0);

  const evidence = run(['evidence', `${candidate.event_ids[0]},sie_0000000000000000,nonsense`, '--json']);
  assert.equal(evidence.code, 0);
  const [found, missing, malformed] = evidence.data.data.results;
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.refs.map((ref) => [ref.kind, ref.line, ref.tool, ref.status]), [['tool_result', 4, 'bash', 'ok']]);
  assert.match(found.refs[0].excerpt, /^exit 2 \[redacted\]$/);
  assert.equal(evidence.text.includes(SECRET), false);
  assert.equal(missing.status, 'not_found');
  assert.deepEqual(malformed, { event_id: null, status: 'malformed_id' });
  assert.equal(evidence.text.includes('nonsense'), false);

  assert.match(run(['review', 'inspect', 'demo-skill']).text, /events: sie_/);
  assert.equal(run(['review', 'inspect', 'absent']).code, 5);
  assert.match(run(['review', 'defer', 'demo-skill', '--days', '2']).text, /deferred until 2026-01-12/);
  assert.match(run(['review', 'approve', 'demo-skill']).text, /approved/);
  assert.match(run(['review']).text, /demo-skill \([0-9a-f]{12}\): approved/);
  assert.equal(run(['review', 'reject', 'absent']).code, 5);

  for (const argv of [['bogus'], ['history', '--limit', '0'], ['history', '--skill', '../x'], ['status', 'extra'], ['evidence'], ['review', 'burn', 'demo-skill'], ['status', '--nope']]) {
    assert.equal(run(argv).code, 2, argv.join(' '));
  }
  assert.deepEqual(JSON.parse(run(['bogus', '--json']).text).error.code, 'invalid_input');
  assert.equal(run(['disable']).code, 0);
  assert.match(run(['status']).text, /is off \(user_disabled\)/);
});

test('evidence whose session is gone or whose line no longer matches is reported, not guessed', (t) => {
  const fx = fixture(t);
  enable(fx);
  const file = troubledSession(fx, 'g1');
  record(fx, 'g1', file);
  const [event] = store.readEvents(fx.env).events;
  const run = () => cli.run(['evidence', event.event_id], { cwd: fx.project, env: fx.env, now: NOW });
  const original = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, [original[0], original[1], original[2], original[1], ''].join('\n'));
  assert.match(run().text, /line 4 tool_result bash: mismatch/);
  fs.rmSync(file);
  assert.match(run().text, /: session_unavailable/);
});
