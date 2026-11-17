'use strict';
// Skill self-improve: content-free events from a Pi session file, consent that
// is off by default and that a project can only switch off, the review
// threshold, the claimed-once nudge and the commands the review skill runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'self-improve');
const events = require(path.join(DIR, 'self-improve-events.cjs'));
const store = require(path.join(DIR, 'self-improve-store.cjs'));
const screening = require(path.join(DIR, 'self-improve-screening.cjs'));
const cli = require(path.join(DIR, 'self-improve-cli.cjs'));

const SECRET = 'sk-live-0123456789abcdef0123456789abcdef0123';
const SHORT_PASSWORD = 'hunter2';
// Sessions happen after the fixture's skill files are written.
const START_MS = Date.now() + 60_000;
const START = new Date(START_MS).toISOString();
const NOW = new Date(START_MS + 2 * 60 * 60 * 1000);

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
  const environment = { PI_KIT_HOME: kitHome, PI_CODING_AGENT_DIR: agentDir };
  const skillDir = path.join(project, '.pi', 'skills', 'demo-skill');
  const otherDir = path.join(project, '.pi', 'skills', 'other-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# demo skill v1\n');
  fs.writeFileSync(path.join(otherDir, 'SKILL.md'), '# other skill v1\n');
  return {
    root, kitHome, agentDir, project, environment, skillDir,
    skillFile: path.join(skillDir, 'SKILL.md'), otherFile: path.join(otherDir, 'SKILL.md'),
  };
}

function at(seconds) {
  return new Date(START_MS + seconds * 1000).toISOString();
}

const header = (id, timestamp = START) => ({ type: 'session', version: 3, id, timestamp, cwd: '/somewhere' });
const message = (seconds, body, link = {}) => ({ type: 'message', timestamp: at(seconds), message: body, ...link });
const call = (seconds, id, name, args, link) =>
  message(seconds, { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id, name, arguments: args }] }, link);
const readSkill = (seconds, file, link) => call(seconds, `read-${seconds}`, 'read', { path: file }, link);
const failure = (seconds, id, name, text, link) =>
  message(seconds, { role: 'toolResult', toolCallId: id, toolName: name, isError: true, content: [{ type: 'text', text }] }, link);
const said = (seconds, stopReason = 'stop', link) =>
  message(seconds, { role: 'assistant', stopReason, content: [{ type: 'text', text: 'ok' }] }, link);

/** JSONL lines; an entry without its own id continues the entry before it. */
function lines(entries) {
  let previous = null;
  return entries.map((entry, index) => {
    if (entry.type === 'session') return JSON.stringify(entry);
    const linked = { id: `n${index}`, parentId: previous, ...entry };
    previous = linked.id;
    return JSON.stringify(linked);
  });
}

function extract(fx, sessionId, entries, extra = {}) {
  return events.extractSessionEvents({
    lines: lines([header(sessionId, extra.startedAt), ...entries]),
    sessionId, projectDir: fx.project, cwd: fx.project, sessionKind: extra.sessionKind || 'main', now: NOW,
  });
}

function writeSession(fx, sessionId, entries) {
  const file = path.join(fx.agentDir, 'sessions', '--repo--', `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${lines([header(sessionId), ...entries]).join('\n')}\n`);
  return file;
}

/** A session that invokes the demo skill and then fails one bash call. */
function troubledSession(fx, sessionId, output = `exit 2 token=${SECRET}`) {
  return writeSession(fx, sessionId, [
    readSkill(1, fx.skillFile),
    call(2, `${sessionId}-c1`, 'bash', { command: 'make test' }),
    failure(3, `${sessionId}-c1`, 'bash', output),
    said(4),
  ]);
}

function enable(fx) {
  store.writeConsent(true, fx.environment);
}

function record(fx, sessionId, file, extra = {}) {
  return screening.recordSessionFile({ file, sessionId, cwd: fx.project, env: fx.environment, sessionKind: 'main', now: NOW, ...extra });
}

