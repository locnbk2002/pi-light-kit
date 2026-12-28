// Run: node --test scripts/tests/render-check-browser.test.mjs
// Browser discovery and launch lifecycle; spawns only fake executables, never a real browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, findMacHeadlessShell, launch, stopBrowser } from '../render-check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'render-check.mjs');

function withCache(builds, fn) {
  const root = mkdtempSync(join(tmpdir(), 'render-check-browser-'));
  try {
    for (const rel of builds) {
      const file = join(root, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '');
      chmodSync(file, 0o755);
      const revision = /(?:^|\/)(chromium_headless_shell-\d+)\//.exec(rel);
      if (revision) writeFileSync(join(root, rel.slice(0, revision.index + revision[0].length), 'INSTALLATION_COMPLETE'), '');
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('newest arm64 headless shell is chosen on an Apple silicon Mac', () => {
  withCache([
    'chromium_headless_shell-1200/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    'chromium_headless_shell-1300/chrome-headless-shell-mac-x64/chrome-headless-shell',
    'chromium-1243/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
  ], (cache) => {
    const found = findMacHeadlessShell({ env: { PLAYWRIGHT_BROWSERS_PATH: cache }, arch: 'arm64' });
    assert.equal(found, join(cache, 'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'));
  });
});

test('the pre-1.57 shared chrome-mac layout is found on Intel and Apple silicon', () => {
  withCache(['chromium_headless_shell-1100/chrome-mac/headless_shell'], (cache) => {
    const expected = join(cache, 'chromium_headless_shell-1100/chrome-mac/headless_shell');
    assert.equal(findMacHeadlessShell({ env: { PLAYWRIGHT_BROWSERS_PATH: cache }, arch: 'x64' }), expected);
    assert.equal(findMacHeadlessShell({ env: { PLAYWRIGHT_BROWSERS_PATH: cache }, arch: 'arm64' }), expected);
  });
});

test('a revision without the installation marker is skipped', () => {
  withCache(['chromium_headless_shell-1200/chrome-headless-shell-mac-arm64/chrome-headless-shell'], (cache) => {
    rmSync(join(cache, 'chromium_headless_shell-1200', 'INSTALLATION_COMPLETE'));
    assert.equal(findMacHeadlessShell({ env: { PLAYWRIGHT_BROWSERS_PATH: cache }, arch: 'arm64' }), null);
  });
});

test('an unusable newer headless shell is skipped for an older executable one', { skip: process.platform === 'win32' && 'POSIX execute permission only' }, () => {
  withCache([
    'chromium_headless_shell-1200/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    'chromium_headless_shell-1300/chrome-headless-shell-mac-arm64/chrome-headless-shell/placeholder',
  ], (cache) => {
    // 1243 is a non-executable file, 1300 is a directory; both must be passed over.
    chmodSync(join(cache, 'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'), 0o644);
    const found = findMacHeadlessShell({ env: { PLAYWRIGHT_BROWSERS_PATH: cache }, arch: 'arm64' });
    assert.equal(found, join(cache, 'chromium_headless_shell-1200/chrome-headless-shell-mac-arm64/chrome-headless-shell'));
  });
});

test('a browser that cannot be spawned exits 2 and leaves no temporary profile', { skip: process.platform === 'win32' && 'POSIX execute permission only' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'render-check-spawn-'));
  try {
    const tmp = join(root, 'tmp');
    mkdirSync(tmp);
    // CHROME_PATH is only checked for existence, so a non-executable file reaches spawn.
    const chrome = join(root, 'chrome');
    writeFileSync(chrome, '');
    chmodSync(chrome, 0o644);
    const env = { ...process.env, CHROME_PATH: chrome, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    delete env.AK_BROWSER_EXECUTABLE_PATH;
    const res = spawnSync(process.execPath, [script, join(here, 'fixtures', 'clean.html'), '--out', join(root, 'out')], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 2, `${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /render-check failed: spawn .*EACCES/);
    assert.deepEqual(readdirSync(tmp), [], 'no temporary profile is left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('default Playwright cache under the home directory is read', () => {
  withCache(['Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'], (home) => {
    const found = findBrowser({ env: {}, platform: 'darwin', arch: 'arm64', home });
    assert.equal(found.source, 'Playwright Chromium Headless Shell');
    assert.match(found.path, /chrome-headless-shell$/);
  });
});

test('an existing CHROME_PATH wins over the headless shell', () => {
  withCache([
    'custom/chrome',
    'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ], (root) => {
    const env = { CHROME_PATH: join(root, 'custom/chrome'), PLAYWRIGHT_BROWSERS_PATH: root };
    assert.deepEqual(findBrowser({ env, platform: 'darwin', arch: 'arm64', home: root }), { path: env.CHROME_PATH, source: 'CHROME_PATH', warning: '' });
  });
});

test('a missing CHROME_PATH warns and falls back to discovery', () => {
  withCache(['chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'], (root) => {
    const env = { CHROME_PATH: join(root, 'missing'), PLAYWRIGHT_BROWSERS_PATH: root };
    const found = findBrowser({ env, platform: 'darwin', arch: 'arm64', home: root });
    assert.equal(found.source, 'Playwright Chromium Headless Shell');
    assert.match(found.warning, /does not exist/);
  });
});

test('AK_BROWSER_EXECUTABLE_PATH wins over the headless shell, path with spaces kept intact', () => {
  withCache([
    'Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ], (root) => {
    const env = { AK_BROWSER_EXECUTABLE_PATH: join(root, 'Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'), PLAYWRIGHT_BROWSERS_PATH: root };
    assert.deepEqual(findBrowser({ env, platform: 'darwin', arch: 'arm64', home: root }), { path: env.AK_BROWSER_EXECUTABLE_PATH, source: 'AK_BROWSER_EXECUTABLE_PATH', warning: '' });
  });
});

test('an existing CHROME_PATH wins over AK_BROWSER_EXECUTABLE_PATH', () => {
  withCache(['custom/chrome', 'shared/chrome'], (root) => {
    const env = { CHROME_PATH: join(root, 'custom/chrome'), AK_BROWSER_EXECUTABLE_PATH: join(root, 'shared/chrome') };
    assert.equal(findBrowser({ env, platform: 'linux', arch: 'x64', home: root }).source, 'CHROME_PATH');
  });
});

test('a missing AK_BROWSER_EXECUTABLE_PATH stops discovery with a warning naming it', () => {
  withCache(['chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'], (root) => {
    const env = { AK_BROWSER_EXECUTABLE_PATH: join(root, 'missing'), PLAYWRIGHT_BROWSERS_PATH: root };
    const found = findBrowser({ env, platform: 'darwin', arch: 'arm64', home: root });
    assert.equal(found.path, null);
    assert.equal(found.source, 'AK_BROWSER_EXECUTABLE_PATH');
    assert.match(found.warning, /AK_BROWSER_EXECUTABLE_PATH .* does not exist/);
  });
});

test('an AK_BROWSER_EXECUTABLE_PATH that is a directory stops discovery with a warning naming it', () => {
  withCache([
    'Google Chrome.app/Contents/MacOS/Google Chrome',
    'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ], (root) => {
    const env = { AK_BROWSER_EXECUTABLE_PATH: join(root, 'Google Chrome.app'), PLAYWRIGHT_BROWSERS_PATH: root };
    const found = findBrowser({ env, platform: 'darwin', arch: 'arm64', home: root });
    assert.equal(found.path, null);
    assert.equal(found.source, 'AK_BROWSER_EXECUTABLE_PATH');
    assert.match(found.warning, /AK_BROWSER_EXECUTABLE_PATH .* is a directory, not an executable; point it at a Chrome or Chromium executable file/);
  });
});

test('a non-executable AK_BROWSER_EXECUTABLE_PATH stops discovery with a warning naming it', { skip: process.platform === 'win32' && 'POSIX execute permission only' }, () => {
  withCache([
    'shared/chrome',
    'chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ], (root) => {
    chmodSync(join(root, 'shared/chrome'), 0o644);
    const env = { AK_BROWSER_EXECUTABLE_PATH: join(root, 'shared/chrome'), PLAYWRIGHT_BROWSERS_PATH: root };
    const found = findBrowser({ env, platform: 'darwin', arch: 'arm64', home: root });
    assert.equal(found.path, null);
    assert.equal(found.source, 'AK_BROWSER_EXECUTABLE_PATH');
    assert.match(found.warning, /AK_BROWSER_EXECUTABLE_PATH .* is not executable; point it at a Chrome or Chromium executable file/);
  });
});

test('an unusable AK_BROWSER_EXECUTABLE_PATH exits 2 before creating a profile or launching a browser', () => {
  const fixtures = [['directory', (root) => { mkdirSync(join(root, 'Browser.app')); return join(root, 'Browser.app'); }]];
  if (process.platform !== 'win32') {
    fixtures.push(['non-executable file', (root) => { const f = join(root, 'chrome'); writeFileSync(f, ''); chmodSync(f, 0o644); return f; }]);
  }
  for (const [label, make] of fixtures) {
    const root = mkdtempSync(join(tmpdir(), 'render-check-cli-'));
    try {
      const tmp = join(root, 'tmp');
      mkdirSync(tmp);
      const env = { ...process.env, AK_BROWSER_EXECUTABLE_PATH: make(root), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
      delete env.CHROME_PATH;
      const res = spawnSync(process.execPath, [script, join(here, 'fixtures', 'clean.html'), '--out', join(root, 'out')], { env, encoding: 'utf8', timeout: 30000 });
      assert.equal(res.status, 2, `${label}: ${res.stdout}${res.stderr}`);
      assert.match(res.stderr, /AK_BROWSER_EXECUTABLE_PATH .*; point it at a Chrome or Chromium executable file/, label);
      assert.doesNotMatch(res.stderr, /EACCES|spawn/, label);
      assert.deepEqual(readdirSync(tmp), [], `${label}: no temporary profile is left behind`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('headless shell discovery is macOS only', () => {
  withCache(['chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'], (root) => {
    const found = findBrowser({ env: { PLAYWRIGHT_BROWSERS_PATH: root }, platform: 'linux', arch: 'arm64', home: root });
    assert.notEqual(found.source, 'Playwright Chromium Headless Shell');
  });
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a browser that never exposes DevTools is stopped before launch rejects', { skip: process.platform === 'win32' && 'POSIX shell fixture' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'render-check-launch-'));
  try {
    const fake = join(root, 'fake browser');
    const pidFile = join(root, 'pid');
    writeFileSync(fake, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 300\n`);
    chmodSync(fake, 0o755);
    const pending = launch(fake, join(root, 'profile'), { timeoutMs: 1500 });
    await assert.rejects(pending, (e) => {
      assert.match(e.message, /did not expose a DevTools endpoint within 1\.5s/);
      return true;
    });
    // launch keeps the handle private on failure, so the fake browser records its own pid.
    assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, 'no fake browser is left running after the timeout');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a browser that never exposes DevTools exits 2 and leaves no profile, also when a wrapper leaves a child running', { skip: process.platform === 'win32' && 'POSIX shell fixture' }, () => {
  // The wrapper keeps the browser as its child, which holds the stderr pipe after the wrapper is gone.
  const child = 'sleep 30 &\necho $! > "$CHILD_PID_FILE"';
  const timedOut = /did not expose a DevTools endpoint within 1\.5s/;
  for (const [label, run, message] of [
    ['browser', 'exec sleep 300', timedOut],
    ['waiting wrapper', `${child}\nwait`, timedOut],
    ['exiting wrapper', child, /browser exited early/],
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'render-check-timeout-'));
    const pidFile = join(root, 'pid');
    const childPidFile = join(root, 'child-pid');
    try {
      const tmp = join(root, 'tmp');
      mkdirSync(tmp);
      const fake = join(root, 'fake browser');
      writeFileSync(fake, `#!/bin/sh\necho $$ > '${pidFile}'\n${run}\n`);
      chmodSync(fake, 0o755);
      const env = { ...process.env, CHROME_PATH: fake, CHILD_PID_FILE: childPidFile, AK_RENDER_CHECK_LAUNCH_TIMEOUT_MS: '1500', TMPDIR: tmp, TEMP: tmp, TMP: tmp };
      const res = spawnSync(process.execPath, [script, join(here, 'fixtures', 'clean.html'), '--out', join(root, 'out')], { env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
      assert.equal(res.status, 2, `${label}: ${res.stdout}${res.stderr}`);
      assert.match(res.stderr, message, label);
      assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, `${label}: the spawned process is stopped`);
      assert.deepEqual(readdirSync(tmp), [], `${label}: no temporary profile is left behind`);
    } finally {
      try { process.kill(Number(readFileSync(childPidFile, 'utf8'))); } catch { /* no wrapper child */ }
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('stopBrowser escalates to SIGKILL when the browser ignores SIGTERM', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const proc = spawn('/bin/sh', ['-c', "trap '' TERM; echo ready; while :; do sleep 0.1; done"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => proc.stdout.once('data', r));
  await stopBrowser(proc, { graceMs: 200 });
  assert.equal(proc.signalCode, 'SIGKILL');
  assert.equal(alive(proc.pid), false);
});

test('stopBrowser returns at once for a browser that already exited', async () => {
  const proc = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((r) => proc.once('exit', r));
  const t0 = Date.now();
  await stopBrowser(proc, { graceMs: 5000 });
  assert.ok(Date.now() - t0 < 1000);
});
