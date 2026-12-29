// A stand-in for the Codex command. Its environment is cleaned like the real one's, so it takes its behaviour from
// `behaviour.json` beside it and writes what it was given to `calls.jsonl` there.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// As many as the real 0.180.0 lists.
export const FEATURES = ['apps', 'plugins', 'shell_tool', ...Array.from({ length: 252 }, (_, index) => `other_${index}`)]
  .map((name) => `${name.padEnd(40)} stable             true\n`).join('');

const item = (type, details) => ({ type: 'item.completed', item: { id: 'i', type, ...details } });

/** What 0.180.0 reports for a search inside its JavaScript cell. */
export const answer = (reply, results = [{ type: 'text_result', url: 'https://example.com/france' }]) => [
  { type: 'thread.started', thread_id: 't' },
  { type: 'turn.started' },
  item('reasoning', { text: 'r' }),
  { type: 'item.started', item: { id: 'c', type: 'tool_call', tool: 'exec' } },
  item('web_search', { call_id: 's', query: 'q', action: { type: 'search', query: 'q' }, results }),
  item('tool_call', { tool: 'exec' }),
  item('agent_message', { text: typeof reply === 'string' ? reply : JSON.stringify(reply) }),
  { type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } },
];

/** Writes the program into `folder`. Returns its path, a way to read its calls, and a way to change its behaviour. */
export function makeFakeCodex(folder, behaviour = {}) {
  const program = path.join(folder, 'codex');
  const set = (next) => fs.writeFileSync(path.join(folder, 'behaviour.json'), JSON.stringify(next));
  set(behaviour);
  fs.writeFileSync(program, `#!${process.execPath}\nimport(${JSON.stringify(import.meta.url)}).then((m) => m.run(${JSON.stringify(folder)}));\n`, { mode: 0o755 });
  const calls = () => {
    try {
      return fs.readFileSync(path.join(folder, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return { program, set, calls, searches: () => calls().filter(({ kind }) => kind === 'exec') };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function run(folder) {
  const behaviour = JSON.parse(fs.readFileSync(path.join(folder, 'behaviour.json'), 'utf8'));
  const args = process.argv.slice(2);
  const kind = ['exec', 'login', 'features', '--version'].find((name) => args.includes(name));
  const input = kind === 'exec' ? fs.readFileSync(0, 'utf8') : '';
  let instructions = null;
  try {
    instructions = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(process.env.HOME, '.codex'), 'AGENTS.md'), 'utf8');
  } catch { /* hidden or not there */ }
  const schema = args.includes('--output-schema') ? JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8')) : null;
  fs.appendFileSync(path.join(folder, 'calls.jsonl'), `${JSON.stringify({
    kind, args, input, env: process.env, cwd: process.cwd(), files: fs.readdirSync('.'), instructions, schema,
  })}\n`);

  // Each quick command: { out, err, exit }, all optional.
  const quick = {
    '--version': { out: 'codex-cli 0.180.0\n', ...behaviour.version },
    features: { out: FEATURES, ...behaviour.features },
    login: { err: 'WARNING: something else\nLogged in using ChatGPT\n', ...behaviour.login },
  }[kind];
  if (kind === 'login' && behaviour.atLogin) {
    // Someone updates Codex right now.
    const { link, to, replace, rewrite } = behaviour.atLogin;
    if (link) { fs.unlinkSync(link); fs.symlinkSync(to, link); }
    if (replace) { fs.copyFileSync(replace, `${replace}.new`); fs.renameSync(`${replace}.new`, replace); }
    if (rewrite) fs.appendFileSync(rewrite, '// newer\n');
  }
  if (quick) {
    process.stdout.write(quick.out ?? '');
    process.stderr.write(quick.err ?? '');
    process.exitCode = quick.exit ?? 0;
    return;
  }

  if (behaviour.children) {
    // One child in the same process group and one that left it; both ignore a polite request to stop.
    for (const detached of [false, true]) {
      const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});process.send("ready");setInterval(()=>{},1000)'],
        { detached, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      await new Promise((resolve) => child.once('message', resolve));
      fs.appendFileSync(path.join(folder, 'children'), `${child.pid}\n`);
      child.disconnect();
      child.unref();
    }
  }
  if (behaviour.stderr) process.stderr.write(behaviour.stderr);
  for (const event of behaviour.events ?? []) process.stdout.write(`${typeof event === 'string' ? event : JSON.stringify(event)}\n`);
  if (behaviour.unfinished) process.stdout.write(behaviour.unfinished);
  if (behaviour.endless) {
    const line = `${JSON.stringify(item('reasoning', { text: 'x'.repeat(65536) }))}\n`;
    for (;;) if (!process.stdout.write(line)) await new Promise((resolve) => process.stdout.once('drain', resolve));
  }
  if (behaviour.waitMs) await pause(behaviour.waitMs);
  if (behaviour.hang) setInterval(() => {}, 1000);
  else process.exitCode = behaviour.exit ?? 0;
}
