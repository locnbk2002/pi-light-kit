const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const script = join(__dirname, '..', 'find-polluter.sh');
const skip = process.platform === 'win32' && 'bash script for macOS and Linux';

// A stand-in `npm` creates `polluted` when it is asked to run b.test.ts.
function project(t, npm = 'case "$2" in *b.test.ts) mkdir polluted ;; esac') {
  const cwd = mkdtempSync(join(tmpdir(), 'ak-find-polluter-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'bin'));
  mkdirSync(join(cwd, 'src', 'nested dir'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'a.test.ts'), '');
  writeFileSync(join(cwd, 'src', 'nested dir', 'b.test.ts'), '');
  writeFileSync(join(cwd, 'bin', 'npm'), `#!/bin/sh\n${npm}\n`, { mode: 0o755 });
  const launch = 'PATH="$PWD/bin:$PATH" exec bash "$0" "$@"';
  return { cwd, run: (...args) => spawnSync('bash', ['-c', launch, script, ...args], { cwd, encoding: 'utf8' }) };
}

test('names the polluting test in a nested folder whose name has a space', { skip }, t => {
  const result = project(t).run('polluted', './src/*.test.ts');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /FOUND POLLUTER!\n\s+Test: \.\/src\/nested dir\/b\.test\.ts/);
});

test('reports a clean run only after testing every match', { skip }, t => {
  const result = project(t).run('other', './src/*.test.ts');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[2\/2\] Testing:/);
  assert.match(result.stdout, /No polluter found/);
});

test('fails when npm test fails for every file', { skip }, t => {
  const result = project(t, 'exit 1').run('polluted', './src/*.test.ts');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /failed for every file/);
  assert.doesNotMatch(result.stdout, /No polluter found/);
});

test('warns when npm test fails for some files', { skip }, t => {
  const result = project(t, 'case "$2" in *b.test.ts) exit 1 ;; esac').run('polluted', './src/*.test.ts');
  assert.equal(result.status, 0);
  assert.match(result.stderr, /failed for 1 of 2 files/);
});

test('fails when no file matches the pattern', { skip }, t => {
  const result = project(t).run('polluted', 'src/**/*.test.ts');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no file matches/);
  assert.doesNotMatch(result.stdout, /No polluter found/);
});

test('fails when the unwanted path already exists', { skip }, t => {
  const { cwd, run } = project(t);
  mkdirSync(join(cwd, 'polluted'));
  const result = run('polluted', './src/*.test.ts');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /already exists/);
  assert.doesNotMatch(result.stdout, /No polluter found/);
});
