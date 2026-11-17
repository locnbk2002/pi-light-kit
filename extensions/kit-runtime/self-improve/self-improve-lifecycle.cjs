#!/usr/bin/env node
'use strict';

/**
 * The self-improve work a session start or end asks for, run as its own short
 * process so that reading a transcript, screening and waiting for the store
 * lock never happen on the session's own thread.
 *
 * The job comes as JSON in PI_KIT_SELF_IMPROVE_JOB:
 *   { "mode": "record", "file", "sessionId", "cwd", "sessionKind" }
 *   { "mode": "nudge", "cwd" }   -> prints { "line": "..." } or {}
 * It always exits 0 and prints nothing else: every failure is an ordinary state.
 */

const JOB_VARIABLE = 'PI_KIT_SELF_IMPROVE_JOB';
const MAX_JOB_BYTES = 16 * 1024;

function main() {
  const environment = { ...process.env };
  const raw = environment[JOB_VARIABLE];
  delete environment[JOB_VARIABLE];
  if (typeof raw !== 'string' || !raw || raw.length > MAX_JOB_BYTES) return;
  const job = JSON.parse(raw);
  if (!job || typeof job !== 'object' || Array.isArray(job) || typeof job.cwd !== 'string') return;
  const screening = require('./self-improve-screening.cjs');
  if (job.mode === 'record') {
    screening.recordSessionFile({
      file: job.file, sessionId: job.sessionId, cwd: job.cwd, sessionKind: job.sessionKind, env: environment,
    });
  } else if (job.mode === 'nudge') {
    const nudge = screening.claimNudge({ cwd: job.cwd, env: environment });
    process.stdout.write(`${JSON.stringify(nudge ? { line: nudge.line } : {})}\n`);
  }
}

try {
  main();
} catch {
  // Optional work: nothing to report.
}
process.exitCode = 0;
