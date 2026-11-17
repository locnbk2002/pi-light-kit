'use strict';
// set-active-plan reads the session id Pi exports to bash tool commands
// (PI_SESSION_ID); PI_KIT_SESSION_ID stays an optional override.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const RUNTIME = path.join(__dirname, '..');
const SCRIPT = path.join(RUNTIME, 'scripts', 'set-active-plan.cjs');
const SIDECAR = path.join(RUNTIME, 'sidecars', 'scripts', 'set-active-plan.cjs');
const CONFIG_UTILS = path.join(RUNTIME, 'hooks', 'lib', 'kit-config-utils.cjs');

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'set-active-plan-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'plans', 'p1'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  const stateTmp = path.join(root, 'tmp');
  fs.mkdirSync(stateTmp);
  const baseEnv = { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: stateTmp, PI_KIT_HOME: path.join(root, 'kit') };
  // Bind the session the way session-init does when Pi starts it.
  const bind = [
    `const u = require(${JSON.stringify(CONFIG_UTILS)});`,
    `const d = u.describeSessionStateContext({ sessionId: 'sid-1', cwd: ${JSON.stringify(repo)}, bindSession: true });`,
    'if (!d.context) { console.error(d.reason); process.exit(2); }',
    'u.updateSessionState(d.context, (s) => ({ ...s, timestamp: Date.now() }));',
  ].join('\n');
  const bound = spawnSync(process.execPath, ['-e', bind], { env: baseEnv, encoding: 'utf8' });
  assert.equal(bound.status, 0, bound.stderr);
  return { root, repo, baseEnv, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function run(fx, script, extraEnv) {
  return spawnSync(process.execPath, [script, 'plans/p1'], { cwd: fx.repo, env: { ...fx.baseEnv, ...extraEnv }, encoding: 'utf8' });
}

test('set-active-plan works with the PI_SESSION_ID Pi gives bash commands', () => {
  const fx = fixture();
  try {
    for (const script of [SCRIPT, SIDECAR]) {
      const result = run(fx, script, { PI_SESSION_ID: 'sid-1' });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Active plan set to: .*plans\/p1/);
    }
  } finally { fx.cleanup(); }
});

test('PI_KIT_SESSION_ID still overrides, and no session id still fails closed', () => {
  const fx = fixture();
  try {
    const override = run(fx, SCRIPT, { PI_SESSION_ID: 'other', PI_KIT_SESSION_ID: 'sid-1' });
    assert.equal(override.status, 0, override.stderr);
    const none = run(fx, SCRIPT, {});
    assert.equal(none.status, 1);
    assert.match(none.stderr, /PI_SESSION_ID/);
  } finally { fx.cleanup(); }
});
