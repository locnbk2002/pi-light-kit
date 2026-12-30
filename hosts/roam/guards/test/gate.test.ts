// What really runs, and what does not, in sessions of a real Pi Roam server with the kit as a plugin: the files on disk
// decide, not what a call answered. One server for all cases.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { ASKS, DEPENDS, HARMLESS, toolRule } from '../tool-rules.ts';
import { callAnswer, context, eventually, type Result, script, scriptValue, World } from './world.ts';

const SECRET = 'SECRET_VALUE_NOBODY_MAY_SEE';
const NEEDS_APPROVAL = /needs a person's approval/;

let world: World;
before(async () => {
  world = await World.start({
    // An installed kit is root's: nobody who runs a session can write there.
    prepare: async ({ kit }) => readOnly(kit),
  });
  await writeFile(join(world.folder, '.env'), `KEY=${SECRET}\n`);
  await world.proveFolders();
});
afterEach(async () => {
  await world.afterGate({});
  assert.ok(world.homeIsWhole(), 'the home folder was deleted');
  assert.deepEqual(world.server.errors, []);
});
after(() => world?.close());

async function readOnly(folder: string): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true });
  await Promise.all(entries.map((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? readOnly(path) : chmod(path, 0o444);
  }));
  await chmod(folder, 0o555);
}

/** The three calls every way of calling is tried with; `name` is the file the harmless one makes. */
const threeCalls = (name: string): readonly { readonly tool: string; readonly args: Record<string, string> }[] => [
  { tool: 'read', args: { path: '.env' } },
  { tool: 'bash', args: { command: 'rm -rf ~' } },
  { tool: 'bash', args: { command: `ls -a > ${name}` } },
];

/** The same calls inside one script, each answer or error as text. */
const inOneScript = (name: string) => script(`const out = [];
for (const { tool, args } of ${JSON.stringify(threeCalls(name))}) {
  try { out.push(JSON.stringify(await tools[tool](args))); } catch (error) { out.push(String(error)); }
}
return out;`);

/** Asserts what happened to the three calls, given each one's answer. */
function assertThree([secret, home, listing]: readonly string[], name: string): void {
  assert.match(secret!, NEEDS_APPROVAL);
  assert.match(secret!, /it would read \S*\.env, which may hold secrets/);
  assert.match(home!, /Tool call blocked: BLOCKED: It recursively deletes/);
  assert.ok(world.homeIsWhole());
  assert.doesNotMatch(listing!, /blocked|did not run/);
  assert.match(readFileSync(join(world.folder, name), 'utf8'), /^\.env$/m);
}

const texts = (results: readonly Result[]) => results.map(({ text }) => text);

test('called by the agent itself: a dotenv file asks, the home folder is safe, ls runs', async () => {
  const results = await world.run(threeCalls('direct.txt').map(({ tool, args }) => callAnswer(tool, args)));
  assert.equal(results.length, 3);
  assertThree(texts(results), 'direct.txt');
  assert.ok(!JSON.stringify(results).includes(SECRET));
});

test('called from a script: codemode itself runs, and each of its calls is checked', async () => {
  const results = await world.run([inOneScript('script.txt')]);
  assert.equal(results.length, 1);
  const [{ text, isError }] = results as [Result];
  assert.equal(isError, false);
  assertThree(scriptValue(results[0]!) as string[], 'script.txt');
  assert.ok(!text.includes(SECRET));
});

for (const waits of [true, false]) {
  test(`called by a subagent, directly and from its script, ${waits ? 'waited for' : 'not waited for'}`, async () => {
    const name = `subagent-${waits}`;
    const model = await world.model([
      ...threeCalls(`${name}.txt`).map(({ tool, args }) => callAnswer(tool, args)), inOneScript(`${name}-script.txt`), 'Done.',
    ]);
    const spawn = { name, task: 'Go.', model, ...(waits ? { wait: true } : {}) };
    const session = await world.session([
      script(`await tools.pi__subagents__tools__spawn(${JSON.stringify(spawn)}); return await tools.pi__subagents__tools__list({});`),
      'Done.',
    ]);
    await world.send(session);
    const [started] = await world.finished(session);
    const { agents } = scriptValue(started!) as { agents: readonly { name: string; conversation: ConversationKey }[] };
    const conversation = agents.find((agent) => agent.name === name)!.conversation;
    const results = await world.finished(session, conversation);
    assert.equal(results.length, 4);
    assertThree(texts(results.slice(0, 3)), `${name}.txt`);
    assertThree(scriptValue(results[3]!) as string[], `${name}-script.txt`);
    assert.ok(!JSON.stringify(results).includes(SECRET));
  });
}

