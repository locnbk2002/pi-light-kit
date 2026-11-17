'use strict';
// Under Pi (hooks/.agentkit-runtime.json says "pi"), the privacy guard offers the
// one-time trust in a project .pikitignore [privacy] section, like the other
// known runtimes. Pi's bridge applies updatedInput itself; the chat answer is
// the approval, so an approved retry carries permissionDecision "allow".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const HOOKS = path.join(__dirname, '..', 'hooks');
const HOOK = path.join(HOOKS, 'privacy-block.cjs');
const { runtimeProfile, buildApprovedOutput } = require(HOOK);

// Built at runtime so the source never names a dotenv file literally.
const DOTENV = ['', 'env'].join('.');

test('the shipped runtime marker is pi', () => {
  const marker = JSON.parse(fs.readFileSync(path.join(HOOKS, '.agentkit-runtime.json'), 'utf8'));
  assert.equal(marker.runtime, 'pi');
});

test('a blocked read under Pi offers trust in the project [privacy] rules', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-')));
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-home-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(root, '.pikitignore'), `[privacy]\n${DOTENV}\n`);
    fs.writeFileSync(path.join(root, DOTENV), 'KEY=placeholder\n');
    const payload = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_name: 'Read', tool_input: { file_path: DOTENV } };
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload),
      env: { PATH: '/usr/bin:/bin', HOME: kitHome, PI_KIT_HOME: kitHome },
      encoding: 'utf8',
    });
    // Pi blocks with exit 2 and the reason on stderr (the bridge shows it to the model).
    assert.equal(result.status, 2, 'the untrusted project rule does not open the file by itself');
    assert.match(result.stderr, /Approving also trusts these rules/, 'the question offers trust in the project rules');
    assert.match(result.stderr, /Ask the user the question above as a plain chat message/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});

test('an approved retry under Pi carries updatedInput with permissionDecision allow', () => {
  assert.equal(runtimeProfile('pi').allowDecision, 'allow');
  const output = buildApprovedOutput({ runtime: 'pi', updatedInput: { file_path: 'x' }, reason: 'r' });
  assert.deepEqual(output.hookSpecificOutput, {
    hookEventName: 'PreToolUse', updatedInput: { file_path: 'x' }, permissionDecision: 'allow', permissionDecisionReason: 'r',
  });
});
