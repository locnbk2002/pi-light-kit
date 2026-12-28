'use strict';
// The destructive-command guard reads commands as shell words: it blocks
// deletions of protected paths, isolates child-shell state from the caller,
// and treats quoted option words as options.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { checkDestructiveCommand } = require('../hooks/lib/destructive-command-checker.cjs');

const HOME = '/home/alice';
const PROJECT = '/home/alice/code/app';
const HOOK = path.join(__dirname, '..', 'hooks', 'destructive-command-guard.cjs');

function check(command, cwd = PROJECT) {
  return checkDestructiveCommand({ toolName: 'Bash', command, cwd, homes: [HOME], env: { HOME } });
}

test('blocks recursive deletion of home and root, allows project paths', () => {
  assert.equal(check('rm -rf ~').blocked, true);
  assert.equal(check('rm -rf /').blocked, true);
  assert.equal(check('rm -rf "$HOME"').blocked, true);
  assert.equal(check('rm -rf ./build').blocked, false);
  assert.equal(check('echo "rm -rf ~"').blocked, false);
  assert.equal(check('rm ~/notes.txt').blocked, false);
});

test('quoted option words are still options', () => {
  assert.equal(check(`rm '-rf' "$HOME"`).blocked, true);
  assert.equal(check(`rm "-r" -f ~`).blocked, true);
  assert.equal(check(`rm '--recursive' -f /`).blocked, true);
  assert.equal(check(`chmod '-R' 777 /etc`).blocked, true);
  // `--` still ends option parsing.
  assert.equal(check(`rm -- '-rf' ~`).blocked, false);
});

test('a child shell cd does not move the caller', () => {
  // Starting in home, the deletion after the child shell targets home.
  assert.equal(check(`bash -c 'cd /tmp'; rm -rf ./*`, HOME).blocked, true);
  // Starting in the project, a child shell cd to / leaves project cleanup alone.
  assert.equal(check(`bash -c 'cd /'; rm -rf ./*`).blocked, false);
  assert.equal(check(`sh -c 'cd /' && rm -rf ./build`).blocked, false);
  assert.equal(check(`pwsh -Command 'cd /'; rm -rf ./*`).blocked, false);
  // Inside the child shell its own cd still counts.
  assert.equal(check(`bash -c 'cd / && rm -rf ./*'`).blocked, true);
});

test('a child shell assignment does not reach the caller', () => {
  // T stays unset in the caller, and `rm -rf ""` deletes nothing.
  assert.equal(check(`bash -c 'T=/'; rm -rf "$T"`).blocked, false);
  assert.equal(check(`bash -c 'T=/'; rm -rf "$T"/*`, HOME).blocked, true, 'unset T makes this /*');
  assert.equal(check(`T=./build; bash -c 'T=/'; rm -rf "$T"`).blocked, false);
  assert.equal(check(`T=./build; echo $(T=/); rm -rf "$T"`).blocked, false);
});

test('a PowerShell subexpression runs in the current scope', () => {
  assert.equal(check(`pwsh -Command 'Write-Output $($target = "/"); Remove-Item -Recurse $target'`).blocked, true);
  const ps = (command) => checkDestructiveCommand({ toolName: 'PowerShell', command, cwd: PROJECT, homes: [HOME], env: { HOME } });
  assert.equal(ps('Write-Output $($t = "/"); Remove-Item -Recurse $t').blocked, true);
  assert.equal(ps('$t = "./build"; Remove-Item -Recurse $t').blocked, false);
});

