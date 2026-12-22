#!/usr/bin/env node
/**
 * Host Pressure Reminder Hook
 *
 * Reminds the agent to pace heavy commands (builds, tests, preflights,
 * installs) while the machine is under CPU, memory, or free-space pressure.
 * Samples the machine itself (statfs, load average, /proc/meminfo) against the
 * `hostPressure` thresholds of the kit config (`$PI_KIT_HOME/.pikit.json`,
 * default ~/.pi/agent/pi-light-kit). No external watcher or CLI is needed.
 * Never blocks the turn, never touches the network, always exits 0.
 */

'use strict';
// Under Grok Build, skip this Claude-compat copy when the Grok-native copy runs.
try { require('./lib/grok-compat-duplicate-guard.cjs').exitIfGrokClaudeCompatDuplicate(__filename); } catch (_) { /* guard unavailable: run the hook */ }

const fs = require('fs');
const { execFileSync } = require('child_process');
const os = require('os');
const path = require('path');

const HOOK_NAME = 'host-pressure-reminder';
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const GB = 1024 ** 3;

// Only these verdicts produce a reminder; go stays silent.
const SEVERITY = Object.freeze({ throttle: 1, clean: 2, hold: 3 });

const DEFAULT_SETTINGS = Object.freeze({
  minFreeGb: 25,
  paths: [],
  cpuThrottlePct: 100,
  cpuHoldPct: 200,
  memoryThrottlePct: 85,
  memoryHoldPct: 95
});

/** Kit settings merged over defaults; anything but a finite non-negative number falls back. */
function resolveSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  for (const key of ['minFreeGb', 'cpuThrottlePct', 'cpuHoldPct', 'memoryThrottlePct', 'memoryHoldPct']) {
    const value = src[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  out.paths = Array.isArray(src.paths)
    ? src.paths.filter((p) => typeof p === 'string' && path.isAbsolute(p.trim())).map((p) => p.trim())
    : [];
  return out;
}

/** Nearest ancestor of dir holding a `.git` entry (repo or worktree root). */
function findWorktreeRoot(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  let current = path.resolve(dir);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      fs.statSync(path.join(current, '.git'));
      return current;
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** Free GB per distinct volume of the given paths; unreadable paths are skipped. */
function sampleFreeSpace(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    try {
      const dev = fs.statSync(p).dev;
      if (seen.has(dev)) continue;
      seen.add(dev);
      const s = fs.statfsSync(p);
      out.push({ path: p, free_gb: (Number(s.bavail) * Number(s.bsize)) / GB });
    } catch {}
  }
  return out;
}

/** macOS kernel's own available-memory percentage (0-100), or null. */
function readDarwinMemoryLevel() {
  try {
    const out = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], {
      encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore']
    });
    return Number(out.trim());
  } catch {
    return null;
  }
}

/**
 * Memory in use, excluding reclaimable cache where the OS reports it.
 * macOS keeps free pages near zero (file cache, compressor), so os.freemem()
 * reads ~95%+ there even when the kernel reports normal pressure; use the
 * kernel's kern.memorystatus_level instead.
 */
function sampleMemoryUsedPct(readFile = fs.readFileSync, platform = process.platform, readDarwinLevel = readDarwinMemoryLevel) {
  try {
    const text = readFile('/proc/meminfo', 'utf8');
    const total = Number((/^MemTotal:\s+(\d+)/m.exec(text) || [])[1]);
    const avail = Number((/^MemAvailable:\s+(\d+)/m.exec(text) || [])[1]);
    if (total > 0 && Number.isFinite(avail)) return ((total - avail) / total) * 100;
  } catch {}
  if (platform === 'darwin') {
    const level = readDarwinLevel();
    if (Number.isFinite(level) && level >= 0 && level <= 100) return 100 - level;
  }
  const total = os.totalmem();
  return total > 0 ? ((total - os.freemem()) / total) * 100 : null;
}

