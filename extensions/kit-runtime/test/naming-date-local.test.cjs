'use strict';
// Plan and report names carry the local time the session context shows, so an
// early-morning plan east of UTC is not named after the day before.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const UTILS = path.join(__dirname, '..', 'hooks', 'lib', 'kit-config-utils.cjs');

test('the naming date is local time', () => {
  // A child process, so the time zone is set before any date is read.
  const script = `
    process.env.TZ = 'Asia/Saigon';
    const now = Date.parse('2026-12-28T20:00:00Z');
    global.Date = class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } };
    const { resolveNamingPattern } = require(${JSON.stringify(UTILS)});
    process.stdout.write(resolveNamingPattern({ dateFormat: 'YYMMDD-HHmm', namingFormat: '{date}-{slug}' }, ''));`;
  const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(run.stdout, '261229-0300-{slug}', run.stderr);
});
