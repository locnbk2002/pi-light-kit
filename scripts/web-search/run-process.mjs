// Runs one program with a hard time limit and bounded output, and ends what it leaves behind.
import { spawn, spawnSync } from 'node:child_process';

const GRACE_MS = 2000; // for every process, so that Codex can finish writing a renewed sign-in
const CLOSE_AFTER_MS = 500; // for output that is still on its way
const LOOK_AGAIN_MS = 50;

/** pid -> { parent, started } of all processes. The start time tells a reused pid from the original. */
function processTable() {
  const { stdout } = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], { encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
  const table = new Map();
  for (const line of (stdout || '').split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) table.set(Number(match[1]), { parent: Number(match[2]), started: match[3] });
  }
  return table;
}

/** pid -> start time of everything below `root`, also what left its process group. */
function descendants(root) {
  const table = processTable();
  const found = new Map();
  let parents = new Set([root]);
  while (parents.size) {
    const next = new Set();
    for (const [pid, info] of table) if (parents.has(info.parent) && !found.has(pid)) { found.set(pid, info.started); next.add(pid); }
    parents = next;
  }
  return found;
}

function send(pid, signal) {
  try { process.kill(pid, signal); } catch { /* already gone */ }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks the process group of `leader` and the `others` to end, waits until all are gone, and kills those that stay. */
async function endAll(leader, others) {
  const targets = [-leader, ...others.keys()];
  for (const target of targets) send(target, 'SIGTERM');
  const until = performance.now() + GRACE_MS;
  while (targets.some(isAlive)) {
    if (performance.now() >= until) {
      send(-leader, 'SIGKILL');
      const table = others.size ? processTable() : new Map();
      for (const [pid, started] of others) if (table.get(pid)?.started === started) send(pid, 'SIGKILL');
      return;
    }
    await pause(LOOK_AGAIN_MS);
  }
}

/**
 * @param {string[]} command program and arguments
 * @param {object} options cwd, env, input, timeoutMs (none left: nothing starts), maxOutputBytes (stdout; more stops the program), maxErrorBytes
 *   (stderr; only the end is kept), signal (AbortSignal), onLine (each whole stdout line; a returned word stops the
 *   program)
 * @returns {Promise<{ status: number|null, stdout: string, unfinishedLine: string, stderr: string, stopped: string|null, spawnError?: Error }>}
 *   `stopped` is 'timeout', 'too_much_output', 'cancelled', the word from onLine, or null. When the program was
 *   stopped, all its descendants are ended. After a normal end only those still in its process group are.
 */
export function runProcess(command, { cwd, env, input = '', timeoutMs, maxOutputBytes, maxErrorBytes = 64 * 1024, signal, onLine }) {
  const notStarted = signal?.aborted ? 'cancelled' : timeoutMs <= 0 ? 'timeout' : null;
  if (notStarted) return Promise.resolve({ status: null, stdout: '', unfinishedLine: '', stderr: '', stopped: notStarted });
  return new Promise((resolve) => {
    // Its own process group, so that one signal reaches the children too.
    const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const decoder = new TextDecoder();
    const out = [];
    let outBytes = 0;
    let err = Buffer.alloc(0);
    let line = '';
    let stopped = null;
    let status = null;
    let ending = false; // ended or being ended
    let isClosed = false; // all output has arrived
    let closeTimer = null;

    const finish = (extra = {}) => {
      clearTimeout(timer);
      clearTimeout(closeTimer);
      signal?.removeEventListener('abort', cancel);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), unfinishedLine: line, stderr: err.toString('utf8'), stopped, ...extra });
    };
    const end = async (others = new Map()) => {
      if (ending) return;
      ending = true;
      await endAll(child.pid, others);
      if (isClosed) finish(); else closeTimer = setTimeout(() => finish(), CLOSE_AFTER_MS);
    };
    const stop = (reason) => {
      if (stopped || !child.pid) return;
      stopped = reason;
      if (!ending) end(descendants(child.pid));
    };
    // Once the program has ended by itself, these two change nothing. What its last output says still counts.
    const cancel = () => { if (!ending) stop('cancelled'); };
    const timer = setTimeout(() => { if (!ending) stop('timeout'); }, timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });

    child.on('error', (spawnError) => { if (!child.pid) finish({ spawnError }); });
    child.on('exit', (code) => {
      status = code;
      end();
    });
    child.on('close', () => {
      isClosed = true;
      if (closeTimer) finish();
    });
    child.stdin.on('error', () => { /* the program ended without reading its input */ });
    child.stdin.end(input);
    child.stderr.on('data', (chunk) => { err = Buffer.concat([err, chunk]).subarray(-maxErrorBytes); });
    child.stdout.on('data', (chunk) => {
      if (stopped) return;
      outBytes += chunk.length;
      if (outBytes > maxOutputBytes) return stop('too_much_output');
      out.push(chunk);
      const lines = (line + decoder.decode(chunk, { stream: true })).split('\n');
      line = lines.pop();
      for (const whole of lines) {
        const reason = onLine?.(whole);
        if (reason) return stop(reason);
      }
    });
  });
}
