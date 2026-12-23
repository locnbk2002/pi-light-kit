// Run: node --test scripts/tests/render-check-browser.test.mjs
// Browser discovery only; launches nothing, so it runs on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser, findMacHeadlessShell } from '../render-check.mjs';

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
