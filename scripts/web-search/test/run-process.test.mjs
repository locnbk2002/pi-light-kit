// Ending a program together with everything it started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../run-process.mjs';

const isRunning = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(condition, message) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

// A parent that starts one child, waits until that is ready, and then does `after`. On SIGTERM the parent ends at
// once; `child` says what the child does.
function family(t, { child, after, detached = false }) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plk-run-process-')));
  const file = (name) => path.join(folder, name);
  fs.writeFileSync(file('child.mjs'), `import fs from 'node:fs';
const folder = ${JSON.stringify(folder)};
fs.writeFileSync(folder + '/pid', String(process.pid));
setInterval(() => {}, 1000);
${child}
process.send('ready');
process.disconnect();
`);
  fs.writeFileSync(file('parent.mjs'), `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, [${JSON.stringify(file('child.mjs'))}], { detached: ${detached}, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
await new Promise((resolve) => child.once('message', resolve));
child.unref();
console.log('started');
${after}
`);
  const pid = () => Number(fs.readFileSync(file('pid'), 'utf8'));
  t.after(() => {
    try { process.kill(pid(), 'SIGKILL'); } catch { /* gone, as it should be */ }
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return { file, pid, command: [process.execPath, file('parent.mjs')], cwd: folder };
}

const LIMITS = { timeoutMs: 10000, maxOutputBytes: 1024 * 1024 };
const HANG = 'setInterval(() => {}, 1000);';
const TIDY_UP = `process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync(folder + '/tidied', ''); process.exit(); }, 400));`;

test('a child gets its time to tidy up although its parent ends at once', async (t) => {
  const { command, cwd, file, pid } = family(t, { child: TIDY_UP, after: HANG });
  const result = await runProcess(command, { ...LIMITS, cwd, env: {}, onLine: () => 'enough' });
  assert.equal(result.stopped, 'enough');
  assert.ok(fs.existsSync(file('tidied')), 'the child was killed before it could tidy up');
  assert.equal(isRunning(pid()), false);
});

test('a child that ignores the request to stop is gone when the call returns, also from its own group', async (t) => {
  for (const detached of [false, true]) {
    const { command, cwd, pid } = family(t, { child: `process.on('SIGTERM', () => {});`, after: HANG, detached });
    const started = Date.now();
    await runProcess(command, { ...LIMITS, cwd, env: {}, onLine: () => 'enough' });
    assert.ok(Date.now() - started < 6000);
    await until(() => !isRunning(pid()), 'the child is still running');
  }
});

test('what a program leaves in its group after a normal end may tidy up and is then ended', async (t) => {
  const { command, cwd, file, pid } = family(t, { child: TIDY_UP, after: 'process.exit(0);' });
  const result = await runProcess(command, { ...LIMITS, cwd, env: {} });
  assert.deepEqual({ status: result.status, stopped: result.stopped, stdout: result.stdout }, { status: 0, stopped: null, stdout: 'started\n' });
  assert.ok(fs.existsSync(file('tidied')), 'the child was killed before it could tidy up');
  assert.equal(isRunning(pid()), false);
});

test('a signal that is already aborted starts nothing', async () => {
  // Trying to start this program would give a spawn error.
  const result = await runProcess(['/does/not/exist'], { ...LIMITS, env: {}, signal: AbortSignal.abort() });
  assert.equal(result.stopped, 'cancelled');
  assert.equal(result.spawnError, undefined);
});

test('a last line without its end is reported, not passed on', async (t) => {
  const { cwd } = family(t, { child: '', after: '' });
  const lines = [];
  const onLine = (line) => { lines.push(line); };
  const cut = await runProcess([process.execPath, '-e', 'process.stdout.write("one\\ntw")'], { ...LIMITS, cwd, env: {}, onLine });
  assert.deepEqual(lines, ['one']);
  assert.equal(cut.unfinishedLine, 'tw');
  const whole = await runProcess([process.execPath, '-e', 'console.log("one")'], { ...LIMITS, cwd, env: {}, onLine });
  assert.equal(whole.unfinishedLine, '');
});

test('output that arrives after the program has ended still counts', async (t) => {
  // The child, not the parent, writes the telling line, after the parent is gone.
  const { command, cwd } = family(t, { child: `process.on('SIGTERM', () => { console.log('bad'); process.exit(); });`, after: 'process.exit(0);' });
  const result = await runProcess(command, { ...LIMITS, cwd, env: {}, onLine: (line) => (line === 'bad' ? 'forbidden' : null) });
  assert.equal(result.stopped, 'forbidden');
});

test('without time left nothing starts', async () => {
  for (const timeoutMs of [0, -5]) {
    // Trying to start this program would give a spawn error.
    const result = await runProcess(['/does/not/exist'], { ...LIMITS, env: {}, timeoutMs });
    assert.equal(result.stopped, 'timeout');
    assert.equal(result.spawnError, undefined);
  }
});

test('a changed clock does not make the grace period longer', async (t) => {
  const { command, cwd, pid } = family(t, { child: `process.on('SIGTERM', () => {});`, after: HANG });
  const { now } = Date;
  Date.now = () => 0;
  t.after(() => { Date.now = now; });
  const late = new Promise((resolve) => setTimeout(resolve, 5000, 'late').unref());
  assert.notEqual(await Promise.race([runProcess(command, { ...LIMITS, cwd, env: {}, onLine: () => 'enough' }), late]), 'late');
  await until(() => !isRunning(pid()), 'the child is still running');
});
