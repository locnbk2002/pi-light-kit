// The same calls through the Pi CLI's own bridge and through an agent's session in Pi Roam, with the same copy of the
// kit, folder and home: the same verdicts, reasons, remarks and changed arguments, apart from the differences the cases
// list. No call runs: a hook after the gate stops what the gate lets through, and says with which arguments.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { GUARDS } from '../guard-scripts.ts';
import { guardFolder } from '../installation.ts';
import { GUARDED_TOOLS } from '../tool-rules.ts';
import { GUARD_CASES } from './guard-cases.ts';
import { callAnswer, KIT, type Result, standIn, World } from './world.ts';

type Seen = {
  readonly verdict: 'allow' | 'ask' | 'block';
  readonly reason: string;
  readonly remarks: readonly string[];
  readonly arguments?: unknown;
};

let world: World;
let cli: Awaited<ReturnType<typeof cliBridge>>;
const variables = ['CI', 'PI_KIT_UNATTENDED', 'PI_KIT_HOME', 'PI_KIT_HOOK_LOG_DIR', 'PI_KIT_ALLOW_DESTRUCTIVE'] as const;
const saved = variables.map((name) => [name, process.env[name]] as const);

before(async () => {
  for (const name of variables) delete process.env[name];
  world = await World.start();
  const { folder, home } = world;
  await Promise.all([mkdir(join(folder, 'src')), mkdir(join(folder, 'coverage'))]);
  await Promise.all([
    writeFile(join(folder, 'src/a.ts'), 'a'), writeFile(join(folder, 'coverage/index.html'), 'x'),
    writeFile(join(folder, '.env'), 'A=1'), writeFile(join(home, '.env'), 'A=1'), symlink('.env', join(folder, 'settings-link')),
    writeFile(join(folder, 'show.sh'), 'true'),
    writeFile(join(folder, 'big.txt'), 'a line of text\n'.repeat(200_000)), writeFile(join(folder, 'medium.txt'), 'a line of text\n'.repeat(20_000)),
  ]);
  await world.proveFolders();
  await world.afterGate({ dryRun: true });
  cli = await cliBridge();
});
after(async () => {
  await world?.close();
  for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
});

/** The CLI's bridge on a stand-in for its extension API, with only its hooks before a tool call. */
async function cliBridge() {
  const root = guardFolder(world.kit);
  // By a variable: the file is untyped, and checked by the CLI's own settings.
  const bridge = `${KIT}/extensions/kit-runtime/index.ts`;
  const { createAgentKitHookBridge } = await import(bridge);
  const { PreToolUse } = JSON.parse(readFileSync(`${root}/hooks.json`, 'utf8')).hooks;
  type Handler = (event: object, ctx: object) => Promise<any>;
  const handlers = new Map<string, Handler>();
  const pi = { on: (name: string, handler: Handler) => handlers.set(name, handler) };
  createAgentKitHookBridge(pi, { rootDir: root, config: { version: 1, hooks: { PreToolUse } }, rulesDir: join(world.home, 'no-rules') });
  const ctx = { cwd: world.folder, sessionManager: { getSessionId: () => 'the-cli-session' }, isProjectTrusted: () => false, hasUI: false };
  let calls = 0;
  return async (toolName: string, given: object): Promise<Seen> => {
    const input = structuredClone(given);
    const toolCallId = `call-${calls++}`;
    const outcome = await handlers.get('tool_call')!({ toolName, toolCallId, input }, ctx);
    const result = await handlers.get('tool_result')!({ toolName, toolCallId, input, content: [], details: {}, isError: false }, ctx);
    await handlers.get('turn_end')!({}, ctx);
    if (outcome?.block) return { verdict: 'block', reason: outcome.reason, remarks: [] };
    return { verdict: 'allow', reason: '', remarks: (result?.content ?? []).map((part: { text: string }) => part.text), arguments: input };
  };
}

const BLOCKED = '[error] Tool call blocked: ';

/** What an agent's call came to, from the text it got back. */
function seen({ text }: Result): Seen {
  const lines = text.replace(/^[\s\S]*?<harness>\n/, '').replace(/\n<\/harness>$/, '');
  assert.ok(lines.startsWith(BLOCKED), `a call ran: ${text}`);
  const [said, ...remarks] = lines.slice(BLOCKED.length).split('\n[warn] ');
  if (said!.startsWith('DRY RUN ')) return { verdict: 'allow', reason: '', remarks, arguments: JSON.parse(said!.slice(8)) };
  return { verdict: said!.includes("needs a person's approval") ? 'ask' : 'block', reason: said!, remarks };
}

test('the scripts run in the order of the CLI, and none is left out', () => {
  const { PreToolUse } = JSON.parse(readFileSync(join(KIT, 'extensions/kit-runtime/hooks.json'), 'utf8')).hooks;
  type Group = { matcher: string[]; handlers: { id: string }[] };
  for (const tool of GUARDED_TOOLS) {
    const inCli = (PreToolUse as Group[]).filter(({ matcher }) => matcher.includes(tool)).flatMap(({ handlers }) => handlers.map(({ id }) => id));
    assert.deepEqual(GUARDS[tool].map(({ id }) => id), inCli, tool);
  }
});

test('both hosts treat every case alike, apart from the listed differences', async (t) => {
  const inRoam = (await world.run(GUARD_CASES.map(({ tool, input }) => callAnswer(tool, input as never)))).map(seen);
  assert.equal(inRoam.length, GUARD_CASES.length);
  for (const [index, { name, tool, input, cli: expected, remark, roam }] of GUARD_CASES.entries()) {
    await t.test(name, async () => {
      const there = inRoam[index]!;
      const here = await cli(tool, input);
      assert.equal(here.verdict, expected, here.reason);
      if (expected === 'allow') assert.equal(here.remarks.length > 0, remark === true, here.remarks.join());
      if (roam === undefined) return assert.deepEqual(there, here);
      if (roam === 'ask') {
        assert.equal(there.verdict, 'ask', there.reason);
        assert.match(here.reason, /^NOTE: [\s\S]*PRIVACY BLOCK: Sensitive file/);
      } else assert.notEqual(there.verdict, 'allow');
    });
  }
});

test('changed arguments reach the tool whole on both hosts, and the next guard sees them', async () => {
  // Today no guard changes one of the four tools' arguments but for the marker, so two stand-ins do.
  const hooks = join(guardFolder(world.kit), 'hooks');
  const answer = (change: string) => `const { tool_input } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
console.log(JSON.stringify({ hookSpecificOutput: { updatedInput: ${change}, additionalContext: 'saw ' + tool_input.command } }));`;
  const replaced = { 'scout-block.cjs': answer('{ command: tool_input.command + " | head" }'), 'context-firewall.cjs': answer('{ ...tool_input, timeout: 7 }') };
  for (const [script, text] of Object.entries(replaced)) {
    await rename(join(hooks, script), join(hooks, `${script}.kept`));
    await writeFile(join(hooks, script), standIn(text));
  }
  try {
    const input = { command: 'ls src', timeout: 30 };
    const [result] = await world.run([callAnswer('bash', input)]);
    const there = seen(result!);
    assert.deepEqual(there, {
      verdict: 'allow', reason: '', remarks: ['saw ls src', 'saw ls src | head'], arguments: { command: 'ls src | head', timeout: 7 },
    });
    assert.deepEqual(await cli('bash', input), there);
  } finally {
    for (const script of Object.keys(replaced)) await rename(join(hooks, `${script}.kept`), join(hooks, script));
  }
});
