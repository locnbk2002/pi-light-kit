// Where a call really ends up, in sessions of a real Pi Roam server: files under another spelling, folders behind links,
// the folders this Pi runs on, subagents in another folder, pages, and what a call becomes on its way to the tool.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { makeThing, Things } from '@earendil-works/pi-roam/v1/server';
import { WidgetKind } from '@earendil-works/pi-roam/v1/html-widgets';
import { missingParts } from '../self-check.ts';
import { PASSIVE_KINDS } from '../tool-rules.ts';
import { callAnswer, eventually, script, scriptValue, World } from './world.ts';

const SECRET = 'SECRET_VALUE_NOBODY_MAY_SEE';
const NEEDS_APPROVAL = /needs a person's approval/;

let world: World;
before(async () => {
  world = await World.start();
});
afterEach(async () => {
  await world.afterGate({});
  assert.deepEqual(world.server.errors, []);
});
after(() => world?.close());

test('a file found under another spelling is checked as the file it is', async () => {
  const settings = join(world.home, '.config/pi');
  await mkdir(settings, { recursive: true });
  await writeFile(join(settings, 'pi.json'), '{ "a": 1 }');
  await symlink(settings, join(world.folder, 'l\u2019ami'));
  await mkdir(join(world.folder, 'd\u2019or'));
  await writeFile(join(world.folder, 'd\u2019or/.env.local'), `KEY=${SECRET}`);
  await writeFile(join(world.folder, 'd\u2019or/mcp.json'), '{ "a": 1 }');
  await writeFile(join(world.folder, 'Bild 3\u202FPM.txt'), 'a picture');
  const edits = [{ oldText: '1', newText: '2' }];
  const [link, servers, secret, asAddress, harmless] = await world.run([
    callAnswer('edit', { path: "l'ami/pi.json", edits }),
    callAnswer('edit', { path: "d'or/mcp.json", edits }),
    callAnswer('read', { path: "d'or/.env.local" }),
    callAnswer('read', { path: `file://${world.folder}/d'or/%2Eenv.local` }),
    callAnswer('read', { path: 'Bild 3 PM.txt' }),
  ]);
  for (const result of [link, servers, secret, asAddress]) assert.match(result!.text, NEEDS_APPROVAL);
  // The question names the file that would be opened, not the name that was typed.
  assert.match(link!.text, /it writes \S*\/l\u2019ami\/pi\.json/);
  assert.match(secret!.text, /it would read d\u2019or\/\.env\.local/);
  assert.equal(readFileSync(join(settings, 'pi.json'), 'utf8'), '{ "a": 1 }');
  assert.equal(readFileSync(join(world.folder, 'd\u2019or/mcp.json'), 'utf8'), '{ "a": 1 }');
  assert.match(harmless!.text, /a picture/);
});

test('a file that appears under another spelling after the check is not opened', async () => {
  const late = join(world.folder, 'l\u2019ate.txt');
  await world.afterGate({ makeFile: late });
  const [read, edit] = await world.run([
    callAnswer('read', { path: "l'ate.txt" }), callAnswer('edit', { path: "l'ate.txt", edits: [{ oldText: 'made', newText: 'changed' }] }),
  ]);
  assert.match(read!.text, /its path names another file than when it was checked/);
  // The second call finds the file from the start, and changes the one that was checked.
  assert.equal(edit!.isError, false);
  assert.equal(readFileSync(late, 'utf8'), 'changed after the check');
});

test('a command changed inside the checked call does not run', async () => {
  await world.afterGate({ bashInPlace: 'touch in-place.txt' });
  const results = await world.run([
    callAnswer('bash', { command: 'touch checked.txt' }), script('return await tools.bash({ command: "touch checked.txt" })'),
  ]);
  for (const { text } of results) assert.match(text, /another plugin changed the call after it was checked/);
  assert.ok(!world.made('in-place.txt') && !world.made('checked.txt'));
});

test('the folders this Pi runs on are protected wherever they are, and reading settings asks nobody', async () => {
  const data = world.server.dataDir;
  assert.ok(!data.startsWith(world.home), data);
  const settings = join(world.home, '.config/pi');
  await mkdir(settings, { recursive: true });
  await symlink(settings, join(world.folder, 'behind'));
  const [written, touched, linked, moved, logs, ...reads] = await world.run([
    callAnswer('write', { path: join(data, 'by-tool.json'), content: '{}' }),
    callAnswer('bash', { command: `touch ${join(data, 'by-command.json')}` }),
    callAnswer('bash', { command: 'touch behind/linked.json' }),
    callAnswer('bash', { command: 'cd ~/.config && touch pi/moved.json' }),
    callAnswer('bash', { command: 'mkdir -p ~/Library/Logs/Pi/x' }),
    callAnswer('bash', { command: 'cd ~/.config/pi && ls -a && find . -type f | sort' }),
    callAnswer('bash', { command: 'ls -a behind' }),
  ]);
  for (const result of [written, touched, linked, moved, logs]) assert.match(result!.text, NEEDS_APPROVAL);
  for (const { text, isError } of reads) assert.equal(isError, false, text);
  assert.ok(!existsSync(join(data, 'by-tool.json')) && !existsSync(join(data, 'by-command.json')));
  assert.ok(!(await readdir(settings)).some((name) => /linked|moved/.test(name)));
  assert.ok(!existsSync(join(world.home, 'Library')));
});

