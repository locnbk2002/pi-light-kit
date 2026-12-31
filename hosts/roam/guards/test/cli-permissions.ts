// Asks the Pi CLI's own permission extension what it does with a list of calls. Started by `same-as-cli-rules.test.ts`:
//
//   node cli-permissions.ts <folder of the extension's copy> <working folder>   < calls as JSON
//
// It runs with a home folder of its own, whose rule file is a copy of the person's. Nothing here runs a call.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Call = { readonly tool: string; readonly input: Record<string, unknown> };
type Handler = (event: object, ctx: object) => unknown;

const [extension, cwd] = process.argv.slice(2) as [string, string];
// The CLI loads its extensions with jiti; the extension's own import names need it.
const { createJiti } = createRequire(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')))('jiti');
const load = await createJiti(import.meta.url).import(join(extension, 'src/index.ts'), { default: true });

const handlers = new Map<string, Handler[]>();
const tools = ['read', 'write', 'edit', 'bash'].map((name) => ({ name, description: name, parameters: {} }));
const nothing = () => {};
const pi = new Proxy({
  on: (name: string, handler: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), handler]),
  events: { on: () => nothing, emit: nothing },
  getFlag: () => undefined,
  getAllTools: () => tools,
  getActiveTools: () => tools.map(({ name }) => name),
}, { get: (target, name) => Reflect.get(target, name) ?? nothing });
await load(pi);

// Without a person at the keyboard, the extension refuses what it would ask about, and says so.
const ctx = {
  cwd, hasUI: false, mode: 'print', isProjectTrusted: () => false, ui: new Proxy({}, { get: () => nothing }),
  sessionManager: new Proxy({ getSessionId: () => 's', getEntries: () => [], getBranch: () => [], getCwd: () => cwd }, {
    get: (target, name) => Reflect.get(target, name) ?? (() => undefined),
  }),
};
const all = async (name: string, event: object) => {
  let last: any;
  for (const handler of handlers.get(name) ?? []) last = (await handler(event, ctx)) ?? last;
  return last;
};
await all('session_start', { type: 'session_start', reason: 'startup' });

const verdicts: unknown[] = [];
for (const [index, { tool, input }] of (JSON.parse(readFileSync(0, 'utf8')) as Call[]).entries()) {
  const answer = await all('tool_call', { type: 'tool_call', toolName: tool, toolCallId: `call-${index}`, input });
  const reason = String(answer?.reason ?? '');
  verdicts.push({ verdict: answer?.block !== true ? 'allow' : /requires approval|no interactive/i.test(reason) ? 'ask' : 'deny', reason });
}
console.log(`ANSWERS ${JSON.stringify(verdicts)}`);
process.exit(0);
