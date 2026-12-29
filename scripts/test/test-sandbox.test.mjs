import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SCRIPT = fileURLToPath(new URL('../test-sandbox.sh', import.meta.url));
const run = (command, options = {}) => spawnSync(SCRIPT, ['sh', '-c', command], { encoding: 'utf8', ...options });
const skip = process.env.TEST_SANDBOX ? 'already in the sandbox' : spawnSync('bwrap', ['--version']).status !== 0 ? 'needs bwrap' : false;

test('nothing outside can be changed or deleted, and a new empty home takes the real one\'s place', { skip }, (t) => {
  // From the system, not from HOME: the real home folder, whatever a test run sets. Only a file of its own is at risk.
  const folder = mkdtempSync(join(userInfo().homedir, '.test-sandbox-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'kept');
  writeFileSync(file, 'kept');

  assert.notEqual(run(`rm '${file}'`).status, 0);
  assert.notEqual(run(`echo changed > '${file}'`).status, 0);
  assert.notEqual(run(`touch '${folder}/new'`).status, 0);
  assert.equal(existsSync(file), true);
  assert.equal(run('echo "$HOME"; ls -A "$HOME"').stdout, '/tmp/home\n');
  assert.equal(run('touch "$HOME/mine" && ls "$HOME"').stdout, 'mine\n');
});

test('it passes the result on, has no network and leaves no process', { skip }, () => {
  assert.equal(run('exit 7').status, 7);
  assert.equal(run('ls /sys/class/net >/dev/null; cat /proc/net/route | wc -l').stdout.trim(), '1');
  const marker = `sleep 98${process.pid}`;
  assert.equal(run(`${marker} & exit 0`).status, 0);
  assert.notEqual(spawnSync('pgrep', ['-f', marker]).status, 0);
});

test('without bwrap nothing runs', { skip }, () => {
  const { status, stdout, stderr } = spawnSync('/bin/sh', [SCRIPT, 'echo', 'ran'], { encoding: 'utf8', env: { PATH: '/nowhere' } });
  assert.equal(status, 127);
  assert.equal(stdout, '');
  assert.match(stderr, /nothing was run/);
});