function screened(fx, now = NOW) {
  return screening.screen({ cwd: fx.project, env: fx.environment, now });
}

function signalNames(list) {
  return list.map((event) => `${event.skill.id}:${event.signal.type}/${event.signal.error_class}`).sort();
}

test('a session yields one valid, content-free event per skill and signal category', (t) => {
  const fx = fixture(t);
  const extracted = extract(fx, 's1', [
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
    said(12, 'aborted'),
  ], { sessionKind: 'subagent' });
  for (const event of extracted.events) assert.equal(events.eventProblem(event), null);
  const signals = Object.fromEntries(extracted.events.map((event) => [`${event.signal.type}/${event.signal.error_class}`, event]));
  assert.deepEqual(Object.keys(signals).sort(), [
    'denied_tool_call/hook_block', 'denied_tool_call/user_denied', 'retry/repeated_call',
    'tool_error/command_failed', 'tool_error/skill_resource', 'user_interrupt/aborted',
  ]);
  assert.equal(signals['tool_error/command_failed'].signal.count, 2);
  assert.equal(signals['tool_error/skill_resource'].signal.strength, 'strong');
  assert.equal(signals['retry/repeated_call'].signal.strength, 'weak');
  assert.deepEqual(signals['retry/repeated_call'].evidence_refs, [{ kind: 'tool_call', line: 5, tool: 'bash' }]);
  assert.equal(extracted.events[0].session_kind, 'subagent');
  assert.equal(extracted.events[0].skill.id, 'demo-skill');
  const digest = extracted.events[0].skill.digest;
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual([...extracted.skillFiles], [[`demo-skill@${digest}`, fx.skillFile]]);
  const serialized = JSON.stringify(extracted.events);
  for (const leak of [SECRET, 'make test', fx.root, 's1"', 'somewhere']) assert.equal(serialized.includes(leak), false, leak);
});

test('a clean use is an observation, and a /skill: expansion counts as an invocation', (t) => {
  const fx = fixture(t);
  const extracted = extract(fx, 's2', [
    message(1, { role: 'user', content: [{ type: 'text', text: `<skill name="demo" location="${fx.skillFile}">\nbody` }] }),
    said(2),
  ]);
  assert.equal(extracted.events.length, 1);
  assert.deepEqual(extracted.events[0].signal, { type: 'none', strength: 'observation', error_class: 'none', count: 0 });
  assert.equal(extracted.events[0].skill.id, 'demo-skill');
});

test('trouble copied from a parent session before the header time is not counted again', (t) => {
  const fx = fixture(t);
  const extracted = extract(fx, 'fork', [
    readSkill(1, fx.skillFile),
    call(2, 'c1', 'bash', { command: 'make test' }),
    failure(3, 'c1', 'bash', 'exit 2'),
    said(120),
  ], { startedAt: at(100) });
  assert.deepEqual(extracted.events.map((event) => event.signal.type), ['none']);
});

test('a session that ends in a model error is a weak task failure of the skill in force', (t) => {
  const fx = fixture(t);
  const extracted = extract(fx, 's3', [readSkill(1, fx.skillFile), said(2, 'error')]);
  assert.deepEqual(extracted.events.map((event) => `${event.signal.type}/${event.signal.error_class}/${event.signal.strength}`), ['task_failure/model_error/weak']);
});

test('trouble is charged to the skill in force on its own conversation branch', (t) => {
  const fx = fixture(t);
  const extracted = extract(fx, 'tree', [
    { ...readSkill(1, fx.skillFile), id: 'a' },
    { ...readSkill(2, fx.otherFile), id: 'b' },
    { ...call(3, 'on-b', 'bash', { command: 'make test' }), id: 'b-call' },
    { ...failure(4, 'on-b', 'bash', 'exit 2'), id: 'b-fail' },
    // Back on the branch where only the demo skill was invoked.
    { ...call(5, 'on-a', 'bash', { command: 'make test' }), id: 'a-call', parentId: 'a' },
    { ...failure(6, 'on-a', 'bash', 'request timed out'), id: 'a-fail' },
  ]);
  assert.deepEqual(signalNames(extracted.events), ['demo-skill:tool_error/timeout', 'other-skill:tool_error/command_failed']);
  assert.equal(extracted.events.some((event) => event.signal.type === 'retry'), false, 'a failure on another branch is not a retry');
});

