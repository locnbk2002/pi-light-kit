// Regression tests for review-checkout.sh: the review worktree is the exact PR
// head, unique per run, and cleanup never touches another run's worktree or
// discards uncommitted changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'review-checkout.sh');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

const TEMP_DIRS = [];
test.after(() => { for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true }); });

function run(cwd, cmd, args) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', env: ENV });
}
function git(cwd, ...args) {
  const result = run(cwd, 'git', args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// A bare origin with main plus refs/pull/7/head, and a clone without the PR branch.
function fixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plk-review-')));
  TEMP_DIRS.push(dir);
  git(dir, 'init', '-q', '--bare', 'origin.git');
  git(dir, 'clone', '-q', 'origin.git', 'repo');
  const repo = path.join(dir, 'repo');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'main\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  git(repo, 'switch', '-q', '-c', 'pr');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'pr\n');
  git(repo, 'commit', '-qam', 'pr change');
  const sha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  git(repo, 'switch', '-q', 'main');
  git(repo, 'branch', '-q', '-D', 'pr');
  return { repo, sha };
}

function create(repo, sha, spec = 'pull/7/head') {
  const result = run(repo, SCRIPT, ['create', 'pr-7', spec, sha]);
  const out = Object.fromEntries(result.stdout.trim().split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
  return { result, wt: out.worktree, ref: out.ref };
}

test('create checks out the exact PR head detached, and remove cleans up only that run', () => {
  const { repo, sha } = fixture();
  const first = create(repo, sha);
  assert.equal(first.result.status, 0, first.result.stderr);
  assert.equal(git(first.wt, 'rev-parse', 'HEAD'), sha);
  assert.equal(run(first.wt, 'git', ['symbolic-ref', '-q', 'HEAD']).status, 1, 'expected a detached HEAD');
  assert.equal(git(repo, 'branch', '--list', 'pr'), '', 'no branch is created');
  const removed = run(repo, SCRIPT, ['remove', first.wt, first.ref]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(first.wt), false);
  assert.equal(run(repo, 'git', ['show-ref', '--verify', '--quiet', first.ref]).status, 1);
});

test("a second review of the same PR never touches another run's dirty worktree", () => {
  const { repo, sha } = fixture();
  const other = create(repo, sha);
  fs.writeFileSync(path.join(other.wt, 'a.txt'), 'uncommitted work\n');
  const mine = create(repo, sha);
  assert.equal(mine.result.status, 0, mine.result.stderr);
  assert.notEqual(mine.wt, other.wt);
  assert.equal(run(repo, SCRIPT, ['remove', mine.wt, mine.ref]).status, 0);
  assert.equal(fs.readFileSync(path.join(other.wt, 'a.txt'), 'utf8'), 'uncommitted work\n');
});

test('remove keeps a worktree with uncommitted changes and reports it', () => {
  const { repo, sha } = fixture();
  const run1 = create(repo, sha);
  fs.writeFileSync(path.join(run1.wt, 'a.txt'), 'edited during review\n');
  const removed = run(repo, SCRIPT, ['remove', run1.wt, run1.ref]);
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /kept .* uncommitted changes/);
  assert.equal(fs.readFileSync(path.join(run1.wt, 'a.txt'), 'utf8'), 'edited during review\n');
});

test('a missing PR ref fails and leaves nothing behind', () => {
  const { repo, sha } = fixture();
  const missing = create(repo, sha, 'pull/99/head');
  assert.equal(missing.result.status, 1);
  assert.match(missing.result.stderr, /cannot fetch pull\/99\/head/);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(repo, 'for-each-ref', 'refs/review/'), '');
});

test('a head that differs from the platform SHA fails and removes its own checkout', () => {
  const { repo } = fixture();
  const wrong = create(repo, '0'.repeat(40));
  assert.equal(wrong.result.status, 1);
  assert.match(wrong.result.stderr, /is not the expected/);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(repo, 'for-each-ref', 'refs/review/'), '');
});

test('remove refuses paths that are not review checkouts', () => {
  const { repo } = fixture();
  const result = run(repo, SCRIPT, ['remove', repo, 'refs/heads/main']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a review checkout/);
});