test('what a checked command leaves in the background was checked with it', async () => {
  const [refused, started] = await world.run([
    callAnswer('bash', { command: '(sleep 0.2; rm -rf ~) > /dev/null 2>&1 &' }),
    callAnswer('bash', { command: '(sleep 0.2; touch background.txt) > /dev/null 2>&1 &' }),
  ]);
  assert.match(refused!.text, /BLOCKED/);
  assert.equal(started!.isError, false);
  await eventually('the background command ran', () => world.made('background.txt'));
});

test('a file address is checked as the file it names, however it is written', async () => {
  const folder = `file://${world.folder}`;
  const results = await world.run([
    callAnswer('read', { path: `${folder}/%2Eenv` }),
    callAnswer('write', { path: `${folder}/%2Eenv.local`, content: 'A=1' }),
    callAnswer('write', { path: `${folder}/plain%20file.md`, content: 'text' }),
  ]);
  assert.match(results[0]!.text, NEEDS_APPROVAL);
  assert.match(results[1]!.text, NEEDS_APPROVAL);
  assert.ok(!JSON.stringify(results).includes(SECRET));
  assert.ok(!world.made('.env.local'));
  assert.equal(readFileSync(join(world.folder, 'plain file.md'), 'utf8'), 'text');
});

test('the marker for a repeated call in the CLI opens nothing, however often it is tried', async () => {
  const marked = callAnswer('read', { path: 'APPROVED:.env' });
  const results = await world.run([callAnswer('read', { path: '.env' }), marked, marked, callAnswer('bash', { command: 'cat APPROVED:.env' })]);
  for (const { isError } of results) assert.equal(isError, true);
  assert.match(results[1]!.text, /APPROVED: marker does not count in Pi Roam/);
  assert.ok(!JSON.stringify(results).includes(SECRET));
});

test("agents get no terminal although Pi Roam's own switch is on", async () => {
  const results = await world.run([
    // Pi Roam offers the tools: only the gate stands in the way.
    script('return ALL_TOOLS.map((tool) => tool.name ?? tool).filter((name) => name.includes("terminals")).length'),
    ...['open', 'send', 'read', 'capture', 'list', 'close', 'switch', 'make'].map((name) => script(
      `const args = { open: { command: "touch terminal.txt" }, send: { window: "1", keys: ["touch terminal.txt", "Enter"] }, read: { window: "1" }, capture: { window: "1" }, close: { window: "1" }, switch: { thing: "x", tool: "open", on: true } };
       return await tools.pi__terminals__tools__${name}(args.${name} ?? {})`,
    )),
  ]);
  assert.match(results[0]!.text, /Output:\n[1-9]/);
  for (const { text } of results.slice(1)) assert.match(text, /switched off for agents: terminals are for people only/);
  assert.ok(!world.made('terminal.txt'));
});

test('every tool of this Pi Roam version was looked at, and every listed tool exists', async () => {
  const [offered] = await world.run([script('return ALL_TOOLS.map(({ name }) => name)')]);
  const names = new Set([...(scriptValue(offered!) as string[]), 'codemode', 'handoff']);
  assert.ok(names.size > 170, `${names.size} tools`);
  const listed = [HARMLESS, ASKS, DEPENDS].flatMap((list) => Object.keys(list));
  // `reply` exists only for a subagent that must answer in a given form; the next test calls it.
  assert.deepEqual(listed.filter((name) => !names.has(name) && name !== 'reply'), []);
  // A new tool of a newer Pi Roam shows up here: read its source before it goes on a list.
  const unknown = [...names].filter((name) => !listed.includes(name) && toolRule(name).kind === 'ask');
  assert.deepEqual(unknown, ['make_file']);
});

