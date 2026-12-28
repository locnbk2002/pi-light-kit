const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const script = join(__dirname, '..', 'commit-staged.sh');

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ak-commit-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd();
  git('init', '-q');
  git('config', 'user.name', 'Scope Test');
  git('config', 'user.email', 'scope@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(cwd, '.git', 'test-hooks'));
  return {
    git, cwd,
    write: (path, content) => writeFileSync(join(cwd, path), content),
    commit: (...paths) => spawnSync('sh', [script, 'selected change', ...paths], { cwd, encoding: 'utf8' }),
  };
}

test('commit exactly staged bytes and preserve other staged and unstaged work', t => {
  const { git, write, commit } = repository(t);
  write('partial file', 'old\n');
  write('unrelated', 'old\n');
  write('remove', 'old\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  write('partial file', 'selected\n');
  write('unrelated', 'already staged\n');
  write('-new[1]', 'new\n');
  git('add', '--', 'partial file', 'unrelated', ':(literal)-new[1]');
  git('rm', '-q', 'remove');
  write('partial file', 'unstaged later\n');
  write('unrelated', 'unrelated worktree\n');

  const result = commit('partial file', 'remove', '-new[1]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('show', 'HEAD:partial file'), 'selected');
  assert.equal(git('show', 'HEAD:-new[1]'), 'new');
  assert.equal(git('show', 'HEAD:unrelated'), 'old');
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated');
  assert.equal(git('show', ':unrelated'), 'already staged');
  assert.equal(git('diff', '--name-only'), 'partial file\nunrelated');
  assert.equal(git('ls-tree', '--name-only', 'HEAD', 'remove'), '');
});

test('an unborn branch can commit one staged file', t => {
  const { git, write, commit } = repository(t);
  write('selected', 'first\n');
  write('unrelated', 'later\n');
  git('add', '.');
  const result = commit('selected');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('ls-tree', '--name-only', 'HEAD'), 'selected');
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated');
});

test('missing selection leaves HEAD and the current staging area intact', t => {
  const { git, write, commit } = repository(t);
  write('only', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  write('only', 'staged\n');
  git('add', '.');
  const staged = git('write-tree');
  assert.notEqual(commit('missing').status, 0);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), staged);
});

test('a refusing commit hook preserves both the branch and the staging area', t => {
  const { git, write, cwd, commit } = repository(t);
  write('selected', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  write('selected', 'staged\n');
  write('other', 'pre-existing staging\n');
  git('add', '.');
  const staged = git('write-tree');
  const hooks = join(cwd, '.git', 'test-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.notEqual(commit('selected').status, 0);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), staged);
});

test('formatting hooks update the selected index entry and preserve other staging', t => {
  const { git, write, cwd, commit } = repository(t);
  write('selected', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  write('selected', 'format me\n');
  write('other', 'pre-existing staging\n');
  git('add', '.');
  const hooks = join(cwd, '.git', 'test-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nprintf "formatted\\n" > selected\ngit add -- selected\n', { mode: 0o755 });
  const result = commit('selected');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('show', 'HEAD:selected'), 'formatted');
  assert.equal(git('diff', '--cached', '--name-only'), 'other');
  assert.equal(git('diff', '--name-only'), '');
});

test('another writer retains its lock and staged work', t => {
  const { git, write, cwd, commit } = repository(t);
  write('selected', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  write('selected', 'staged\n');
  git('add', '.');
  const lock = join(cwd, '.git', 'index.lock');
  writeFileSync(lock, 'other owner');
  const result = commit('selected');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /index is busy/);
  assert.equal(readFileSync(lock, 'utf8'), 'other owner');
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('files a hook adds to the commit reach the real index, except over a different staged version', t => {
  const { git, write, cwd, commit } = repository(t);
  for (const path of ['selected', 'generated', 'kept', 'dropped', '-new[1]']) write(path, 'old\n');
  git('add', '--', '.');
  git('commit', '-qm', 'base');
  write('selected', 'changed\n');
  write('kept', 'my staged version\n');
  git('add', '--', 'selected', 'kept');
  const hooks = join(cwd, '.git', 'test-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nfor f in generated kept added "-new[1]"; do echo hook > "./$f"; done\ngit add -- generated kept added ":(literal)-new[1]"\ngit rm -q dropped\n', { mode: 0o755 });

  const result = commit('selected');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /kept; your staged version is still staged/);
  assert.equal(git('show', 'HEAD:generated'), 'hook');
  assert.equal(git('show', ':kept'), 'my staged version');
  assert.equal(git('diff', '--cached', '--name-only'), 'kept');
});

test('a hook swapping a file and a directory never drops an unselected staged entry', t => {
  const { git, write, cwd, commit } = repository(t);
  write('selected', 'base\n');
  write('tracked', 'base\n');
  mkdirSync(join(cwd, 'folder'));
  write('folder/keep', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  write('selected', 'changed\n');
  write('added', 'my new file\n');
  write('tracked', 'my change\n');
  write('folder/keep', 'my folder change\n');
  git('add', '.');
  const hooks = join(cwd, '.git', 'test-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\ngit rm -rqf --cached tracked folder >/dev/null 2>&1\nrm -rf added tracked folder\nfor d in added tracked; do mkdir $d; echo hook > $d/y; git add $d/y; done\necho hook > folder; git add folder\n', { mode: 0o755 });

  const result = commit('selected');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('show', ':added'), 'my new file');
  assert.equal(git('show', ':tracked'), 'my change');
  assert.equal(git('show', ':folder/keep'), 'my folder change');
  assert.match(result.stderr, /conflicts with a path you staged/);
});

test('a hook change to a hidden submodule link still reaches the real index', t => {
  const { git, write, cwd, commit } = repository(t);
  write('selected', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  const older = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'second', '--allow-empty');
  const newer = git('rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', `160000,${older},sub`);
  git('commit', '-qm', 'link');
  git('config', 'diff.ignoreSubmodules', 'all');
  write('selected', 'changed\n');
  git('add', 'selected');
  const hooks = join(cwd, '.git', 'test-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\ngit update-index --cacheinfo 160000,${newer},sub\n`, { mode: 0o755 });

  const result = commit('selected');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git('ls-files', '-s', 'sub').split(' ')[1], newer);
});
