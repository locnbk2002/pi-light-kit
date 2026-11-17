'use strict';
// .pikit.json preferences without `ak`: user `$PI_KIT_HOME/.pikit.json` merged
// under the project `<git-root>/.pikit.json`. The project file can switch
// guards off (privacyBlock, hooks.*) and inject instructions (assertions,
// locale), so it applies only when the bridge marks the project explicitly
// trusted (PI_KIT_PROJECT_TRUSTED=1, same rule as .pi/rules).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const LIB = path.join(__dirname, '..', 'hooks', 'lib');
const prefsClient = require(path.join(LIB, 'ak-prefs-client.cjs'));
const { loadConfig } = require(path.join(LIB, 'kit-config-utils.cjs'));
const { isPrivacyBlockDisabled } = require(path.join(LIB, 'privacy-checker.cjs'));

const ENV = process.env;
const KEYS = ['PI_KIT_HOME', 'PI_KIT_PROJECT_TRUSTED'];

function fixture({ user, project, trusted }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pikit-prefs-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  const kitHome = path.join(root, 'kit');
  fs.mkdirSync(kitHome);
  if (user !== undefined) fs.writeFileSync(path.join(kitHome, '.pikit.json'), typeof user === 'string' ? user : JSON.stringify(user));
  if (project !== undefined) fs.writeFileSync(path.join(repo, '.pikit.json'), typeof project === 'string' ? project : JSON.stringify(project));
  const saved = KEYS.map((key) => [key, ENV[key]]);
  ENV.PI_KIT_HOME = kitHome;
  if (trusted) ENV.PI_KIT_PROJECT_TRUSTED = '1'; else delete ENV.PI_KIT_PROJECT_TRUSTED;
  prefsClient.resetPrefsCache();
  return {
    cwd: path.join(repo, 'src', 'deep'),
    cleanup() {
      for (const [key, value] of saved) { if (value === undefined) delete ENV[key]; else ENV[key] = value; }
      prefsClient.resetPrefsCache();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const USER = { paths: { plans: 'userplans' }, locale: { responseLanguage: 'vi' }, simplify: { threshold: { files: 3 } } };
const PROJECT = { paths: { plans: 'myplans' }, plan: { validation: { mode: 'auto' } }, privacyBlock: false };

test('a trusted project .pikit.json is read and deep-merged over the user file', () => {
  const fx = fixture({ user: USER, project: PROJECT, trusted: true });
  try {
    const config = loadConfig({ cwd: fx.cwd });
    assert.equal(config.paths.plans, 'myplans', 'project over user');
    assert.equal(config.plan.validation.mode, 'auto');
    assert.equal(config.locale.responseLanguage, 'vi', 'user keys the project does not set survive');
    assert.deepEqual(prefsClient.resolvePrefsSection('simplify', { cwd: fx.cwd }), { threshold: { files: 3 } });
    assert.equal(isPrivacyBlockDisabled({ cwd: fx.cwd }), true);
  } finally { fx.cleanup(); }
});

test('an untrusted project .pikit.json is ignored; the user file still applies', () => {
  const fx = fixture({ user: USER, project: PROJECT, trusted: false });
  try {
    const config = loadConfig({ cwd: fx.cwd });
    assert.equal(config.paths.plans, 'userplans');
    assert.equal(config.plan.validation.mode, 'prompt', 'default validation mode');
    assert.equal(isPrivacyBlockDisabled({ cwd: fx.cwd }), false, 'an untrusted clone cannot switch the privacy guard off');
  } finally { fx.cleanup(); }
});

test('schema-invalid top-level values and malformed files are dropped, never fatal', () => {
  const fx = fixture({ user: '{not json', project: { paths: 'nope', codingLevel: 'high', docs: { maxLoc: 500 } }, trusted: true });
  try {
    const prefs = prefsClient.resolvePrefs({ cwd: fx.cwd });
    assert.deepEqual(prefs, { docs: { maxLoc: 500 } });
    assert.equal(loadConfig({ cwd: fx.cwd }).paths.plans, 'plans');
  } finally { fx.cleanup(); }
});

test('prototype keys are not merged', () => {
  const fx = fixture({ user: '{"__proto__": {"polluted": true}, "docs": {"maxLoc": 1}}', trusted: false });
  try {
    const prefs = prefsClient.resolvePrefs({ cwd: fx.cwd });
    assert.equal(({}).polluted, undefined);
    assert.equal(prefs.docs.maxLoc, 1);
  } finally { fx.cleanup(); }
});

test('no config file means null (callers use defaults), and no process is ever spawned', () => {
  const fx = fixture({ trusted: true });
  const originals = {};
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
    originals[name] = childProcess[name];
    childProcess[name] = () => { throw new Error(`spawned ${name}`); };
  }
  try {
    assert.equal(prefsClient.resolvePrefs({ cwd: fx.cwd }), null);
    assert.equal(prefsClient.resolveAkBinary(), null);
    assert.equal(prefsClient.acknowledgeAutoUpdate(), null);
  } finally {
    Object.assign(childProcess, originals);
    fx.cleanup();
  }
});

test('the nine exports are kept', () => {
  assert.deepEqual(Object.keys(prefsClient).sort(), [
    'ACK_TIMEOUT_MS', 'AK_OPERATIONS', 'RESOLVE_TIMEOUT_MS', 'SUPPORTED_SCHEMA_VERSION',
    'acknowledgeAutoUpdate', 'resetPrefsCache', 'resolveAkBinary', 'resolvePrefs', 'resolvePrefsSection',
  ]);
});