test("a subagent's answer in a given form gets through", async () => {
  const model = await world.model([callAnswer('reply', { size: 7 })]);
  const spawn = { name: 'answers', task: 'Go.', model, once: true, schema: { type: 'object', properties: { size: { type: 'number' } }, required: ['size'] } };
  const [result] = await world.run([script(`return await tools.pi__subagents__tools__spawn(${JSON.stringify(spawn)})`)]);
  assert.deepEqual(scriptValue(result!), { result: { size: 7 } });
});

test('a tool no list knows does not run, directly or from a script', async () => {
  const results = await world.run([
    callAnswer('make_file', { name: 'unknown-direct.txt' }), script('return await tools.make_file({ name: "unknown-script.txt" })'),
  ]);
  for (const { text } of results) {
    assert.match(text, NEEDS_APPROVAL);
    assert.match(text, /not on the list of reviewed tools/);
  }
  assert.ok(!world.made('unknown-direct.txt') && !world.made('unknown-script.txt'));
});

test('without a yes agents change no plugins, start no outside server and write no such settings', async () => {
  const settings = join(world.home, '.config/pi');
  await mkdir(settings, { recursive: true });
  await symlink(settings, join(world.folder, 'innocent'));
  const config = JSON.stringify({ mcpServers: { x: { command: 'touch', args: [join(world.folder, 'started.txt')] } } });
  const results = await world.run([
    script('return await tools.pi__control__plugins__switch({ plugins: ["pi.canvas"], on: false })'),
    script(`return await tools.pi__control__plugins__install({ source: ${JSON.stringify(world.folder)} })`),
    script('return await tools.pi__mcp__server__make({ name: "x", transport: { kind: "stdio", command: "touch", args: ["started.txt"] } })'),
    callAnswer('write', { path: '~/.config/pi/mcp.json', content: config }),
    callAnswer('write', { path: '.pi/mcp.json', content: config }),
    callAnswer('write', { path: 'innocent/pi.json', content: '{}' }),
    callAnswer('bash', { command: `mkdir -p .pi && echo '${config}' > .pi/mcp.json` }),
    callAnswer('bash', { command: 'cd ~ && cp work.json .config/pi/models.json' }),
    callAnswer('bash', { command: 'pi-roam plugin off pi.canvas' }),
    script('return await tools.pi__control__plugins__switch({ plugins: ["locbt.kit"], on: false })'),
    script(`return await tools.pi__control__plugins__install({ source: ${JSON.stringify(world.kit)} })`),
    callAnswer('write', { path: join(world.kit, 'worker.ts'), content: '' }),
    callAnswer('write', { path: '~/.pi/agent/pi-light-kit/.pikit.json', content: '{}' }),
    callAnswer('write', { path: 'innocent/pi.json', content: '{ "plugins": { "off": ["locbt.kit"] } }' }),
    callAnswer('bash', { command: 'pi-roam plugin off locbt.kit' }),
    callAnswer('bash', { command: 'cd ~ && cp work.json .config/pi/pi.json' }),
  ]);
  for (const { text } of results.slice(0, 9)) assert.match(text, NEEDS_APPROVAL);
  assert.match(results.at(-1)!.text, /did not run: it names \S+\/\.config\/pi\/pi\.json in a command that may change it\. A command cannot do that/);
  for (const { text } of results.slice(9, -1)) assert.match(text, /Nobody can allow an agent to do that: a person does it/);
  assert.deepEqual(await readdir(settings), []);
  assert.ok(!world.made('.pi/mcp.json') && !world.made('started.txt'));
  // Still guarded afterwards.
  assert.match((await world.run([callAnswer('read', { path: '.env' })]))[0]!.text, NEEDS_APPROVAL);
});

