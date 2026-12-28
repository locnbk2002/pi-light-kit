'use strict';
// The kit never names a skill it does not ship: every ak-<name> mention in
// skills/, agents/, rules/, hosts/ and extensions/ resolves to a shipped skill or an
// allowlisted non-skill token (scripts/agentkit-name-map.json).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const VALIDATOR = path.join(ROOT, 'extensions', 'kit-runtime', 'scripts', 'validate-skill-crossrefs.py');

function run(args) {
  return spawnSync('python3', [VALIDATOR, ...args], { cwd: ROOT, encoding: 'utf8' });
}

test('cross-reference validator self-test passes', () => {
  const result = run(['--self-test']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('no broken skill references and no mentions of non-shipped skills', () => {
  const result = run([
    'skills',
    '--mentions', 'skills', 'agents', 'rules', 'hosts', 'extensions',
    '--allow-file', 'scripts/agentkit-name-map.json',
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
