// One line in the kit's log for a call that ran because a person had allowed it for the whole session. The log is the
// guards' (extensions/kit-runtime/hooks/lib/hook-logger.cjs), in their form; they also keep it short.
import { appendFile, mkdir } from 'node:fs/promises';

export async function logEarlierYes(home: string, tool: string): Promise<void> {
  const folder = `${home}/.pi/agent/pi-light-kit/logs`;
  const entry = {
    ts: new Date().toISOString(), hook: 'session-approval', event: 'PreToolUse', tool, target: '', note: 'ran because of an earlier yes in this session',
    dur: 0, status: 'ok', exit: 0, error: '',
  };
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await appendFile(`${folder}/hook-log.jsonl`, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // As with the guards, a log that cannot be written stops no call. The result of the call says the same.
  }
}
