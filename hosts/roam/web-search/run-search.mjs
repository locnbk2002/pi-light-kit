// One web search for the kit's tool in Pi Roam, as a process of its own. People use scripts/web-search/web-search.mjs.
//
// The first line of the input is the request as JSON. The input then stays open for as long as somebody waits for the
// answer: when it closes, because of a Stop or because the session's worker is gone, the search ends Codex gently.
// The output is one JSON object: { ok: true, text } or { ok: false, code, message }.
import { createInterface } from 'node:readline';
import { findCodex } from '../../../scripts/web-search/codex-command.mjs';
import { formatResult, searchWeb, WebSearchError } from '../../../scripts/web-search/search.mjs';

const stopping = new AbortController();
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => stopping.abort());
const lines = createInterface({ input: process.stdin });
lines.once('close', () => stopping.abort());
process.stdout.on('error', () => { /* nobody waits any more */ });

async function reply() {
  try {
    const { question, codex, home, timeoutSeconds } = JSON.parse(await new Promise((resolve) => lines.once('line', resolve)));
    // The lock folder is left out, so that this and the command for people never search at the same time.
    const result = await searchWeb(question, { codexPath: codex ?? findCodex(home), home, timeoutSeconds, signal: stopping.signal });
    return { ok: true, text: formatResult(result) };
  } catch (error) {
    if (error instanceof WebSearchError) return { ok: false, code: error.code, message: error.message };
    return { ok: false, code: 'failed', message: 'The search script itself failed.' };
  }
}

process.stdout.write(JSON.stringify(await reply()));
process.stdin.destroy();
