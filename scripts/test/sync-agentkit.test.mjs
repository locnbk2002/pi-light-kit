// Regression tests for scripts/sync-agentkit.sh and sync-agentkit-apply.mjs.
// Each test builds a throwaway kit repo holding copies of the sync scripts, and
// a stub `ak` on PATH that serves fake upstream Pi builds from a fixture dir.
// The fake upstream says `ak-demo`; the kit ships that skill as `demo`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = ['sync-agentkit.sh', 'sync-agentkit-apply.mjs', 'agentkit-conversion.mjs', 'convert-kit.mjs'];
const NAME_MAP = {
  skillNames: { 'ak-demo': 'demo', 'ak-other': 'other' },
  replace: { 'ak-absent': 'the plan files' },
  wording: [{ from: 'the ask_user tool', to: 'a question to the user', in: ['skills/'] }],
  droppedPaths: ['skills/demo/dropped.md'],
  kitOwnedPaths: ['skills/demo/owned.md'],
  pathMap: [['extensions/agentkit-hooks-engineer/', 'extensions/kit-runtime/'], ['agents/ak-engineer-', 'agents/']],
  pathRename: [['ck-config', 'kit-config']],
};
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
    # A folder in the report's place makes the report unwritable.
    [ -z "$STUB_BLOCK_REPORT" ] || mkdir -p "$(dirname "$out")/files.md"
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
function fixture({ kitFiles = {}, builds = {}, baseline = '1.0.0', nameMap = NAME_MAP }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plk-sync-test-'));
  TEMP_DIRS.push(dir);
  const repo = path.join(dir, 'kit');
  for (const name of SCRIPTS) write(path.join(repo, 'scripts', name), fs.readFileSync(path.join(KIT, 'scripts', name)));
  fs.chmodSync(path.join(repo, 'scripts', 'sync-agentkit.sh'), 0o755);
  write(path.join(repo, 'scripts', 'agentkit-name-map.json'), JSON.stringify(nameMap));
  write(path.join(repo, '.agentkit-upstream'), `${baseline}\n`);
  write(path.join(repo, '.gitignore'), 'sync-report.md\n');
  write(path.join(repo, 'skills', 'demo', 'SKILL.md'), 'demo\n');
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

function sync(fx, args, latest = '2.0.0', extraEnv = {}) {
  return spawnSync(path.join(fx.repo, 'scripts', 'sync-agentkit.sh'), ['--no-self-update', ...args], {
    cwd: fx.repo,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, PATH: `${path.join(fx.dir, 'bin')}:${process.env.PATH}`, STUB_LATEST: latest, STUB_BUILDS: path.join(fx.dir, 'builds'), ...extraEnv },
  });
}

const report = (fx) => fs.readFileSync(path.join(fx.repo, 'sync-report.md'), 'utf8');

