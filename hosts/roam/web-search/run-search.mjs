// One web search for the kit's tool in Pi Roam, as a process of its own. People use scripts/web-search/web-search.mjs.
//
// The first line of the input is the request as JSON. The input then stays open for as long as somebody waits for the
// answer: when it closes, because of a Stop or because the session's worker is gone, the search ends Codex gently.
// The output is one JSON object: { ok: true, text } or { ok: false, code, message }.
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { findCodex, pinProgram, placesBehind } from '../../../scripts/web-search/codex-command.mjs';
import { formatResult, searchWeb, WebSearchError } from '../../../scripts/web-search/search.mjs';

const stopping = new AbortController();
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => stopping.abort());
const lines = createInterface({ input: process.stdin });
lines.once('close', () => stopping.abort());
process.stdout.on('error', () => { /* nobody waits any more */ });

const fold = (path) => path.normalize('NFC').toLowerCase(); // on macOS other letter cases name the same file
const isIn = (place, folder) => fold(`${place}/`).startsWith(fold(`${folder.replace(/\/+$/, '')}/`));

/**
 * The program file to start for `chosen`. Throws when it, or a link that leads to it, lies in one of the `open` folders:
 * an agent could have changed it there by an ordinary edit. Without a program, the search itself says what is missing.
 */
function programOutside(open, chosen) {
  const pinned = pinProgram(chosen);
  if (pinned === null) return chosen;
  const folders = open.flatMap((folder) => {
    try {
      return [folder, realpathSync(folder)];
    } catch {
      return [folder]; // not there
    }
  });
  for (const place of [...placesBehind(chosen), pinned.file]) {
    const folder = folders.find((one) => isIn(place, one));
    if (folder !== undefined) {
      throw new WebSearchError('program_in_reach', `The Codex program ${chosen} was not started: ${place} lies in ${folder}, where agents change files without asking.`);
    }
  }
  return pinned.file;
}

async function reply() {
  try {
    const { question, codex, home, open, timeoutSeconds } = JSON.parse(await new Promise((resolve) => lines.once('line', resolve)));
    // The lock folder is left out, so that this and the command for people never search at the same time.
    const result = await searchWeb(question, { codexPath: programOutside(open, codex ?? findCodex(home)), home, timeoutSeconds, signal: stopping.signal });
    return { ok: true, text: formatResult(result) };
  } catch (error) {
    if (error instanceof WebSearchError) return { ok: false, code: error.code, message: error.message };
    return { ok: false, code: 'failed', message: 'The search script itself failed.' };
  }
}

process.stdout.write(JSON.stringify(await reply()));
process.stdin.destroy();