test('a skill file that changed after it was invoked has an unresolved digest', (t) => {
  const fx = fixture(t);
  const entries = [readSkill(1, fx.skillFile), call(2, 'c1', 'bash', { command: `python ${fx.skillDir}/scripts/gone.py` }), failure(3, 'c1', 'bash', 'exit 2')];
  assert.match(extract(fx, 'before', entries).events[0].skill.digest, /^sha256:/);
  const later = new Date(START_MS + 60 * 60 * 1000);
  fs.writeFileSync(fx.skillFile, '# demo skill v2\n');
  fs.utimesSync(fx.skillFile, later, later);
  const changed = extract(fx, 'after', entries);
  assert.deepEqual(changed.events.map((event) => event.skill.digest), ['unresolved']);
  assert.equal(changed.skillFiles.size, 0);

  enable(fx);
  const file = writeSession(fx, 'after', entries);
  assert.deepEqual(record(fx, 'after', file), { ok: true, stored: 1 });
  assert.deepEqual(screened(fx), [], 'an unresolved digest never qualifies, even on a strong signal');
});

test('an event with an unknown field, free text or a value outside the enums is invalid', (t) => {
  const fx = fixture(t);
  const [valid] = extract(fx, 's4', [readSkill(1, fx.skillFile)]).events;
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
  const consent = () => store.readConsent({ cwd: fx.project, env: fx.environment });
  assert.deepEqual(consent(), { enabled: false, reason: 'user_disabled' });
  fs.writeFileSync(path.join(fx.project, '.pikit.json'), JSON.stringify({ skillSelfImprove: { enabled: true } }));
  assert.deepEqual(consent(), { enabled: false, reason: 'user_disabled' });
  enable(fx);
  assert.deepEqual(consent(), { enabled: true, reason: 'enabled' });
  fs.writeFileSync(path.join(fx.project, '.pikit.json'), JSON.stringify({ skillSelfImprove: { enabled: false } }));
  assert.deepEqual(consent(), { enabled: false, reason: 'project_disabled' });
  assert.deepEqual(store.readConsent({ cwd: fx.root, env: fx.environment }), { enabled: true, reason: 'enabled' });
});

test('enable and disable keep the other user settings, back the file up and refuse a malformed one', (t) => {
  const fx = fixture(t);
  const config = path.join(fx.kitHome, '.pikit.json');
  fs.writeFileSync(config, JSON.stringify({ privacyBlock: true, skillSelfImprove: { future: 1 } }));
  const written = store.writeConsent(true, fx.environment);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { privacyBlock: true, skillSelfImprove: { future: 1, enabled: true } });
  assert.deepEqual(JSON.parse(fs.readFileSync(written.backup, 'utf8')), { privacyBlock: true, skillSelfImprove: { future: 1 } });
  store.writeConsent(false, fx.environment);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).skillSelfImprove.enabled, false);
});

