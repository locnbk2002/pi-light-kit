// Run: node --test scripts/tests/render-check.test.mjs
// Needs Node 22+ and a local Chrome, Edge or Chromium.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser } from '../render-check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'render-check.mjs');
const skip = !findBrowser().path || typeof WebSocket === 'undefined' ? 'Needs Node 22+ and Chromium' : false;
let base;
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  switch (req.url) {
    case '/start':
      res.writeHead(302, { location: '/clean.html' });
      break;
    case '/gate':
      res.writeHead(302, { location: '/login?token=masked' });
      break;
    case '/error':
      res.writeHead(503);
      return res.end('<title>Clean fixture</title><main>Temporarily unavailable</main>');
    case '/blocked':
      return res.end('<div class="interstitial-wrapper" id="main-frame-error">This page is blocked</div>');
    case '/child-error':
      return res.end('<main>Directory</main><iframe src="/error"></iframe>');
    case '/mixed':
      return res.end(`<title>Directory</title><main>Home</main>
        <iframe src="/clean.html"></iframe>
        <script>if (innerWidth > 700) document.querySelector('main').id = 'ready'</script>`);
    case '/clean.html':
    case '/defects.html':
      return res.end(readFileSync(join(here, 'fixtures', req.url.slice(1))));
    default:
      return res.end('<title>Sign in</title>');
  }
  res.end();
});
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());

async function run(path, viewports = '1440x900', ...flags) {
  const out = mkdtempSync(join(tmpdir(), 'render-check-test-'));
  try {
    const url = path.startsWith('/') ? base + path : path;
    const args = [script, url, '--out', out, '--viewports', viewports, ...flags];
    const res = await new Promise((resolve) => {
      execFile(process.execPath, args, { timeout: 90000 }, (err, stdout, stderr) => {
        resolve({ status: err ? err.code : 0, stdout, stderr });
      });
    });
    const report = JSON.parse(readFileSync(join(out, 'render-report.json'), 'utf8'));
    const shots = report.map((r) => existsSync(join(out, r.viewport + '.png')));
    return { res, report, shots };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test('clean page reports no errors and writes a screenshot', { skip }, async () => {
  const probe = await run('/clean.html');
  assert.equal(probe.res.status, 0, probe.res.stdout + probe.res.stderr);
  assert.deepEqual(probe.report[0].findings.filter((f) => f.severity === 'error'), []);
  assert.deepEqual(probe.shots, [true]);
});

test('seeded defects are reported by type', { skip }, async () => {
  const { res, report } = await run('/defects.html', '1440x900,375x812');
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const types = (vp) => new Set(report.find((r) => r.viewport === vp).findings.map((f) => f.type));
  const desktop = types('1440x900');
  for (const t of ['main-narrow', 'empty-grid-item', 'low-contrast', 'touching-text', 'closed-dialog-visible', 'runtime-error']) {
    assert.ok(desktop.has(t), `desktop should report ${t}; got ${[...desktop].join(', ')}`);
  }
  const mobile = types('375x812');
  for (const t of ['horizontal-overflow', 'small-touch-target']) {
    assert.ok(mobile.has(t), `mobile should report ${t}; got ${[...mobile].join(', ')}`);
  }
});

test('an intended redirect can be verified by the destination and page markers', { skip }, async () => {
  const { res, report } = await run('/start', '768x1024', '--expect-url', base + '/clean.html',
    '--expect-title', 'Clean fixture', '--expect-selector', 'main .row');
  assert.equal(res.status, 0, res.stdout);
  assert.equal(report[0].finalUrl, base + '/clean.html');
  assert.equal(report[0].httpStatus, 200);
  assert.equal(report[0].verified, true);
});

test('a child error cannot replace the main response status', { skip }, async () => {
  const { report } = await run('/child-error');
  assert.equal(report[0].verified, true);
  assert.equal(report[0].httpStatus, 200);
});

test('unverified documents never earn layout scores or screenshots', { skip }, async () => {
  for (const [path, reason, ...flags] of [
    ['file:///missing-render-check-test.html', /net::ERR_/],
    ['/blocked', /Browser error page/],
    ['/error', /HTTP 503/, '--expect-title', 'Clean fixture'],
    ['/gate', /Unexpected destination/],
    ['/start', /Unexpected destination/, '--expect-url', base + '/other', '--expect-title', 'Clean fixture'],
    ['/mixed', /title/, '--expect-title', 'Clean fixture'],
    ['/clean.html', /selector/, '--expect-selector', '[]'],
  ]) {
    const { res, report, shots } = await run(path, '375x812', ...flags);
    assert.equal(res.status, 2, res.stdout);
    assert.match(res.stdout, /UNVERIFIED/);
    assert.doesNotMatch(res.stdout + JSON.stringify(report), /token=masked/);
    assert.equal(report[0].verified, false);
    assert.deepEqual(report[0].outline, []);
    assert.deepEqual(shots, [false]);
    assert.equal(report[0].findings[0].type, 'unverified-target');
    assert.match(report[0].findings[0].message, reason);
  }
});

test('each viewport checks its own main frame, even after another failed', { skip }, async () => {
  const { res, report, shots } = await run('/mixed', '375x812,768x1024', '--expect-selector', '#ready');
  assert.equal(res.status, 2, res.stdout);
  assert.deepEqual(shots, [false, true]);
  assert.deepEqual(report.map(r => r.verified), [false, true]);
  assert.equal(report[1].finalUrl, base + '/mixed');
});