/**
 * 1-minute load average per core in percent; null where the OS has none
 * (Windows). The load average is machine-wide, so it is divided by the
 * machine's core count, not the cores this process's affinity allows.
 */
function sampleCpuLoadPct(osApi = os, platform = process.platform) {
  const cores = osApi.cpus().length || 1;
  const load = osApi.loadavg()[0];
  return platform === 'win32' || !Number.isFinite(load) ? null : (load / cores) * 100;
}

function sampleHost(cwd, settings) {
  const root = findWorktreeRoot(cwd) || cwd;
  return {
    space: sampleFreeSpace([root, ...settings.paths].filter(Boolean)),
    cpu_pct: sampleCpuLoadPct(),
    memory_pct: sampleMemoryUsedPct()
  };
}

/** Worst verdict for a sample, with the reasons behind it. */
function judge(sample, settings) {
  const reasons = [];
  let verdict = 'go';
  const raise = (v, reason) => {
    reasons.push(reason);
    if ((SEVERITY[v] || 0) > (SEVERITY[verdict] || 0)) verdict = v;
  };
  const cpu = sample.cpu_pct;
  if (Number.isFinite(cpu)) {
    if (cpu >= settings.cpuHoldPct) raise('hold', `CPU load ${Math.round(cpu)}% per core`);
    else if (cpu >= settings.cpuThrottlePct) raise('throttle', `CPU load ${Math.round(cpu)}% per core`);
  }
  const mem = sample.memory_pct;
  if (Number.isFinite(mem)) {
    if (mem >= settings.memoryHoldPct) raise('hold', `memory ${Math.round(mem)}%`);
    else if (mem >= settings.memoryThrottlePct) raise('throttle', `memory ${Math.round(mem)}%`);
  }
  for (const entry of sample.space || []) {
    if (entry.free_gb < settings.minFreeGb) raise('clean', `${entry.path} ${Math.round(entry.free_gb)} GB free`);
  }
  return { verdict, reasons };
}

const STATE_FILE_RE = /^pi-kit-host-pressure-.+\.json$/;
const STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STATE_PRUNE_LIMIT = 50;

/** Removes other sessions' state files older than a day; inspects at most 50. */
function pruneSessionStates(tmpDir, keep, now) {
  let names;
  try {
    names = fs.readdirSync(tmpDir);
  } catch {
    return;
  }
  let seen = 0;
  for (const name of names) {
    if (!STATE_FILE_RE.test(name)) continue;
    if (++seen > STATE_PRUNE_LIMIT) break;
    const file = path.join(tmpDir, name);
    if (file === keep) continue;
    try {
      if (now - fs.statSync(file).mtimeMs > STATE_MAX_AGE_MS) fs.unlinkSync(file);
    } catch {}
  }
}