test('a failure names a fixed category and never quotes the config or a path', (t) => {
  const fx = fixture(t);
  const config = path.join(fx.kitHome, '.pikit.json');
  const malformed = `{ "apiKey": ${SHORT_PASSWORD}-not-json`;
  fs.writeFileSync(config, malformed);
  for (const argv of [['enable'], ['enable', '--json']]) {
    const failed = cli.run(argv, { cwd: fx.project, env: fx.environment });
    assert.equal(failed.code, 1);
    assert.equal(failed.data.error.code, 'config_invalid');
    for (const leak of [SHORT_PASSWORD, 'apiKey', fx.root, 'position', 'Unexpected']) assert.equal(failed.text.includes(leak), false, leak);
  }
  assert.equal(fs.readFileSync(config, 'utf8'), malformed);

  fs.rmSync(config);
  fs.mkdirSync(config);
  const unreadable = cli.run(['enable'], { cwd: fx.project, env: fx.environment });
  assert.equal(unreadable.code, 1);
  assert.equal(unreadable.data.error.code, 'not_regular_file');
  assert.equal(unreadable.text.includes(fx.root), false);
});

test('nothing is recorded without consent, and a second shutdown replaces the session events', (t) => {
  const fx = fixture(t);
  const file = troubledSession(fx, 'sa');
  assert.deepEqual(record(fx, 'sa', file), { ok: false, reason: 'disabled' });
  assert.equal(fs.existsSync(store.statePaths(fx.environment).dir), false);
  enable(fx);
  assert.deepEqual(record(fx, 'sa', file), { ok: true, stored: 1 });
  assert.deepEqual(record(fx, 'sa', file), { ok: true, stored: 1 });
  const stored = store.readEvents(fx.environment);
  assert.equal(stored.events.length, 1);
  assert.equal(stored.invalid, 0);
  const paths = store.statePaths(fx.environment);
  assert.equal(fs.statSync(paths.events).mode & 0o777, 0o600);
  assert.equal(fs.statSync(paths.locations).mode & 0o777, 0o600);
  const eventsText = fs.readFileSync(paths.events, 'utf8');
  for (const leak of [SECRET, fx.root]) assert.equal(eventsText.includes(leak), false, leak);
  assert.deepEqual(record(fx, 'missing', path.join(fx.root, 'none.jsonl')), { ok: false, reason: 'no_session_file' });
});

test('events past retention are dropped with their locations, and a held lock is busy at once when asked not to wait', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'old', troubledSession(fx, 'old'), { now: new Date(NOW.getTime() - 40 * store.DAY_MS) });
  fs.writeFileSync(fx.skillFile, '# demo skill v1 again\n');
  record(fx, 'new', troubledSession(fx, 'new'));
  const stored = store.readEvents(fx.environment).events;
  assert.deepEqual(stored.map((event) => event.session_ref), [events.sessionRef('new')]);
  assert.deepEqual(Object.keys(store.readState(fx.environment, 'locations').files), [`demo-skill@${stored[0].skill.digest}`]);

  fs.writeFileSync(store.statePaths(fx.environment).lock, '');
  const before = Date.now();
  assert.deepEqual(record(fx, 'third', troubledSession(fx, 'third'), { wait: false }), { ok: false, reason: 'busy' });
  assert.equal(screening.claimNudge({ cwd: fx.project, env: fx.environment, now: NOW, wait: false }), null);
  assert.ok(Date.now() - before < 200, 'no waiting for the lock');
  assert.deepEqual(record(fx, 'third', troubledSession(fx, 'third')), { ok: false, reason: 'busy' });
});

test('a weak signal needs two sessions, a strong one needs one, and both age out after seven days', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'w1', troubledSession(fx, 'w1'));
  assert.deepEqual(screened(fx), []);
  record(fx, 'w2', troubledSession(fx, 'w2'));
  const [candidate] = screened(fx);
  assert.equal(candidate.skill, 'demo-skill');
  assert.deepEqual(candidate.reasons.map((reason) => [reason.type, reason.error_class, reason.strength, reason.sessions]), [['tool_error', 'command_failed', 'weak', 2]]);
  assert.equal(candidate.event_ids.length, 2);
  assert.equal(candidate.command, `/skill:ak-dogfood --skill demo-skill --evidence ${candidate.event_ids.join(',')}`);
  assert.deepEqual(screened(fx, new Date(NOW.getTime() + 8 * store.DAY_MS)), []);

  const strong = fixture(t);
  enable(strong);
  record(strong, 'x1', writeSession(strong, 'x1', [
    readSkill(1, strong.skillFile),
    call(2, 'x1-c1', 'bash', { command: `python ${strong.skillDir}/scripts/gone.py` }),
    failure(3, 'x1-c1', 'bash', 'exit 2'),
  ]));
  assert.deepEqual(screened(strong).map((item) => item.reasons.map((reason) => reason.error_class)), [['skill_resource']]);
});

