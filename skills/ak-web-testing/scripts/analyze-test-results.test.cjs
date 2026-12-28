const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('Playwright suites preserve failed-only and flaky-only results', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-playwright-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'report.json');
  const statuses = ['unexpected', 'flaky'];
  fs.writeFileSync(file, JSON.stringify({
    suites: statuses.map(status => ({ title: status, specs: [{ tests: [{ status }] }] })),
  }));
  const json = execFileSync(process.execPath, [
    path.join(__dirname, 'analyze-test-results.js'), '--playwright', file, '--output', 'json',
  ]);
  const { suites, passed, failed, flaky } = JSON.parse(json);
  assert.deepEqual([passed, failed, flaky], [1, 1, 1]);
  assert.deepEqual(suites.map(suite => [suite.name, suite.passed, suite.failed]),
    [['unexpected', 0, 1], ['flaky', 1, 0]]);
});
