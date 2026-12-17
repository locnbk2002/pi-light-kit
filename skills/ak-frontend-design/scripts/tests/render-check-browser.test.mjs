// Run: node --test scripts/tests/render-check-browser.test.mjs
// Browser discovery only; launches nothing, so it runs on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findBrowser, findMacHeadlessShell } from '../render-check.mjs';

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

test('headless shell discovery is macOS only', () => {
  withCache(['chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'], (root) => {
    const found = findBrowser({ env: { PLAYWRIGHT_BROWSERS_PATH: root }, platform: 'linux', arch: 'arm64', home: root });
    assert.notEqual(found.source, 'Playwright Chromium Headless Shell');
  });
});