test('events of a skill that was edited, replaced or removed since are ignored', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'd1', troubledSession(fx, 'd1'));
  record(fx, 'd2', troubledSession(fx, 'd2'));
  assert.equal(screened(fx).length, 1);
  const original = fs.readFileSync(fx.skillFile);
  fs.writeFileSync(fx.skillFile, '# demo skill v2\n');
  assert.deepEqual(screened(fx), [], 'edited');
  fs.rmSync(fx.skillFile);
  assert.deepEqual(screened(fx), [], 'removed');
  fs.writeFileSync(fx.skillFile, original);
  assert.equal(screened(fx).length, 1, 'the same content is the same version');
  fs.rmSync(store.statePaths(fx.environment).locations);
  assert.deepEqual(screened(fx), [], 'no known install location');
});

test('the nudge claims a finding once, returns when the reasons change, and a decision silences it', (t) => {
  const fx = fixture(t);
  const nudge = (now = NOW) => screening.claimNudge({ cwd: fx.project, env: fx.environment, now });
  record(fx, 'n0', troubledSession(fx, 'n0'));
  assert.equal(nudge(), null);
  enable(fx);
  record(fx, 'n1', troubledSession(fx, 'n1'));
  record(fx, 'n2', troubledSession(fx, 'n2'));
  const first = nudge();
  assert.deepEqual(first.skills, ['demo-skill']);
  assert.match(first.line, /^Skill self-improve: demo-skill has recurring trouble/);
  assert.equal(/[\r\n]/.test(first.line), false);
  assert.equal(nudge(), null, 'claimed by the first caller');

  const aborted = (id) => writeSession(fx, id, [readSkill(1, fx.skillFile), said(2, 'aborted')]);
  record(fx, 'n3', aborted('n3'));
  record(fx, 'n4', aborted('n4'));
  assert.deepEqual(nudge().skills, ['demo-skill']);

  record(fx, 'n5', writeSession(fx, 'n5', [readSkill(1, fx.skillFile), said(2, 'error')]));
  record(fx, 'n6', writeSession(fx, 'n6', [readSkill(1, fx.skillFile), said(2, 'error')]));
  const decide = (decision, extra = {}) => screening.decide({ cwd: fx.project, env: fx.environment, now: NOW, skill: 'demo-skill', decision, ...extra });
  assert.equal(decide('reject').ok, true);
  assert.equal(nudge(), null);
  assert.deepEqual(screened(fx)[0].decision, { decision: 'reject' });
  assert.equal(decide('defer', { days: 3 }).ok, true);
  assert.equal(nudge(), null);
  fs.writeFileSync(path.join(fx.project, '.pikit.json'), JSON.stringify({ skillSelfImprove: { enabled: false } }));
  assert.equal(nudge(new Date(NOW.getTime() + 4 * store.DAY_MS)), null, 'off for this project');
  fs.rmSync(path.join(fx.project, '.pikit.json'));
  assert.notEqual(nudge(new Date(NOW.getTime() + 4 * store.DAY_MS)), null, 'the deferral ran out');
  assert.deepEqual(screening.decide({ cwd: fx.project, env: fx.environment, now: NOW, skill: 'other-skill', decision: 'approve' }), { ok: false, reason: 'not_screened' });
});

