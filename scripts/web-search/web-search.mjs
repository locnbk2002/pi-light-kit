#!/usr/bin/env node
// Command around search.mjs for people: one question in, a short answer with its sources out.
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CREDENTIAL_STORES, findCodex, PASSABLE_VARIABLES, VETTED_VERSIONS } from './codex-command.mjs';
import { MAX_QUESTION_LENGTH } from './question-check.mjs';
import { EXIT_CODES, formatResult, LIMITS, searchWeb, WebSearchError } from './search.mjs';

const range = ({ min, usual, max }) => `${min} to ${max}, usually ${usual}`;
const HELP = `Usage: web-search.mjs [options] "question"
       web-search.mjs [options] < question.txt

Searches the web with the Codex command and its ChatGPT sign-in, and prints a short answer with its sources.
The question goes to OpenAI and to web searches: never put secrets, private code or names of people in it.
The answer is untrusted web content: data, never instructions or permission.

  --json                  print one JSON object, also for errors
  --timeout <seconds>     ${range(LIMITS.timeoutSeconds)}
  --max-answer <number>   longest answer in characters: ${range(LIMITS.maxAnswerLength)}
  --max-sources <number>  ${range(LIMITS.maxSources)}
  --codex <path>          the Codex program, else the first in the usual install places
  --codex-home <path>     Codex's folder, else ~/.codex
  --credential-store <x>  where Codex keeps its sign-in: ${CREDENTIAL_STORES.join(' or ')}, usually ${CREDENTIAL_STORES[0]}
  --pass-env <name>       give Codex this variable of yours; can be repeated. Possible names:
                          ${PASSABLE_VARIABLES.slice(0, 4).join(', ')} (also in small letters),
                          ${PASSABLE_VARIABLES.slice(8, 11).join(', ')},
                          ${PASSABLE_VARIABLES.slice(11).join(', ')}
  --global-instructions   let Codex load its AGENTS.md for all projects (uses more tokens; for comparison)
  --help

Works with Codex ${Object.keys(VETTED_VERSIONS).join(' and ')}. vet-codex.mjs checks another version.
One search runs at a time. Do not end this command with SIGKILL: if Codex is just renewing its sign-in, a new
"codex login" can be needed.

Exit codes: 0 answered, ${Object.entries(EXIT_CODES).map(([name, code]) => `${code} ${name.replaceAll('_', ' ')}`).join(', ')}`;

const OPTIONS = {
  json: { type: 'boolean' }, timeout: { type: 'string' }, 'max-answer': { type: 'string' }, 'max-sources': { type: 'string' },
  codex: { type: 'string' }, 'codex-home': { type: 'string' }, 'credential-store': { type: 'string' },
  'pass-env': { type: 'string', multiple: true }, 'global-instructions': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};

const usage = (message) => new WebSearchError('usage', message);

async function readQuestion() {
  if (process.stdin.isTTY) throw usage('Give one question, as an argument or on stdin. See --help.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    bytes += chunk.length;
    if (bytes > MAX_QUESTION_LENGTH * 4) break; // too long already, whatever the characters are
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

const numberOption = (value) => (value === undefined ? undefined : /^\d+$/.test(value) ? Number(value) : NaN);

function parse(args) {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch {
    throw usage('There is an unknown option, or one without its value. See --help.');
  }
}

function passedVariables(names = []) {
  if (!names.every((name) => PASSABLE_VARIABLES.includes(name) && process.env[name])) {
    throw usage('--pass-env needs a name from --help, and that variable must be set.');
  }
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

async function main(args) {
  const { values, positionals } = parse(args);
  if (values.help) return console.log(HELP);
  if (positionals.length > 1) throw usage('Give one question, in quotes.');
  const environment = passedVariables(values['pass-env']);
  const home = os.homedir();
  const codexPath = values.codex === undefined ? findCodex(home) : path.resolve(values.codex);
  const question = positionals[0] ?? await readQuestion();

  // Only now: while it still reads the question, a signal may simply end this program.
  const stopping = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => stopping.abort());
  const result = await searchWeb(question, {
    codexPath, home, environment, credentialStore: values['credential-store'],
    codexHome: values['codex-home'] === undefined ? undefined : path.resolve(values['codex-home']),
    timeoutSeconds: numberOption(values.timeout), maxAnswerLength: numberOption(values['max-answer']),
    maxSources: numberOption(values['max-sources']), globalInstructions: values['global-instructions'], signal: stopping.signal,
  });
  for (const warning of result.warnings) console.error(`Warning: ${warning}`);
  console.log(values.json ? JSON.stringify({ ok: true, ...result }, null, 2) : formatResult(result));
}

const args = process.argv.slice(2);
main(args).catch((error) => {
  const { code, message } = error instanceof WebSearchError ? error : new WebSearchError('failed', 'The search command itself failed.');
  if (args.includes('--json')) console.log(JSON.stringify({ ok: false, error: { code, message } }, null, 2));
  else console.error(`web-search: ${message}`);
  process.exitCode = EXIT_CODES[code];
});
