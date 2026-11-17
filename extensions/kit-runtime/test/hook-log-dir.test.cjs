'use strict';
// Hook logs live under the kit home ($PI_KIT_HOME/logs), never inside the
// package checkout; PI_KIT_HOOK_LOG_DIR still overrides.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LOGGER = path.join(__dirname, '..', 'hooks', 'lib', 'hook-logger.cjs');
const PACKAGE_LOGS = path.join(__dirname, '..', 'hooks', '.logs');

function logOnce(env) {
  const code = `require(${JSON.stringify(LOGGER)}).logHook('probe', { status: 'ok' });`;
  return spawnSync(process.execPath, ['-e', code], { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });
}

test('default log dir is <PI_KIT_HOME>/logs', () => {
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-home-'));
  try {
    const before = fs.existsSync(PACKAGE_LOGS);
    const r = logOnce({ HOME: kitHome, PI_KIT_HOME: kitHome });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(kitHome, 'logs', 'hook-log.jsonl')), 'log written under PI_KIT_HOME/logs');
    assert.equal(fs.existsSync(PACKAGE_LOGS), before, 'nothing written inside the package checkout');
  } finally {
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});

test('without PI_KIT_HOME the default is ~/.pi/agent/pi-light-kit/logs', () => {
  const { resolveLogDir } = require(LOGGER);
  assert.equal(resolveLogDir({ HOME: '/h' }).endsWith(path.join('.pi', 'agent', 'pi-light-kit', 'logs')), true);
});

test('PI_KIT_HOOK_LOG_DIR overrides the default', () => {
  const { resolveLogDir } = require(LOGGER);
  assert.equal(resolveLogDir({ PI_KIT_HOME: '/k', PI_KIT_HOOK_LOG_DIR: '/x/logs' }), '/x/logs');
  assert.equal(resolveLogDir({ PI_KIT_HOME: '/k' }), path.join('/k', 'logs'));
});