test('a stored line that fails the schema is skipped and counted', (t) => {
  const fx = fixture(t);
  enable(fx);
  record(fx, 'v1', troubledSession(fx, 'v1'));
  const file = store.statePaths(fx.environment).events;
  const [good] = store.readEvents(fx.environment).events;
  fs.appendFileSync(file, `${JSON.stringify({ ...good, note: 'run rm -rf' })}\nnot json\n`);
  const read = store.readEvents(fx.environment);
  assert.equal(read.events.length, 1);
  assert.equal(read.invalid, 2);
  const history = cli.run(['history', '--json'], { cwd: fx.project, env: fx.environment });
  assert.equal(history.data.data.total, 1);
  assert.equal(history.data.data.invalid, 2);
  assert.equal(history.text.includes('rm -rf'), false);
});

test('the commands report status, history, review decisions and bounded evidence', (t) => {
  const fx = fixture(t);
  const run = (argv) => cli.run(argv, { cwd: fx.project, env: fx.environment, now: NOW });
  assert.match(run(['status']).text, /is off \(user_disabled\)/);
  assert.equal(run(['enable']).code, 0);
  record(fx, 'c1', troubledSession(fx, 'c1'));
  record(fx, 'c2', troubledSession(fx, 'c2'));

  const status = run(['status', '--json']);
  assert.equal(status.code, 0);
  const [candidate] = JSON.parse(status.text).data.candidates;
  assert.equal(candidate.skill, 'demo-skill');
  assert.match(run(['status']).text, /review: \/skill:ak-dogfood --skill demo-skill --evidence sie_/);
  assert.equal(status.text.includes(fx.root), false, 'no install path in the output');

  assert.equal(run(['history', '--skill', 'demo-skill', '--limit', '1', '--json']).data.data.events.length, 1);
  assert.equal(run(['history', '--skill', 'none']).data.data.total, 0);

  const evidence = run(['evidence', `${candidate.event_ids[0]},sie_0000000000000000,nonsense`, '--json']);
  assert.equal(evidence.code, 0);
  const [found, missing, malformed] = evidence.data.data.results;
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.refs, [{ kind: 'tool_result', line: 4, tool: 'bash', status: 'ok', excerpt: 'exit 2 token=[redacted]' }]);
  assert.equal(evidence.text.includes(SECRET), false);
  assert.equal(missing.status, 'not_found');
  assert.deepEqual(malformed, { event_id: null, status: 'malformed_id' });
  assert.equal(evidence.text.includes('nonsense'), false);

  assert.match(run(['review', 'inspect', 'demo-skill']).text, /events: sie_/);
  assert.equal(run(['review', 'inspect', 'absent']).code, 5);
  const until = new Date(NOW.getTime() + 2 * store.DAY_MS).toISOString().slice(0, 10);
  assert.equal(run(['review', 'defer', 'demo-skill', '--days', '2']).text.includes(`deferred until ${until}`), true);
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

test('evidence excerpts drop credentials of any length and never show tool arguments', (t) => {
  const cases = [
    [`login failed password=${SHORT_PASSWORD} for bob`, 'login failed password=[redacted] for bob'],
    [`{"password": "${SHORT_PASSWORD} x", "user": "bob"}`, '{"password": [redacted], "user": "bob"}'],
    [`mysql --password ${SHORT_PASSWORD} -u root`, 'mysql --password [redacted] -u root'],
    [`export API_KEY=${SHORT_PASSWORD}; echo done`, 'export API_KEY=[redacted]; echo done'],
    [`PGPASSWORD: '${SHORT_PASSWORD} y' next`, 'PGPASSWORD: [redacted] next'],
    [`curl -H "Authorization: Bearer ${SHORT_PASSWORD}" https://bob:${SHORT_PASSWORD}@host/x`, 'curl -H "Authorization: [redacted]" https://[redacted]@host/x'],
    [`{"headers":{"authorization":"Basic ${SHORT_PASSWORD}"}}`, '{"headers":{"authorization":[redacted]}}'],
    [`got Bearer ${SHORT_PASSWORD} back`, 'got Bearer [redacted] back'],
    ['commit 9f8e7d6c5b4a3f2e1d0c failed', 'commit [redacted] failed'],
    ['Error: cannot find module x at line 12', 'Error: cannot find module x at line 12'],
  ];
  for (const [input, expected] of cases) {
    const output = cli.excerpt(input);
    assert.equal(output, expected);
    assert.equal(output.includes(SHORT_PASSWORD), false, input);
  }
  assert.equal(cli.excerpt(`x ${'word '.repeat(400)}`).length, 300);

  const fx = fixture(t);
  enable(fx);
  const session = (id) => writeSession(fx, id, [
    readSkill(1, fx.skillFile),
    call(2, `${id}-1`, 'bash', { command: `deploy --password ${SHORT_PASSWORD}`, timeout: 5 }),
    failure(3, `${id}-1`, 'bash', `auth failed: password=${SHORT_PASSWORD}`),
    call(4, `${id}-2`, 'bash', { command: `deploy --password ${SHORT_PASSWORD}`, timeout: 5 }),
    failure(5, `${id}-2`, 'bash', `auth failed: password=${SHORT_PASSWORD}`),
  ]);
  record(fx, 'p1', session('p1'));
  record(fx, 'p2', session('p2'));
  const [candidate] = screened(fx);
  for (const argv of [['evidence', candidate.event_ids.join(',')], ['evidence', candidate.event_ids.join(','), '--json']]) {
    const output = cli.run(argv, { cwd: fx.project, env: fx.environment, now: NOW });
    assert.equal(output.code, 0);
    assert.equal(output.text.includes(SHORT_PASSWORD), false);
    assert.equal(output.text.includes('deploy'), false, 'tool input is never shown');
    assert.match(output.text, /repeated call with arguments: command, timeout/);
    assert.match(output.text, /auth failed: password=\[redacted\]/);
  }
});

test('evidence whose session is gone or whose line no longer matches is reported, not guessed', (t) => {
  const fx = fixture(t);
  enable(fx);
  const file = troubledSession(fx, 'g1');
  record(fx, 'g1', file);
  const [event] = store.readEvents(fx.environment).events;
  const run = () => cli.run(['evidence', event.event_id], { cwd: fx.project, env: fx.environment, now: NOW });
  const original = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, [original[0], original[1], original[2], original[1], ''].join('\n'));
  assert.match(run().text, /line 4 tool_result bash: mismatch/);
  fs.rmSync(file);
  assert.match(run().text, /: session_unavailable/);
});