test('a later PowerShell subexpression does not hide an earlier deletion', () => {
  const ps = (command, cwd = HOME) => checkDestructiveCommand({ toolName: 'PowerShell', command, cwd, homes: [HOME], env: { HOME } });
  // The deletion runs in home before the subexpression changes location.
  assert.equal(ps('Remove-Item -Recurse ./*; Write-Output $(cd /tmp)').blocked, true);
  assert.equal(check(`pwsh -Command 'Remove-Item -Recurse ./*; Write-Output $(cd /tmp)'`, HOME).blocked, true);
  // An earlier assignment is not undone by a later subexpression.
  assert.equal(ps('$t = "/"; Remove-Item -Recurse $t; Write-Output $($t = "./build")').blocked, true);
  // A subexpression between an assignment and the deletion changes the target.
  assert.equal(ps('$t = "./build"; Write-Output $($t = "/"); Remove-Item -Recurse $t', PROJECT).blocked, true);
  assert.equal(check(`pwsh -Command '$t = "./build"; Write-Output $($t = "/"); Remove-Item -Recurse $t'`).blocked, true);
  // A subexpression that changes location makes a relative target unknown.
  assert.equal(ps('cd ./src; Write-Output $(cd /); Remove-Item -Recurse ./build', PROJECT).blocked, true);
  // A subexpression that changes nothing the target depends on is fine.
  assert.equal(ps('$t = "./build"; Write-Output $($n = 1); Remove-Item -Recurse $t', PROJECT).blocked, false);
  // Plain project cleanup with a subexpression stays allowed.
  assert.equal(ps('Remove-Item -Recurse ./build; Write-Output $(Get-Date)', PROJECT).blocked, false);
});

test('eval runs in the current shell', () => {
  assert.equal(check(`eval 'cd /'; rm -rf ./*`).blocked, true);
  assert.equal(check(`eval 'T=/'; rm -rf "$T"`).blocked, true);
});

test('each part of a pipeline runs in its own subshell', () => {
  assert.equal(check(`cd / | true; rm -rf ./*`).blocked, false);
  assert.equal(check(`cd /tmp | true; rm -rf ./*`, HOME).blocked, true);
  assert.equal(check(`T=./build; T=/ | true; rm -rf "$T"`).blocked, false);
  assert.equal(check(`find / -delete | cat`).blocked, true);
});

test('hook blocks a protected deletion and allows a safe command', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  try {
    const run = (command) => spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home }),
      env: { PATH: process.env.PATH, HOME: home, PI_KIT_HOME: home },
      encoding: 'utf8',
    });
    const blocked = run(`rm '-rf' ~`);
    assert.notEqual(blocked.status, 0, 'blocked');
    assert.match(blocked.stdout + blocked.stderr, /destructive-command-guard\/rm-/);
    assert.equal(run('ls').status, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('signal 0 only checks that a process exists', () => {
  for (const command of [
    'pkill -0 -f .', 'pkill --signal 0 -f .', 'pkill --signal=0 .', 'killall -0 -r .', 'killall -s 0 -r .',
    'pgrep -f . | xargs kill -0', 'pgrep -f . | xargs kill -s 0', 'kill -0 -1',
  ]) assert.equal(check(command).blocked, false, command);
  for (const command of [
    'pkill -9 -f .', 'pkill --signal KILL -f .', 'pkill -9 --signal 0 .', 'killall -9 -r .', 'pkill -P 0',
    'pgrep -f . | xargs kill -9', 'pgrep -f . | xargs kill', 'pkill node -0',
  ]) assert.equal(check(command).blocked, true, command);
});

test('a broad pattern is allowed when a single match or one parent bounds it', () => {
  for (const command of ['pkill -n .', 'pkill -o -f .', 'pkill -P 12345 .', 'pkill -f -P $$ .', 'pgrep -n . | xargs kill']) {
    assert.equal(check(command).blocked, false, command);
  }
  for (const command of ['pkill .', 'pkill -P 1 .', 'pkill -P 0,12345 .', 'pkill -P +1 .', 'pkill --parent=+1 .', 'pkill -P 2,+1 .', 'pkill -P $X .', 'pkill -n -v .', "pkill -P '' .", 'pkill -u alice .']) {
    assert.equal(check(command).blocked, true, command);
  }
});
