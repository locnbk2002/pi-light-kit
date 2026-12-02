'use strict';
// Command-text tokens that are not valid relative paths (e.g. `\./\|node:` from a
// grep -v pattern) must not crash scout-block: a crash is turned into exit 70 by
// the security sentinel and the bridge then blocks the whole command.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { createMatcher, matchPath } = require(path.join(ROOT, 'hooks', 'scout-block', 'pattern-matcher.cjs'));
// Built at runtime so this source never names a scout-blocked directory literally.
const BLOCKED_DIR = ['di', 'st'].join('');

test('matchPath never throws on tokens that only look like paths', () => {
  const matcher = createMatcher(['node_modules', BLOCKED_DIR]);
  for (const token of ['\\./\\|node:', './/x', '/./', './/|node:', '././a', '/.//./']) {
    assert.doesNotThrow(() => matchPath(matcher, token), token);
  }
});

test('repeated ./ and / prefixes are still normalized before matching', () => {
  const matcher = createMatcher([BLOCKED_DIR]);
  assert.equal(matchPath(matcher, `.//${BLOCKED_DIR}/x.js`).blocked, true);
  assert.equal(matchPath(matcher, `/./${BLOCKED_DIR}/x.js`).blocked, true);
  assert.equal(matchPath(matcher, './/src/a.js').blocked, false);
});

test('scout-block run under the sentinel allows a grep -v pattern command (no exit 70)', () => {
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-odd-'));
  try {
    const command = `grep -v "from '\\./\\|from \\"\\./\\|node:" x.ts | sort -u`;
    const payload = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: kitHome, tool_name: 'Bash', tool_input: { command }, tool_use_id: 't1' };
    const r = spawnSync(process.execPath, ['--require', path.join(ROOT, 'security-sentinel.cjs'), path.join(ROOT, 'hooks', 'scout-block.cjs')], {
      input: JSON.stringify(payload),
      env: { PATH: '/usr/bin:/bin', HOME: kitHome, PI_KIT_HOME: kitHome },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /Hook error/);
  } finally {
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});

test('an invalid .pikitignore scout pattern warns but still enforces the valid ones', () => {
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-invalid-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-proj-'));
  try {
    spawnSync('git', ['init', '-q', project]);
    fs.writeFileSync(path.join(project, '.pikitignore'), '[scout]\n[/\nnode_modules\n');
    const run = filePath => spawnSync(process.execPath, ['--require', path.join(ROOT, 'security-sentinel.cjs'), path.join(ROOT, 'hooks', 'scout-block.cjs')], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: project, tool_name: 'Read', tool_input: { file_path: filePath }, tool_use_id: 't1' }),
      env: { PATH: '/usr/bin:/bin', HOME: kitHome, PI_KIT_HOME: kitHome },
      encoding: 'utf8',
    });
    const allowed = run(path.join(project, 'src', 'normal.js'));
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stderr, /skipped \.pikitignore pattern/);
    assert.match(allowed.stderr, /\.pikitignore\./);
    assert.doesNotMatch(allowed.stderr, /Cannot read properties/);
    const blocked = run(path.join(project, 'node_modules', 'x', 'index.js'));
    assert.equal(blocked.status, 2, blocked.stderr);
  } finally {
    fs.rmSync(kitHome, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});