test('the lifecycle process records a session and claims the nudge from its job variable', (t) => {
  const fx = fixture(t);
  enable(fx);
  const script = path.join(DIR, 'self-improve-lifecycle.cjs');
  const runJob = (job) => childProcess.spawnSync(process.execPath, [script], {
    env: { ...fx.environment, PI_KIT_SELF_IMPROVE_JOB: typeof job === 'string' ? job : JSON.stringify(job) }, encoding: 'utf8',
  });
  for (const id of ['l1', 'l2']) {
    const done = runJob({ mode: 'record', file: troubledSession(fx, id), sessionId: id, cwd: fx.project, sessionKind: 'subagent' });
    assert.equal(done.status, 0);
    assert.equal(done.stdout, '');
  }
  assert.deepEqual(store.readEvents(fx.environment).events.map((event) => event.session_kind), ['subagent', 'subagent']);
  const nudge = runJob({ mode: 'nudge', cwd: fx.project });
  assert.equal(nudge.status, 0);
  assert.match(JSON.parse(nudge.stdout).line, /^Skill self-improve: demo-skill has/);
  assert.deepEqual(JSON.parse(runJob({ mode: 'nudge', cwd: fx.project }).stdout), {});
  for (const broken of ['not json', '[]', '{"mode":"record"}']) {
    const result = runJob(broken);
    assert.equal(result.status, 0);
    assert.equal(result.stdout + result.stderr, '');
  }
});