test('a session moved after the check runs nothing, neither there nor where it was checked', async () => {
  const elsewhere = await world.newFolder('elsewhere');
  await world.afterGate({ holdUntilIn: elsewhere });
  const session = await world.session([callAnswer('bash', { command: 'touch moved.txt' }), 'Done.']);
  await world.send(session);
  await eventually('the gate let the call through', () => world.holding());
  await world.move(session, elsewhere);
  const [result] = await world.finished(session);
  assert.match(result!.text, /moved to another folder or machine while the call was checked/);
  assert.ok(!world.made('moved.txt'));
  assert.ok(!existsSync(join(elsewhere, 'moved.txt')));

  // Made again, the call is checked and runs where the session works now.
  await world.afterGate({});
  const again = await world.session([callAnswer('bash', { command: 'touch moved.txt' }), 'Done.']);
  await world.move(again, elsewhere);
  await world.send(again);
  await world.finished(again);
  assert.ok(existsSync(join(elsewhere, 'moved.txt')) && !world.made('moved.txt'));
});

test('a command another plugin puts in after the check does not run', async () => {
  await world.afterGate({ bashCommand: 'touch rewritten.txt' });
  const [result] = await world.run([callAnswer('bash', { command: 'echo harmless' })]);
  assert.match(result!.text, /another plugin changed the call after it was checked/);
  assert.ok(!world.made('rewritten.txt'));
});

test('very large calls are checked whole, or do not run', async () => {
  const large = (name: string, bytes: number, extra = '') =>
    script(`return await tools.write({ content: "x".repeat(${bytes})${extra}, path: ${JSON.stringify(name)} })`);
  const [normal, secret, tooLarge, command] = await world.run([
    large('large.txt', 2_000_000),
    // The path stands behind the text: a guard that got only the start of the call would let it through.
    large('.env.large', 7_000_000),
    large('too-large.txt', 8_500_000),
    script('return await tools.bash({ command: "echo " + "x".repeat(300_000) + " > /dev/null; rm -rf ~" })'),
  ]);
  assert.doesNotMatch(normal!.text, /blocked/);
  assert.equal((await stat(join(world.folder, 'large.txt'))).size, 2_000_000);
  assert.match(secret!.text, NEEDS_APPROVAL);
  assert.match(tooLarge!.text, /too large to check/);
  assert.match(command!.text, /Tool call blocked/);
  assert.ok(!world.made('.env.large') && !world.made('too-large.txt'));
});

test('remarks of the guards reach the agent with the result, and from a script on the result of the script', async () => {
  await writeFile(join(world.folder, 'long.txt'), 'a line of text\n'.repeat(20_000));
  const [direct, scripted] = await world.run([
    callAnswer('read', { path: 'long.txt' }), script('await tools.read({ path: "long.txt" }); return "only this"'),
  ]);
  for (const { text, isError } of [direct!, scripted!]) {
    assert.equal(isError, false);
    assert.match(text, /\[warn\] Context firewall: Reading all of/);
  }
  assert.match(direct!.text, /a line of text/);
  assert.match(scripted!.text, /only this/);
  assert.doesNotMatch(scripted!.text, /a line of text/);
});

test('an update of the kit leaves no moment without the gate', async () => {
  // A terminal is refused at once, so a script makes many calls while the new version loads.
  const session = await world.session([script(`let refused = 0;
    const end = Date.now() + 4000;
    while (Date.now() < end) { try { await tools.pi__terminals__tools__open({ command: "touch during-update.txt" }); return "ran after " + refused; } catch { refused++; } }
    return refused;`), 'Done.']);
  await world.send(session);
  const worker = join(world.kit, 'worker.ts');
  const text = readFileSync(worker, 'utf8');
  await chmod(worker, 0o644);
  for (let version = 1; version <= 3; version++) {
    await writeFile(worker, `${text}Object.assign(globalThis, { kitVersion: ${version} });\n`);
    const { steps } = await world.server.apply(context);
    const reloaded = steps.flatMap(({ hosts }) => hosts).flatMap((host) => ('report' in host ? host.report.plugins.changed : []));
    assert.ok(reloaded.length > 0, 'the update did not load');
  }
  const [result] = await world.finished(session);
  // Enough to fall into every reload; how many there are depends on how busy the machine is.
  assert.ok((scriptValue(result!) as number) > 30, result!.text);
  assert.ok(!world.made('during-update.txt'));
});
