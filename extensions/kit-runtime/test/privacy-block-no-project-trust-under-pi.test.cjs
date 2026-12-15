'use strict';
// Under Pi there is no trusted human-consent channel for the privacy guard, so a
// project .pikitignore [privacy] section must never become trusted: a
// model-authored `APPROVED:` retry may open one read (baseline behaviour) but
// must not persist trust, and later unmarked reads stay blocked.
// User-level $PI_KIT_HOME/.pikitignore [privacy] rules are always trusted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, '..', 'hooks', 'privacy-block.cjs');
// Built at runtime so the source never names a dotenv file literally.
const DOTENV = ['', 'env'].join('.');

function runRead(root, kitHome, filePath, extraEnv = {}) {
  const payload = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_name: 'Read', tool_input: { file_path: filePath } };
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    env: { PATH: '/usr/bin:/bin', HOME: kitHome, PI_KIT_HOME: kitHome, ...extraEnv },
    encoding: 'utf8',
  });
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String);
}

test('a model-authored retry under Pi cannot make a project [privacy] section trusted', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-')));
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-home-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(root, '.pikitignore'), `[privacy]\n${DOTENV}\n`);
    fs.writeFileSync(path.join(root, DOTENV), 'KEY=placeholder\n');

    const first = runRead(root, kitHome, DOTENV);
    assert.equal(first.status, 2, 'the project rule alone does not open the file');
    assert.doesNotMatch(first.stderr, /Approving also trusts these rules/, 'no project trust is offered under Pi');

    runRead(root, kitHome, `APPROVED:${DOTENV}`); // model-authored retry, no human answer

    const later = runRead(root, kitHome, DOTENV);
    assert.equal(later.status, 2, 'an unmarked read after the retry is still blocked');
    const trust = listFiles(path.join(kitHome, 'state')).filter((f) => /trust/i.test(f));
    assert.deepEqual(trust, [], 'no project trust record was written');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});

test('PI_KIT_UNATTENDED=1 skips the file without asking and leaves no grant for a retry', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-')));
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-home-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(root, DOTENV), 'KEY=placeholder\n');
    const unattended = { PI_KIT_UNATTENDED: '1' };

    const first = runRead(root, kitHome, DOTENV, unattended);
    assert.equal(first.status, 2);
    assert.match(first.stderr, /skipped in an unattended run \(PI_KIT_UNATTENDED is set\)/);
    assert.match(first.stderr, /\.pikitignore/);
    assert.doesNotMatch(first.stderr, /AGENTKIT|\.akignore|ak config/, 'the denial names only pi-light-kit settings');

    assert.equal(runRead(root, kitHome, `APPROVED:${DOTENV}`, unattended).status, 2, 'no grant was recorded, so the retry is denied');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});

for (const unattended of [{ PI_KIT_UNATTENDED: '1' }, { CI: 'true' }]) {
  test(`${Object.keys(unattended)[0]} skips an APPROVED: retry even when an attended question left a grant`, () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-')));
    const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-home-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      fs.writeFileSync(path.join(root, DOTENV), 'KEY=placeholder\n');

      assert.equal(runRead(root, kitHome, DOTENV).status, 2, 'the attended question records a pending grant');

      const retry = runRead(root, kitHome, `APPROVED:${DOTENV}`, unattended);
      assert.equal(retry.status, 2, 'the pending grant is no approval in an unattended run');
      assert.match(retry.stderr, /skipped in an unattended run/);

      assert.equal(runRead(root, kitHome, `APPROVED:${DOTENV}`).status, 0, 'the unattended retry did not consume the grant');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(kitHome, { recursive: true, force: true });
    }
  });
}

test('an uninspectable command in an unattended run keeps its own reason and guidance', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-')));
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-home-'));
  try {
    let command = 'echo x';
    for (let i = 0; i < 40; i++) command = `echo $(${command})`;
    const payload = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: root, tool_name: 'Bash', tool_input: { command } };
    const run = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload),
      env: { PATH: '/usr/bin:/bin', HOME: kitHome, PI_KIT_HOME: kitHome, PI_KIT_UNATTENDED: '1' },
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /cannot be checked for sensitive file access/);
    assert.match(run.stderr, /plain, readable form/);
    assert.doesNotMatch(run.stderr, /undefined/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});

test('user-level [privacy] rules in $PI_KIT_HOME/.pikitignore open the file without any approval', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-')));
  const kitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-pi-home-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(kitHome, '.pikitignore'), `[privacy]\n${DOTENV}\n`);
    fs.writeFileSync(path.join(root, DOTENV), 'KEY=placeholder\n');
    assert.equal(runRead(root, kitHome, DOTENV).status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(kitHome, { recursive: true, force: true });
  }
});
