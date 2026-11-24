// Regression tests for scripts/sync-agentkit.sh and sync-agentkit-apply.mjs.
// Each test builds a throwaway kit repo holding copies of the sync scripts, and
// a stub `ak` on PATH that serves fake upstream Pi builds from a fixture dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = ['sync-agentkit.sh', 'sync-agentkit-apply.mjs', 'rewrite-nonshipped-refs.mjs', 'agentkit-name-map.json'];
const GIT_ENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
};

const STUB_AK = `#!/usr/bin/env bash
case "$1 $2" in
  "changelog --kit") printf '{"data":{"releases":[{"version":"%s","components":[{"target":"kit-engineer"}]}]}}' "$STUB_LATEST" ;;
  "whoami "*) exit 0 ;;
  "self-update "*) exit 0 ;;
  "kit init")
    while [ $# -gt 0 ]; do
      case "$1" in --version) v="$2"; shift 2 ;; --out) out="$2"; shift 2 ;; *) shift ;; esac
    done
    mkdir -p "$out/engineer" && cp -R "$STUB_BUILDS/$v" "$out/engineer/.pi" ;;
  *) echo "stub ak: unexpected $*" >&2; exit 9 ;;
esac
`;

const TEMP_DIRS = [];
test.after(() => { for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true }); });

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// kitFiles: path -> content in the kit repo; builds: version -> { path -> content } (Pi build layout).
function fixture({ kitFiles = {}, builds = {}, baseline = '1.0.0' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plk-sync-test-'));
  TEMP_DIRS.push(dir);
  const repo = path.join(dir, 'kit');
  for (const name of SCRIPTS) write(path.join(repo, 'scripts', name), fs.readFileSync(path.join(KIT, 'scripts', name)));
  fs.chmodSync(path.join(repo, 'scripts', 'sync-agentkit.sh'), 0o755);
  write(path.join(repo, '.agentkit-upstream'), `${baseline}\n`);
  write(path.join(repo, '.gitignore'), 'sync-report.md\n');
  write(path.join(repo, 'skills', 'ak-demo', 'SKILL.md'), 'demo\n');
  for (const [file, content] of Object.entries(kitFiles)) write(path.join(repo, file), content);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  for (const [version, files] of Object.entries(builds)) {
    for (const [file, content] of Object.entries(files)) write(path.join(dir, 'builds', version, file), content);
    fs.mkdirSync(path.join(dir, 'builds', version), { recursive: true });
  }
  write(path.join(dir, 'bin', 'ak'), STUB_AK);
  fs.chmodSync(path.join(dir, 'bin', 'ak'), 0o755);
  return { dir, repo };
}

function sync(fx, args, latest = '2.0.0') {
  return spawnSync(path.join(fx.repo, 'scripts', 'sync-agentkit.sh'), ['--no-self-update', ...args], {
    cwd: fx.repo,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, PATH: `${path.join(fx.dir, 'bin')}:${process.env.PATH}`, STUB_LATEST: latest, STUB_BUILDS: path.join(fx.dir, 'builds') },
  });
}

const report = (fx) => fs.readFileSync(path.join(fx.repo, 'sync-report.md'), 'utf8');

test('a clean sync merges upstream edits and exits 0', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/guide.md': 'one\ntwo\nthree\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'one\ntwo\nthree\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'one\ntwo\nthree\nfour\n' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/ak-demo/guide.md'), 'utf8'), 'one\ntwo\nthree\nfour\n');
  assert.equal(fs.readFileSync(path.join(fx.repo, '.agentkit-upstream'), 'utf8'), '2.0.0\n');
});

test('an upstream add colliding with a kit file is a conflict: exit 2, listed in the report', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/new.md': 'kit version\n' },
    builds: { '1.0.0': {}, '2.0.0': { 'skills/ak-demo/new.md': 'upstream version\n' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(report(fx), /Conflicts to resolve \(1\)[\s\S]*skills\/ak-demo\/new\.md \(added upstream but already exists in kit/);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/ak-demo/new.md'), 'utf8'), 'kit version\n');
});

test('a binary file edited on both sides is a conflict, never text-merged', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/logo.bin': 'kit\0edit' },
    builds: { '1.0.0': { 'skills/ak-demo/logo.bin': 'base\0x' }, '2.0.0': { 'skills/ak-demo/logo.bin': 'new\0y' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(report(fx), /logo\.bin \(binary file edited in kit and upstream/);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/ak-demo/logo.bin'), 'utf8'), 'kit\0edit');
});

test('an unedited binary file is replaced by the upstream copy', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/logo.bin': 'base\0x' },
    builds: { '1.0.0': { 'skills/ak-demo/logo.bin': 'base\0x' }, '2.0.0': { 'skills/ak-demo/logo.bin': 'new\0y' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/ak-demo/logo.bin'), 'utf8'), 'new\0y');
});

test('a merge that fails outright stops the sync with exit 1 instead of reporting a conflict count', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/guide.md/keep': 'a directory where upstream has a file\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'a\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'b\n' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /not a regular file[\s\S]*applying 1\.0\.0 -> 2\.0\.0 failed/);
});

test('an existing sync branch stops the run without touching the tree', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/guide.md': 'one\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'one\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'two\n' } },
  });
  git(fx.repo, 'branch', 'sync/agentkit-2.0.0');
  const result = sync(fx, []);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /sync\/agentkit-2\.0\.0 already exists/);
  assert.equal(git(fx.repo, 'branch', '--show-current'), 'main');
  assert.equal(fs.readFileSync(path.join(fx.repo, '.agentkit-upstream'), 'utf8'), '1.0.0\n');
});

test('branch mode reads the baseline from the current branch and cuts a fresh sync branch', () => {
  const fx = fixture({
    kitFiles: { 'skills/ak-demo/guide.md': 'one\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'one\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'two\n' } },
  });
  const result = sync(fx, ['--to', '2.0.0']);
  // Branch mode runs the real checks; this fixture has no package.json, so they fail: exit 2.
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(git(fx.repo, 'branch', '--show-current'), 'sync/agentkit-2.0.0');
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/ak-demo/guide.md'), 'utf8'), 'two\n');
});

test('--from and --skip-checks are refused in branch mode', () => {
  const fx = fixture({ builds: { '1.0.0': {}, '2.0.0': {} } });
  for (const args of [['--from', '0.9.0'], ['--skip-checks']]) {
    const result = sync(fx, args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /need --no-branch/);
  }
});

test('the run is a no-op when the baseline is already the latest release', () => {
  const fx = fixture({ builds: {} });
  const result = sync(fx, [], '1.0.0');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /already at AgentKit engineer 1\.0\.0/);
});