test('a clean sync merges upstream edits and exits 0', () => {
  const fx = fixture({
    kitFiles: { 'skills/demo/guide.md': 'one\ntwo\nthree\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'one\ntwo\nthree\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'one\ntwo\nthree\nfour\n' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/demo/guide.md'), 'utf8'), 'one\ntwo\nthree\nfour\n');
  assert.equal(fs.readFileSync(path.join(fx.repo, '.agentkit-upstream'), 'utf8'), '2.0.0\n');
});

test('an upstream add colliding with a kit file is a conflict: exit 2, listed in the report', () => {
  const fx = fixture({
    kitFiles: { 'skills/demo/new.md': 'kit version\n' },
    builds: { '1.0.0': {}, '2.0.0': { 'skills/ak-demo/new.md': 'upstream version\n' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(report(fx), /Conflicts to resolve \(1\)[\s\S]*skills\/demo\/new\.md \(added upstream but already exists in kit/);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/demo/new.md'), 'utf8'), 'kit version\n');
});

test('a binary file edited on both sides is a conflict, never text-merged', () => {
  const fx = fixture({
    kitFiles: { 'skills/demo/logo.bin': 'kit\0edit' },
    builds: { '1.0.0': { 'skills/ak-demo/logo.bin': 'base\0x' }, '2.0.0': { 'skills/ak-demo/logo.bin': 'new\0y' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(report(fx), /logo\.bin \(binary file edited in kit and upstream/);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/demo/logo.bin'), 'utf8'), 'kit\0edit');
});

test('an unedited binary file is replaced by the upstream copy', () => {
  const fx = fixture({
    kitFiles: { 'skills/demo/logo.bin': 'base\0x' },
    builds: { '1.0.0': { 'skills/ak-demo/logo.bin': 'base\0x' }, '2.0.0': { 'skills/ak-demo/logo.bin': 'new\0y' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/demo/logo.bin'), 'utf8'), 'new\0y');
});

test('a merge that fails outright stops the sync with exit 1 instead of reporting a conflict count', () => {
  const fx = fixture({
    kitFiles: { 'skills/demo/guide.md/keep': 'a directory where upstream has a file\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'a\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'b\n' } },
  });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /not a regular file[\s\S]*applying 1\.0\.0 -> 2\.0\.0 failed/);
});

test('an existing sync branch stops the run without touching the tree', () => {
  const fx = fixture({
    kitFiles: { 'skills/demo/guide.md': 'one\n' },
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
    kitFiles: { 'skills/demo/guide.md': 'one\n' },
    builds: { '1.0.0': { 'skills/ak-demo/guide.md': 'one\n' }, '2.0.0': { 'skills/ak-demo/guide.md': 'two\n' } },
  });
  const result = sync(fx, ['--to', '2.0.0']);
  // Branch mode runs the real checks; this fixture has no package.json, so they fail: exit 2.
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(git(fx.repo, 'branch', '--show-current'), 'sync/agentkit-2.0.0');
  assert.equal(fs.readFileSync(path.join(fx.repo, 'skills/demo/guide.md'), 'utf8'), 'two\n');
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

const UPSTREAM_SKILL = `---
name: ak-demo
metadata:
  workflow:
    follows: [ak-other]
---
# Demo

Run \`/ak-other fast\`, then read \`../ak-other/references/x.md\`.

Track work with \`ak-absent\`.

Ask through the ask_user tool.

Last line.
`;
const KIT_SKILL = `---
name: demo
metadata:
  workflow:
    follows: [other]
---
# Demo

Run \`/skill:other fast\`, then read \`../other/references/x.md\`.

Track work with the plan files.

Ask through a question to the user.

Last line.
`;

// One upstream release with an edit, an add, a delete, an unshipped skill and files the kit handles itself.
function release(extra = {}) {
  const old = {
    'skills/ak-demo/SKILL.md': UPSTREAM_SKILL,
    'skills/ak-demo/references/gone.md': 'See ak-demo.\n',
    'skills/ak-demo/references/edited.md': 'See ak-demo.\n',
    'skills/ak-demo/owned.md': 'one\n',
    'skills/ak-unshipped/SKILL.md': 'one\n',
    'agents/ak-engineer-tester.md': 'Use `ak-demo`.\nEnd.\n',
    'extensions/agentkit-hooks-engineer/ck-config.json': '{"skill":"ak-demo"}\n',
  };
  const next = {
    ...old,
    'skills/ak-demo/SKILL.md': UPSTREAM_SKILL.replace('Last line.', 'Last line, then `/ak-demo`.'),
    'skills/ak-demo/references/new.md': 'New: ak-demo and ak-demo-suffix.\n',
    'skills/ak-demo/dropped.md': 'never\n',
    'skills/ak-demo/owned.md': 'two\n',
    'skills/ak-unshipped/SKILL.md': 'two\n',
    'skills/ak-brand-new/SKILL.md': 'new\n',
    'agents/ak-engineer-tester.md': 'Use `ak-demo` first.\nEnd.\n',
    'extensions/agentkit-hooks-engineer/ck-config.json': '{"skill":"ak-demo","v":2}\n',
    ...extra,
  };
  delete next['skills/ak-demo/references/gone.md'];
  delete next['skills/ak-demo/references/edited.md'];
  return {
    kitFiles: {
      'skills/demo/SKILL.md': KIT_SKILL.replace('# Demo\n', '# Demo\n\nKit-only paragraph.\n'),
      'skills/demo/references/gone.md': 'See demo.\n',
      'skills/demo/references/edited.md': 'See demo.\nKit note.\n',
      'skills/demo/owned.md': 'kit\n',
      'agents/tester.md': 'Use `demo`.\nEnd.\nKit note.\n',
      'extensions/kit-runtime/kit-config.json': '{"skill":"demo"}\n',
    },
    builds: { '1.0.0': old, '2.0.0': next },
  };
}

const kitFile = (fx, file) => fs.readFileSync(path.join(fx.repo, file), 'utf8');
const status = (fx) => git(fx.repo, 'status', '--porcelain', '--untracked-files=all', '--ignored');

test('upstream changes, adds and deletes arrive under kit names and kit edits survive', () => {
  const fx = fixture(release());
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 2, result.stdout + result.stderr); // kit-owned and kept files need review
  assert.equal(kitFile(fx, 'skills/demo/SKILL.md'),
    KIT_SKILL.replace('# Demo\n', '# Demo\n\nKit-only paragraph.\n').replace('Last line.', 'Last line, then `/skill:demo`.'));
  assert.equal(kitFile(fx, 'skills/demo/references/new.md'), 'New: demo and ak-demo-suffix.\n');
  assert.equal(kitFile(fx, 'agents/tester.md'), 'Use `demo` first.\nEnd.\nKit note.\n');
  assert.equal(kitFile(fx, 'extensions/kit-runtime/kit-config.json'), '{"skill":"demo","v":2}\n');
  assert.equal(kitFile(fx, 'skills/demo/references/edited.md'), 'See demo.\nKit note.\n');
  assert.equal(kitFile(fx, 'skills/demo/owned.md'), 'kit\n');
  assert.equal(fs.existsSync(path.join(fx.repo, 'skills/demo/references/gone.md')), false);
  assert.equal(fs.existsSync(path.join(fx.repo, 'skills/demo/dropped.md')), false);
  assert.deepEqual(fs.readdirSync(path.join(fx.repo, 'skills')), ['demo'], 'no upstream-named folder comes back');
  const text = report(fx);
  assert.match(text, /Conflicts to resolve \(0\)/);
  assert.match(text, /Kit-owned files changed upstream \(review\) \(1\)\n\n- skills\/demo\/owned\.md/);
  assert.match(text, /Merged cleanly \(3\)/);
  assert.match(text, /Added \(1\)\n\n- skills\/demo\/references\/new\.md/);
  assert.match(text, /Removed \(1\)\n\n- skills\/demo\/references\/gone\.md/);
  assert.match(text, /Removed upstream but edited in kit \(1\)\n\n- skills\/demo\/references\/edited\.md/);
  assert.match(text, /New upstream skills[^\n]*\(1\)\n\n- ak-brand-new/);
});

test('names and wording that differ only by the conversion are not upstream changes', () => {
  const { kitFiles, builds } = release();
  const fx = fixture({ kitFiles, builds: { '1.0.0': builds['1.0.0'], '2.0.0': builds['1.0.0'] } });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(report(fx), /Merged cleanly \(0\)[\s\S]*Skipped \(0\)/);
  assert.equal(git(fx.repo, 'diff', '--name-only'), '.agentkit-upstream');
});

test('an overlapping kit and upstream edit is reported as a conflict with both texts', () => {
  const { kitFiles, builds } = release();
  kitFiles['agents/tester.md'] = 'Use `demo` in the kit way.\nEnd.\n';
  const fx = fixture({ kitFiles, builds });
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(report(fx), /Conflicts to resolve \(1\)\n\n- agents\/tester\.md \(1 conflict\)/);
  assert.match(report(fx), /Files with conflict markers\n\n- agents\/tester\.md/);
  assert.equal(kitFile(fx, 'agents/tester.md'),
    '<<<<<<< pi-light-kit\nUse `demo` in the kit way.\n=======\nUse `demo` first.\n>>>>>>> upstream-new\nEnd.\n');
  // Applying the same change again must not nest a second set of markers.
  const before = status(fx);
  const text = kitFile(fx, 'agents/tester.md');
  const again = apply(fx);
  assert.equal(again.status, 3, again.stdout + again.stderr);
  assert.match(again.stdout, /agents\/tester\.md \(still has conflict markers/);
  assert.equal(kitFile(fx, 'agents/tester.md'), text);
  assert.equal(status(fx), before);
});

const apply = (fx, ...args) => spawnSync(process.execPath, [path.join(fx.repo, 'scripts/sync-agentkit-apply.mjs'),
  path.join(fx.dir, 'builds/1.0.0'), path.join(fx.dir, 'builds/2.0.0'), ...args], { cwd: fx.repo, encoding: 'utf8' });

test('a second run changes nothing', () => {
  const fx = fixture(release());
  assert.equal(sync(fx, ['--no-branch', '--skip-checks']).status, 2);
  git(fx.repo, 'add', '-A');
  git(fx.repo, 'commit', '-qm', 'sync');
  const before = status(fx);
  const rerun = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  assert.match(rerun.stdout, /nothing to do/);
  const replay = apply(fx);
  assert.match(replay.stdout, /Merged cleanly \(0\)[\s\S]*Added \(0\)[\s\S]*Removed \(0\)/);
  assert.equal(status(fx), before);
});

test('a dry run reports the same files and changes nothing', () => {
  const fx = fixture(release());
  const before = status(fx);
  const dry = sync(fx, ['--dry-run']);
  assert.equal(dry.status, 2, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /dry run, nothing was changed/);
  assert.equal(status(fx), before);
  assert.equal(git(fx.repo, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(kitFile(fx, '.agentkit-upstream'), '1.0.0\n');
  const files = (text) => text.slice(text.indexOf('Conflicts to resolve')).split('\n').filter((line) => line.startsWith('- '));
  assert.ok(sync(fx, ['--no-branch', '--skip-checks']).status === 2);
  assert.deepEqual(files(dry.stdout), files(report(fx)));
});

test('two upstream files that convert to one kit path stop the sync before any write', () => {
  const fx = fixture(release({ 'skills/demo/SKILL.md': 'upstream now has its own demo\n' }));
  const before = status(fx);
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /skills\/demo\/SKILL\.md: both skills\/ak-demo\/SKILL\.md and skills\/demo\/SKILL\.md convert to this path/);
  assert.equal(status(fx), before);
  assert.equal(kitFile(fx, '.agentkit-upstream'), '1.0.0\n');
});

test('convert-kit applies a new wording rule to the kit and then has nothing left to do', () => {
  const nameMap = { ...NAME_MAP, wording: [{ from: 'Kit note', to: 'Kit remark' }] };
  const fx = fixture({ ...release(), nameMap });
  const run = (...args) => spawnSync(process.execPath, [path.join(fx.repo, 'scripts/convert-kit.mjs'), ...args], { cwd: fx.repo, encoding: 'utf8' });
  assert.equal(run('--check').status, 1);
  assert.equal(git(fx.repo, 'status', '--porcelain'), '');
  assert.equal(run().status, 0);
  assert.equal(kitFile(fx, 'agents/tester.md'), 'Use `demo`.\nEnd.\nKit remark.\n');
  assert.equal(run('--check').status, 0);
});

const pair = (file, before, after, kit = before) => ({
  kitFiles: { [`skills/demo/${file}`]: kit },
  builds: { '1.0.0': { [`skills/ak-demo/${file}`]: before }, '2.0.0': { [`skills/ak-demo/${file}`]: after } },
});

test('an upstream change of a URL that only looks like a skill rename arrives in the kit', () => {
  const fx = fixture(pair('guide.md', 'See https://github.com/example/ak-demo\n', 'See https://github.com/example/demo\n'));
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(kitFile(fx, 'skills/demo/guide.md'), 'See https://github.com/example/demo\n');
  assert.match(report(fx), /Merged cleanly \(1\)/);
});

test('an upstream change the conversion hides is reported for review, also next to a visible one', () => {
  // Upstream swaps two spellings that both become `demo`, so the merge sees no difference on line 1.
  for (const [oldEnd, newEnd] of [['End.', 'End.'], ['End.', 'The end.']]) {
    const fx = fixture(pair('guide.md', `Use demo.\n\n\n\n${oldEnd}\n`, `Use ak-demo.\n\n\n\n${newEnd}\n`));
    const result = sync(fx, ['--no-branch', '--skip-checks']);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(report(fx), /hidden by the conversion \(review\) \(1\)\n\n- skills\/demo\/guide\.md \(upstream line 1\)/);
    assert.equal(kitFile(fx, 'skills/demo/guide.md'), `Use demo.\n\n\n\n${newEnd}\n`);
  }
});

test('upstream moving between its two spellings of one skill is not reported', () => {
  const fx = fixture(pair('guide.md', 'Run `/ak:demo`.\n', 'Run `/ak-demo`.\n', 'Run `/skill:demo`.\n'));
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(report(fx), /hidden by the conversion \(review\) \(0\)/);
});

test('a hidden change of a phrase that spans lines is reported in both directions', () => {
  const nameMap = { ...NAME_MAP, wording: [{ from: 'ask with\nthe old tool', to: 'ask the user' }] };
  const [long, short] = ['Then ask with\nthe old tool.\nEnd.\n', 'Then ask the user.\nEnd.\n'];
  const back = fixture({ ...pair('guide.md', short, long), nameMap });
  assert.equal(sync(back, ['--no-branch', '--skip-checks']).status, 2);
  assert.match(report(back), /hidden by the conversion \(review\) \(1\)\n\n- skills\/demo\/guide\.md \(upstream lines 1, 2\)/);
  // The other way round upstream adopted the kit's own words.
  const adopted = fixture({ ...pair('guide.md', long, short, short), nameMap });
  assert.equal(sync(adopted, ['--no-branch', '--skip-checks']).status, 0);
});

// `ak-one` and `ak-two` are different upstream skills that the kit describes with the same words.
const SAME_WORDS = { ...NAME_MAP, replace: { 'ak-one': 'a subagent', 'ak-two': 'a subagent' } };
const inKitWords = (text) => text.replaceAll('`ak-one`', 'a subagent').replaceAll('`ak-two`', 'a subagent');
const doc = (...lines) => `${lines.join('\n')}\n`;
const [ONE, TWO] = ['Use `ak-one`.', 'Use `ak-two`.'];
const samePair = (before, after, kit = inKitWords(before)) => fixture({ ...pair('guide.md', before, after, kit), nameMap: SAME_WORDS });
const hiddenLines = (fx) => {
  const lines = report(fx).split('\n');
  return lines[lines.findIndex((line) => line.includes('hidden by the conversion')) + 2];
};

test('hidden changes are found by position, whatever else the file contains', () => {
  const old = ['Design:', ONE, '', 'Debug:', TWO, '', 'Tail old.'];
  for (const [label, before, after, expected] of [
    ['swapped', old, ['Design:', TWO, '', 'Debug:', ONE, '', 'Tail old.'], 'lines 2, 5'],
    ['swapped next to a visible edit', old, ['Design:', TWO, '', 'Debug:', ONE, '', 'Tail new.'], 'lines 2, 5'],
    ['replaced by a line used elsewhere', old, ['Design:', TWO, '', 'Debug:', TWO, '', 'Tail new.'], 'line 2'],
    ['replaced while the other use is deleted', old, ['Design:', TWO, '', 'Debug:', '', 'Tail old.'], 'line 2'],
    ['moved within a section and changed', ['A', ONE, 'B', 'C', 'D'], ['A', 'B', 'C', 'D', TWO], 'line 5'],
    ['two moved lines that changed places', ['A', ONE, TWO, 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D', 'E', TWO, ONE], 'lines 6, 7'],
    ['shifted by an insertion', old, ['Intro', '', ...old.slice(0, 4), ONE, '', 'Tail old.'], 'line 7'],
    ['one line of a duplicated pair', ['A', ONE, ONE, 'B'], ['A', ONE, TWO, 'B'], 'line 3'],
  ]) {
    const fx = samePair(doc(...before), doc(...after));
    const result = sync(fx, ['--no-branch', '--skip-checks']);
    assert.equal(result.status, 2, `${label}: ${result.stdout}${result.stderr}`);
    assert.equal(hiddenLines(fx), `- skills/demo/guide.md (upstream ${expected})`, label);
    assert.equal(kitFile(fx, 'skills/demo/guide.md'), inKitWords(doc(...after)), label);
  }
});

test('moves, copies and deletions that the kit receives are not reported as hidden', () => {
  for (const [label, before, after] of [
    ['moved', ['A', ONE, 'B', 'C', 'D'], ['A', 'B', 'C', ONE, 'D']],
    ['copied', ['A', ONE, 'B'], ['A', ONE, 'B', ONE]],
    ['one copy deleted', ['A', ONE, 'B', ONE, 'C'], ['A', ONE, 'B', 'C']],
    ['deleted while another line has the same words', ['A', ONE, 'B', TWO, 'C'], ['A', ONE, 'B', 'C']],
  ]) {
    const fx = samePair(doc(...before), doc(...after));
    const result = sync(fx, ['--no-branch', '--skip-checks']);
    assert.equal(result.status, 0, `${label}: ${result.stdout}${result.stderr}`);
    assert.equal(kitFile(fx, 'skills/demo/guide.md'), inKitWords(doc(...after)), label);
  }
});

test('upstream adopting the kit text is reported when the kit no longer has it in that place', () => {
  const [before, after] = [doc(ONE, '', 'Middle.', '', 'End.'), doc('Use a subagent.', '', 'Middle.', '', 'End.')];
  assert.equal(sync(samePair(before, after), ['--no-branch', '--skip-checks']).status, 0);
  const edited = samePair(before, after, doc('Work alone.', '', 'Middle.', '', 'Use a subagent.'));
  assert.equal(sync(edited, ['--no-branch', '--skip-checks']).status, 2);
  assert.equal(hiddenLines(edited), '- skills/demo/guide.md (upstream line 1)');
});

test('a change next to a new spelling of the same skill is still reported', () => {
  const fx = samePair('Use `ak:demo` and `ak-one`.\n', 'Use `ak-demo` and `ak-two`.\n', 'Use `demo` and a subagent.\n');
  assert.equal(sync(fx, ['--no-branch', '--skip-checks']).status, 2);
  assert.equal(hiddenLines(fx), '- skills/demo/guide.md (upstream line 1)');
});

test('the lists of written and unwritten files survive when the report cannot be written either', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, () => {
  const files = ['a.md', 'b.md', 'c.md'];
  const all = (dir, text) => Object.fromEntries(files.map((file) => [`skills/${dir}/${file}`, text]));
  const make = () => fixture({ kitFiles: all('demo', 'old\n'), builds: { '1.0.0': all('ak-demo', 'old\n'), '2.0.0': all('ak-demo', 'new\n') } });
  const run = (fx, ...args) => sync(fx, args, '2.0.0', { STUB_BLOCK_REPORT: '1' });
  const fx = make();
  fs.chmodSync(path.join(fx.repo, 'skills/demo/b.md'), 0o444);
  const result = run(fx, '--no-branch', '--skip-checks');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /cannot write the report/);
  assert.match(result.stderr, /Applied \(1\)\n\n- skills\/demo\/a\.md\n/);
  assert.match(result.stderr, /Not applied \(2\)\n\n- skills\/demo\/b\.md \([^\n]*EACCES[^\n]*\n- skills\/demo\/c\.md\n/);
  assert.match(result.stderr, /git restore -- 'skills\/demo\/a\.md' 'skills\/demo\/b\.md'/);

  const onlyReport = make();
  const written = run(onlyReport, '--no-branch', '--skip-checks');
  assert.equal(written.status, 1, written.stdout + written.stderr);
  for (const part of ['Applied (3)', 'Not applied (0)', 'some files were changed']) assert.ok(written.stderr.includes(part), written.stderr);
  assert.equal(kitFile(onlyReport, '.agentkit-upstream'), '1.0.0\n');

  const dry = run(make(), '--dry-run');
  assert.equal(dry.status, 1);
  for (const part of ['Merged cleanly (3)', 'no file was changed']) assert.ok(dry.stderr.includes(part), dry.stderr);
});

test('an upstream rename to the text the kit already has is not reported', () => {
  const fx = fixture(pair('guide.md', 'Use `ak-demo`.\n', 'Use `demo`.\n', 'Use `demo`.\n'));
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(report(fx), /hidden by the conversion \(review\) \(0\)/);
});

test('a write that fails midway names what was applied and what was not', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, () => {
  const files = ['a.md', 'b.md', 'c.md'];
  const all = (dir, text) => Object.fromEntries(files.map((file) => [`skills/${dir}/${file}`, text]));
  const fx = fixture({ kitFiles: all('demo', 'old\n'), builds: { '1.0.0': all('ak-demo', 'old\n'), '2.0.0': all('ak-demo', 'new\n') } });
  fs.chmodSync(path.join(fx.repo, 'skills/demo/b.md'), 0o444);
  const result = sync(fx, ['--no-branch', '--skip-checks']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(files.map((file) => kitFile(fx, `skills/demo/${file}`)), ['new\n', 'old\n', 'old\n']);
  assert.match(result.stderr, /Applied \(1\)\n\n- skills\/demo\/a\.md\n/);
  assert.match(result.stderr, /Not applied \(2\)\n\n- skills\/demo\/b\.md \([^\n]*EACCES[^\n]*\n- skills\/demo\/c\.md\n/);
  assert.match(result.stderr, /git restore/);
  assert.match(result.stderr, /some files were changed/);
  assert.doesNotMatch(result.stderr, /no file was changed|nothing was applied/);
  assert.equal(kitFile(fx, '.agentkit-upstream'), '1.0.0\n', 'the baseline stays');
});