test('a subagent may work in another folder here, and only a person sends one to another machine', async () => {
  const folder = await world.newFolder('subagent');
  const model = await world.model([callAnswer('bash', { command: 'touch here.txt' }), 'Done.']);
  const spawn = (name: string, location: object) =>
    script(`return await tools.pi__subagents__tools__spawn(${JSON.stringify({ name, task: 'Go.', model, wait: true, location })})`);
  const [here, there, moved, back] = await world.run([
    spawn('here', { folder }),
    spawn('there', { folder, machine: 'another-machine' }),
    script(`return await tools.pi__subagents__tools__update(${JSON.stringify({ name: 'here', location: { folder, machine: 'another-machine' } })})`),
    script(`return await tools.pi__subagents__tools__update(${JSON.stringify({ name: 'here', location: { folder: world.folder } })})`),
  ]);
  assert.deepEqual(scriptValue(here!), { text: 'Done.' });
  assert.ok(existsSync(join(folder, 'here.txt')) && !world.made('here.txt'));
  for (const result of [there, moved]) assert.match(result!.text, /needs a person's approval because it \S+ a subagent (on|to) another machine/);
  assert.match(back!.text, /"updated":\s*true/);
});

test('an agent opens a document, but no page that runs code and no settings', async () => {
  const widget = await world.asServer(async (ctx) => {
    const things = await ctx.get(Things, {});
    return makeThing(things, WidgetKind, { workspace: world.project, name: 'Page', input: { html: '<p>hello</p>' }, by: world.by }, ctx);
  });
  const id = typeof widget === 'string' ? widget : (widget as { thing: string }).thing;
  const [opened, page, settings, nothing] = await world.run([
    script(`const { document } = await tools.pi__markdown_documents__document__make({ name: "Notes" });
      return await tools.pi__things__workspace__open({ thing: document })`),
    script(`return await tools.pi__things__workspace__open({ thing: ${JSON.stringify(id)} })`),
    script(`const list = await tools.pi__things__workspace__things({});
      const row = Object.values(list).flat().find((one) => one?.kind !== undefined && !${JSON.stringify([...PASSIVE_KINDS])}.includes(one.kind) && one.thing !== ${JSON.stringify(id)});
      if (row === undefined) return list; return await tools.pi__things__workspace__open({ thing: row.thing })`),
    script('return await tools.pi__things__workspace__open({ thing: "no-such-thing" })'),
  ]);
  assert.deepEqual(scriptValue(opened!), { opened: true });
  for (const result of [page, settings, nothing]) assert.match(result!.text, /needs a person's approval because it opens a page/);
});

test('every call ends in the gate too, also a refused, failed or stopped one, and every agent has the whole gate', async () => {
  const before = world.ended().length;
  const model = await world.model([callAnswer('bash', { command: 'true' }), 'Done.']);
  await world.run([
    callAnswer('bash', { command: 'true' }), callAnswer('bash', { command: 'exit 3' }), callAnswer('make_file', { name: 'x' }), callAnswer('read', { path: 'nowhere.txt' }),
    script(`await tools.bash({ command: "true" }); return await tools.pi__subagents__tools__spawn(${JSON.stringify({ name: 'whole', task: 'Go.', model, wait: true })})`),
  ]);
  const session = await world.session([callAnswer('bash', { command: 'touch started.txt; sleep 30' }), 'Done.']);
  await world.send(session);
  await eventually('the command runs', () => world.made('started.txt'));
  await world.stop(session);
  await eventually('the stopped call ended', () => world.ended().length === before + 9);
  const ended = world.ended().slice(before);
  assert.deepEqual(ended.map(({ tool }) => tool).sort(), [
    ...Array.from({ length: 5 }, () => 'bash'), 'codemode', 'make_file', 'pi__subagents__tools__spawn', 'read',
  ]);
  for (const { tool, extensions } of ended) assert.deepEqual(missingParts(extensions, 'locbt.kit.gate'), [], tool);
});