function sessionStateFile(tmpDir, sessionId) {
  const key = String(sessionId || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
  return path.join(tmpDir, `pi-kit-host-pressure-${key}.json`);
}

function readState(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4096) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function shouldRemind(state, verdict, now) {
  if (!state || typeof state.verdict !== 'string' || !Number.isFinite(state.at)) return true;
  if ((SEVERITY[verdict] || 0) > (SEVERITY[state.verdict] || 0)) return true;
  return now - state.at >= DEDUPE_WINDOW_MS;
}

// Advisory only: the hook never infers approval. Both paths are stated every time
// so a user-approved cleanup is not overridden by the unprompted default.
const CLEANUP_GUIDANCE = ' Unprompted, free space only by removing caches this session created;'
  + ' a request for an assessment or proposal is not approval.'
  + ' If the user explicitly approved a specific cache cleanup, clean only that approved subset within'
  + ' its paths and retention rules: recheck each target right before deleting; skip anything live,'
  + ' changed, ambiguously owned or outside the approved root (symlink targets included); never widen'
  + ' scope to reach a byte target; personal files, backups, worktrees, credentials, databases and Docker'
  + ' volumes are never caches; do not stop other jobs; report measured space reclaimed apart from estimates.';

function buildReminder(verdict, reasons) {
  const head = `Machine pressure: ${verdict}${reasons.length ? ` (${reasons.join('; ')})` : ''}.`;
  const advice = verdict === 'throttle'
    ? 'Avoid running several builds/tests/preflights or installs at once; run heavy commands one at a time.'
    : 'Do not start new builds/tests/preflights or installs now; queue them and prefer read-only work meanwhile.';
  const cleanup = verdict === 'clean' || reasons.some((r) => r.endsWith(' GB free'))
    ? CLEANUP_GUIDANCE
    : '';
  return `${head} ${advice}${cleanup} Keep the full task scope; this only paces heavy commands.`;
}

function getEventName(input) {
  if (typeof input.hook_event_name === 'string' && input.hook_event_name) return input.hook_event_name;
  return typeof input.prompt === 'string' ? 'UserPromptSubmit' : 'PostToolUse';
}

function defaultLoadConfig(cwd) {
  try {
    const { loadConfig } = require('./lib/kit-config-utils.cjs');
    return loadConfig({ cwd, includeProject: false, includeAssertions: false, includeLocale: false }) || {};
  } catch {
    return {};
  }
}

/**
 * Core with injectable dependencies for tests. Returns the JSON object the
 * hook prints.
 */
function runHostPressureReminder(input = {}, deps = {}) {
  const now = deps.now ?? Date.now();
  const tmpDir = deps.tmpDir || os.tmpdir();
  const cwd = input.cwd || deps.cwd || process.cwd();
  const silent = { continue: true };

  const config = (deps.loadConfig || defaultLoadConfig)(cwd);
  if (config.hooks && config.hooks[HOOK_NAME] === false) return silent;

  const settings = resolveSettings(config.hostPressure);
  const sample = (deps.sample || sampleHost)(cwd, settings);
  const { verdict, reasons } = judge(sample, settings);
  if (!SEVERITY[verdict]) return silent;

  const stateFile = sessionStateFile(tmpDir, input.session_id);
  if (!shouldRemind(readState(stateFile), verdict, now)) return silent;
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ verdict, at: now }));
  } catch {}
  pruneSessionStates(tmpDir, stateFile, now);
  return {
    continue: true,
    hookSpecificOutput: { hookEventName: getEventName(input), additionalContext: buildReminder(verdict, reasons) }
  };
}

function loadLogger() {
  try {
    return require('./lib/hook-logger.cjs');
  } catch {
    return null;
  }
}

if (require.main === module) {
  let output = { continue: true };
  const logger = loadLogger();
  let timer = null;
  try {
    timer = logger && logger.createHookTimer ? logger.createHookTimer(HOOK_NAME) : null;
  } catch {}
  try {
    let raw = '';
    try {
      raw = fs.readFileSync(0, 'utf-8');
    } catch {}
    let input = {};
    try {
      input = JSON.parse(raw || '{}') || {};
    } catch {}
    output = runHostPressureReminder(input);
    try {
      if (timer) {
        timer.end({ event: getEventName(input), status: output.hookSpecificOutput ? 'ok' : 'skip', exit: 0 });
      }
    } catch {}
  } catch (error) {
    output = { continue: true };
    try {
      if (logger && logger.logHookCrash) logger.logHookCrash(HOOK_NAME, error);
    } catch {}
  }
  console.log(JSON.stringify(output));
  process.exit(0);
}

module.exports = {
  DEFAULT_SETTINGS,
  runHostPressureReminder,
  resolveSettings,
  judge,
  buildReminder,
  CLEANUP_GUIDANCE,
  sampleFreeSpace,
  sampleMemoryUsedPct,
  sampleCpuLoadPct,
  findWorktreeRoot,
  shouldRemind
};
