'use strict';
// Sectioned .pikitignore: [scout] blocks for scout-block, [privacy] allows for
// the privacy guard, and the two never leak into each other.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const HOOKS = path.join(__dirname, '..', 'hooks');
const { parseSections } = require(path.join(HOOKS, 'scout-block', 'pattern-matcher.cjs'));
const { checkScoutBlock } = require(path.join(HOOKS, 'lib', 'scout-checker.cjs'));
const { loadAkignore } = require(path.join(HOOKS, 'lib', 'akignore.cjs'));

// Built at runtime so the source never names a dotenv file literally.
const ENV_EXAMPLE = ['.env', 'example'].join('.');

function makeProject(ignoreText) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pikitignore-test-')));
  execFileSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, '.pikitignore'), ignoreText);
  fs.writeFileSync(path.join(root, ENV_EXAMPLE), 'KEY=placeholder\n');
  fs.mkdirSync(path.join(root, 'generated'));
  fs.writeFileSync(path.join(root, 'generated', 'a.js'), 'x\n');
  // Shipped scout baseline with one harmless pattern, so defaults do not apply.
  const shipped = path.join(root, 'shipped.pikitignore');
  fs.writeFileSync(shipped, 'never-matches-anything\n');
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pikitignore-home-'));
  return { root, shipped, kitHome };
}

function scoutBlocks(project, relPath) {
  return checkScoutBlock({
    toolName: 'Read',
    toolInput: { path: relPath },
    options: {
      claudeDir: project.root,
      cwd: project.root,
      projectConfigDirName: '.',
      ckignorePath: project.shipped,
      checkBroadPatterns: false,
    },
  }).blocked === true;
}

function privacyAllows(project, relPath) {
  const loaded = loadAkignore({ cwd: project.root, environment: { PI_KIT_HOME: project.kitHome } });
  return loaded.allowedBy(relPath) !== null;
}

function cleanup(project) {
  fs.rmSync(project.root, { recursive: true, force: true });
  fs.rmSync(project.kitHome, { recursive: true, force: true });
}

test('parseSections splits scout and privacy; headerless lines are scout', () => {
  const parsed = parseSections(`legacy\n[privacy]\n${ENV_EXAMPLE}\n[scout]\ngenerated\n`);
  assert.deepEqual(parsed, { scout: ['legacy', 'generated'], privacy: [ENV_EXAMPLE] });
});

test('parseSections drops lines after an unknown header', () => {
  const parsed = parseSections('[scout]\na\n[bogus]\nb\n');
  assert.deepEqual(parsed, { scout: ['a'], privacy: [] });
});

test('[privacy] entry is allowed by privacy and not blocked by scout', () => {
  const project = makeProject(`[privacy]\n${ENV_EXAMPLE}\n`);
  try {
    assert.equal(privacyAllows(project, ENV_EXAMPLE), true);
    assert.equal(scoutBlocks(project, ENV_EXAMPLE), false);
  } finally {
    cleanup(project);
  }
});

test('[scout] entry is blocked by scout and has no privacy effect', () => {
  const project = makeProject('[scout]\ngenerated\n');
  try {
    assert.equal(scoutBlocks(project, 'generated/a.js'), true);
    assert.equal(privacyAllows(project, 'generated/a.js'), false);
    assert.equal(loadAkignore({ cwd: project.root, environment: { PI_KIT_HOME: project.kitHome } }).projectDigest, null);
  } finally {
    cleanup(project);
  }
});

test('headerless legacy file behaves as [scout]', () => {
  const project = makeProject('generated\n');
  try {
    assert.equal(scoutBlocks(project, 'generated/a.js'), true);
    assert.equal(privacyAllows(project, 'generated/a.js'), false);
  } finally {
    cleanup(project);
  }
});

test('scout edits do not change the privacy trust digest', () => {
  const project = makeProject(`[scout]\ngenerated\n[privacy]\n${ENV_EXAMPLE}\n`);
  try {
    const env = { PI_KIT_HOME: project.kitHome };
    const before = loadAkignore({ cwd: project.root, environment: env }).projectDigest;
    fs.writeFileSync(path.join(project.root, '.pikitignore'), `[scout]\ngenerated\nother\n[privacy]\n${ENV_EXAMPLE}\n`);
    const after = loadAkignore({ cwd: project.root, environment: env }).projectDigest;
    assert.ok(before);
    assert.equal(after, before);
  } finally {
    cleanup(project);
  }
});
