// Runs one program with a hard time limit and bounded output, and leaves none of its children behind.
import { spawn, spawnSync } from 'node:child_process';

const KILL_AFTER_MS = 2000; // lets Codex finish writing a renewed sign-in before it is killed
const CLOSE_AFTER_MS = 500;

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

/**
 * @param {string[]} command program and arguments
 * @param {object} options cwd, env, input, timeoutMs, maxOutputBytes (stdout; more stops the program), maxErrorBytes
 *   (stderr; only the end is kept), signal (AbortSignal), onLine (each stdout line; a returned word stops the program)
 * @returns {Promise<{ status: number|null, stdout: string, stderr: string, stopped: string|null, spawnError?: Error }>}
 *   `stopped` is 'timeout', 'too_much_output', 'cancelled', the word from onLine, or null.
 */
export function runProcess(command, { cwd, env, input = '', timeoutMs, maxOutputBytes, maxErrorBytes = 64 * 1024, signal, onLine }) {
  return new Promise((resolve) => {
    // Its own process group, so that one signal reaches the children too.
    const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let outBytes = 0;
    let err = Buffer.alloc(0);
    let line = '';
    let stopped = null;
    let settled = false;
    let status = null;
    let killTimer;
    let closeTimer;
    let escaped = new Map(); // children, also those that left the process group

    const decoder = new TextDecoder();
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      signal?.removeEventListener('abort', cancel);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: err.toString('utf8'), stopped, ...extra });
    };
    const killAll = () => {
      send(-child.pid, 'SIGKILL');
      if (!escaped.size) return;
      const table = processTable();
      for (const [pid, started] of escaped) if (table.get(pid)?.started === started) send(pid, 'SIGKILL');
    };
    const stop = (reason) => {
      if (stopped || settled || !child.pid) return;
      stopped = reason;
      escaped = descendants(child.pid);
      send(-child.pid, 'SIGTERM');
      for (const pid of escaped.keys()) send(pid, 'SIGTERM');
      killTimer = setTimeout(() => { killAll(); closeTimer = setTimeout(finish, CLOSE_AFTER_MS); }, KILL_AFTER_MS);
    };
    const cancel = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);

    child.on('error', (spawnError) => { if (!child.pid) finish({ spawnError }); });
    child.stdin.on('error', () => { /* the program ended without reading its input */ });
    child.stdin.end(input);
    child.stdout.on('data', (chunk) => {
      if (stopped) return;
      outBytes += chunk.length;
      if (outBytes > maxOutputBytes) return stop('too_much_output');
      out.push(chunk);
      if (!onLine) return;
      const lines = (line + decoder.decode(chunk, { stream: true })).split('\n');
      line = lines.pop();
      for (const full of lines) {
        const reason = onLine(full);
        if (reason) return stop(reason);
      }
    });
    child.stderr.on('data', (chunk) => { err = Buffer.concat([err, chunk]).subarray(-maxErrorBytes); });
    child.on('exit', (code) => {
      status = code;
      killAll(); // whatever it left running
      closeTimer = setTimeout(finish, CLOSE_AFTER_MS); // a child may still hold the output open
    });
    child.on('close', () => finish());
    if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
  });
}
