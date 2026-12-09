'use strict';
// host-pressure-reminder samples the machine itself against the kit's
// hostPressure settings; it needs no external watcher or CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'hooks', 'host-pressure-reminder.cjs');
const {
  DEFAULT_SETTINGS, runHostPressureReminder, resolveSettings, judge, sampleFreeSpace, sampleMemoryUsedPct, sampleCpuLoadPct
} = require(HOOK);

const calm = { space: [{ path: '/p', free_gb: 500 }], cpu_pct: 10, memory_pct: 30 };

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-pressure-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('settings fall back to defaults for missing or invalid values', () => {
  assert.deepEqual(resolveSettings(undefined), { ...DEFAULT_SETTINGS, paths: [] });
  const s = resolveSettings({ minFreeGb: 5, cpuHoldPct: -1, memoryThrottlePct: 'x', paths: ['/data', 'rel', 3] });
  assert.equal(s.minFreeGb, 5);
  assert.equal(s.cpuHoldPct, DEFAULT_SETTINGS.cpuHoldPct);
  assert.equal(s.memoryThrottlePct, DEFAULT_SETTINGS.memoryThrottlePct);
  assert.deepEqual(s.paths, ['/data']);
  for (const bad of [false, true, [], [0], '   ', '50', null, NaN, Infinity]) {
    assert.equal(resolveSettings({ cpuHoldPct: bad }).cpuHoldPct, DEFAULT_SETTINGS.cpuHoldPct, String(bad));
    assert.equal(resolveSettings({ minFreeGb: bad }).minFreeGb, DEFAULT_SETTINGS.minFreeGb, String(bad));
  }
  assert.equal(resolveSettings({ minFreeGb: 0 }).minFreeGb, 0);
});

test('CPU load is normalized by the machine core count, not process affinity', () => {
  const sixteenCores = { cpus: () => new Array(16).fill({}), loadavg: () => [4, 0, 0], availableParallelism: () => 1 };
  assert.equal(sampleCpuLoadPct(sixteenCores, 'linux'), 25);
  assert.equal(sampleCpuLoadPct(sixteenCores, 'win32'), null);
});

test('judge picks the worst verdict and names the reasons', () => {
  const s = resolveSettings({});
  assert.equal(judge(calm, s).verdict, 'go');
  assert.equal(judge({ ...calm, memory_pct: 90 }, s).verdict, 'throttle');
  assert.equal(judge({ ...calm, cpu_pct: 250 }, s).verdict, 'hold');
  const low = judge({ ...calm, memory_pct: 90, space: [{ path: '/p', free_gb: 3 }] }, s);
  assert.equal(low.verdict, 'clean');
  assert.deepEqual(low.reasons, ['memory 90%', '/p 3 GB free']);
  assert.equal(judge({ ...calm, cpu_pct: null, memory_pct: null }, s).verdict, 'go');
});

test('kit settings drive the verdict and the hook toggle', () => withTmp((tmpDir) => {
  const sample = () => ({ ...calm, space: [{ path: '/p', free_gb: 20 }] });
  const quiet = runHostPressureReminder({ session_id: 'a' }, { tmpDir, sample, loadConfig: () => ({ hostPressure: { minFreeGb: 10 } }) });
  assert.deepEqual(quiet, { continue: true });
  const loud = runHostPressureReminder({ session_id: 'b', prompt: 'x' }, { tmpDir, sample, loadConfig: () => ({}) });
  assert.equal(loud.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(loud.hookSpecificOutput.additionalContext, /^Machine pressure: clean \(\/p 20 GB free\)/);
  assert.doesNotMatch(loud.hookSpecificOutput.additionalContext, /\bak\b/);
  const off = runHostPressureReminder({ session_id: 'c' }, { tmpDir, sample, loadConfig: () => ({ hooks: { 'host-pressure-reminder': false } }) });
  assert.deepEqual(off, { continue: true });
}));

test('a reminder repeats only after the dedupe window or on a worse verdict', () => withTmp((tmpDir) => {
  let sampleValue = { ...calm, memory_pct: 90 };
  const deps = (now) => ({ tmpDir, now, sample: () => sampleValue, loadConfig: () => ({}) });
  assert.ok(runHostPressureReminder({ session_id: 's' }, deps(0)).hookSpecificOutput);
  assert.equal(runHostPressureReminder({ session_id: 's' }, deps(60_000)).hookSpecificOutput, undefined);
  sampleValue = { ...calm, memory_pct: 99 };
  assert.match(runHostPressureReminder({ session_id: 's' }, deps(61_000)).hookSpecificOutput.additionalContext, /hold/);
  assert.ok(runHostPressureReminder({ session_id: 's' }, deps(61_000 + 5 * 60_000)).hookSpecificOutput);
}));

test('samplers read real values', () => {
  const [entry] = sampleFreeSpace([os.tmpdir(), os.tmpdir()].concat('/definitely/missing/path'));
  assert.ok(entry && entry.free_gb >= 0);
  assert.equal(sampleFreeSpace([os.tmpdir(), os.tmpdir()]).length, 1);
  const meminfo = 'MemTotal:       1000 kB\nMemFree:  100 kB\nMemAvailable:    250 kB\n';
  assert.equal(sampleMemoryUsedPct(() => meminfo), 75);
});

test('macOS memory uses the kernel memorystatus level, not free pages', () => {
  const noMeminfo = () => { throw new Error('ENOENT'); };
  assert.equal(sampleMemoryUsedPct(noMeminfo, 'darwin', () => 64), 36);
  // Unreadable or out-of-range level falls back to os.freemem().
  const fallback = sampleMemoryUsedPct(noMeminfo, 'darwin', () => null);
  assert.ok(fallback >= 0 && fallback <= 100);
  assert.ok(Number.isFinite(sampleMemoryUsedPct(noMeminfo, 'darwin', () => 250)));
  if (process.platform === 'darwin') {
    const live = sampleMemoryUsedPct();
    assert.ok(live >= 0 && live <= 100);
  }
});

test('the hook runs from PI_KIT_HOME settings without ak on PATH', () => withTmp((kitHome) => {
  fs.writeFileSync(path.join(kitHome, '.pikit.json'), JSON.stringify({ hostPressure: { minFreeGb: 1e9 } }));
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: `t${process.pid}`, cwd: kitHome }),
    env: { PATH: path.dirname(process.execPath), HOME: kitHome, PI_KIT_HOME: kitHome, TMPDIR: kitHome },
    encoding: 'utf8'
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.match(out.hookSpecificOutput.additionalContext, /Machine pressure: clean/);
}));
