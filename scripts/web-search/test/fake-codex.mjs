// A stand-in for the Codex command. Its environment is cleaned like the real one's, so it takes its behaviour from
// `behaviour.json` beside it and writes what it was given to `calls.jsonl` there.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const FEATURES = `apps                 stable             true
plugins              stable             true
shell_tool           stable             true
web_search_request   deprecated         false
`;

export const answer = (reply) => [
  { type: 'thread.started', thread_id: 't' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: '1', type: 'web_search', query: 'q', action: { type: 'search', query: 'q' } } },
  { type: 'item.completed', item: { id: '2', type: 'agent_message', text: typeof reply === 'string' ? reply : JSON.stringify(reply) } },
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
  return { program, set, calls, searches: () => calls().filter(({ args }) => args[0] === 'exec') };
}

export async function run(folder) {
  const behaviour = JSON.parse(fs.readFileSync(path.join(folder, 'behaviour.json'), 'utf8'));
  const args = process.argv.slice(2);
  const input = args[0] === 'exec' ? fs.readFileSync(0, 'utf8') : '';
  const home = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
  let instructions = null;
  try { instructions = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8'); } catch { /* hidden or not there */ }
  const schema = args.includes('--output-schema') ? JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8')) : null;
  fs.appendFileSync(path.join(folder, 'calls.jsonl'), `${JSON.stringify({
    args, input, env: process.env, cwd: process.cwd(), files: fs.readdirSync('.'), instructions, schema,
  })}\n`);

  if (args[0] === 'login') {
    process.stderr.write(`${behaviour.login ?? 'Logged in using ChatGPT'}\n`);
    return void (process.exitCode = behaviour.login ? 1 : 0);
  }
  if (args[0] === 'features') return void process.stdout.write(behaviour.features ?? FEATURES);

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
  if (behaviour.endless) {
    const chunk = 'x'.repeat(65536);
    const write = () => { while (process.stdout.write(chunk)); process.stdout.once('drain', write); };
    write();
    return;
  }
  if (behaviour.hang) setInterval(() => {}, 1000);
  else process.exitCode = behaviour.exit ?? 0;
}
