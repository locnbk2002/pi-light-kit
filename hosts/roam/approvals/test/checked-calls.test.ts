// A person's answer together with everything the gate checks around it, in sessions of a real Pi Roam server: files, and
// what plugins leave behind when they run, decide what ran.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { SessionId } from '@earendil-works/pi-roam/v1';
import { ServerCommands } from '@earendil-works/pi-roam/v1/server';
import { callAnswer, context, eventually, script, World } from '../../guards/test/world.ts';
import { beforeGate } from './before-gate.ts';
import { people } from './people.ts';

let world: World;
let who: ReturnType<typeof people>;
let front: Awaited<ReturnType<typeof beforeGate>>;
before(async () => {
  front = await beforeGate();
  world = await World.start({ questions: 'open', plugins: [front.plugin] });
  who = people(world);
  await world.proveFolders();
});
afterEach(async () => {
  await world.afterGate({});
  assert.ok(world.homeIsWhole());
  assert.deepEqual(world.server.errors, []);
});
after(async () => {
  await world?.close();
  await front?.remove();
});

const call = (tool: string, args: object = {}) => script(`return await tools.${tool}(${JSON.stringify(args)})`);
const APPLY = call('pi__control__plugins__apply');
const started = async (...answers: readonly string[]): Promise<SessionId> => {
  const session = await world.session([...answers, 'Done.']);
  await world.send(session);
  return session;
};
const texts = async (session: SessionId) => (await world.finished(session)).map(({ text }) => text);

/** A plugin whose server part writes `says` into the file this answers with, each time it is loaded. */
async function plugin(name: string) {
  const [folder, ran] = [join(world.server.dataDir, 'plugins', name), join(world.folder, `${name}-ran`)];
  const code = (says: string) => writeFile(join(folder, 'server.ts'), `import { writeFileSync } from 'node:fs';
import { defineFacet } from '@earendil-works/pi-roam/v1';
export default defineFacet(() => { writeFileSync(${JSON.stringify(ran)}, ${JSON.stringify(says)}); });
`);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'plugin.json'), JSON.stringify({ name: `acme.${name}`, version: '1.0.0', title: name, description: 'For a test.' }));
  await writeFile(join(folder, 'plugin.ts'), `import { plugin } from '@earendil-works/pi-roam/v1';\nexport const it = plugin('acme.${name}');\n`);
  return { folder, code, ran: () => (existsSync(ran) ? readFileSync(ran, 'utf8') : undefined) };
}

test('an apply: the card lists the plugin and its file, code changed while it waits does not run, and a new yes runs once', async () => {
  const shelf = await plugin('shelf');
  await shelf.code('first');
  const session = await started(APPLY, APPLY);
  const [first] = await who.asked(session);
  assert.equal(first!.type, 'locbt.kit.owner-approval');
  assert.deepEqual(first!.input.risks, ['changes which code runs in Pi Roam']);
  const [listed] = first!.input.plugins.filter(({ name }) => name === 'acme.shelf');
  assert.ok(listed!.where.endsWith('/plugins/shelf') && !listed!.unfixed, JSON.stringify(first!.input.plugins));
  await front.quiet();
  await shelf.code('second');
  await who.answer(first!.request, true);
  const [again] = await who.asked(session);
  assert.equal(shelf.ran(), undefined);
  assert.notEqual(again!.request, first!.request);
  await front.quiet();
  await who.answer(again!.request, true);
  const [changed] = await texts(session);
  assert.match(changed!, /plugin code changed while the question waited/);
  assert.equal(shelf.ran(), 'second');

  await shelf.code('third');
  const later = await started(APPLY);
  const [asked] = await who.asked(later);
  assert.match(asked!.input.plugins.find(({ name }) => name === 'acme.shelf')!.says, /changed: server\.ts/);
  await who.answer(asked!.request, false);
  assert.match((await texts(later))[0]!, /A person refused it/);
  assert.equal(shelf.ran(), 'second');
});

test('a file: a yes writes it once, and a link turned after the yes is not followed', async () => {
  const [one, two] = [await world.newFolder('one'), await world.newFolder('two')];
  const link = join(world.folder, 'shelf-link');
  await symlink(one, link);
  const write = callAnswer('write', { path: 'shelf-link/mine.envrc', content: 'x' });
  const session = await started(write, write);
  const [first] = await who.asked(session);
  assert.equal(first!.input.target, join(one, 'mine.envrc'));
  await front.quiet();
  // The plugin after the gate turns the link once the gate has let the call through.
  await world.afterGate({ turnLink: [link, two] });
  await who.answer(first!.request, true);
  const [second] = await who.asked(session);
  await world.afterGate({});
  assert.ok(!existsSync(join(one, 'mine.envrc')) && !existsSync(join(two, 'mine.envrc')));
  assert.equal(second!.input.target, join(two, 'mine.envrc'));
  await who.answer(second!.request, true);
  const [turned, fine] = await texts(session);
  assert.match(turned!, /its path names another file than when it was checked/);
  assert.doesNotMatch(fine!, /did not run/);
  assert.equal(readFileSync(join(two, 'mine.envrc'), 'utf8'), 'x');
  assert.ok(!existsSync(join(one, 'mine.envrc')));
});

test('a file and an apply that wait over a restart keep their question, and the yes after it counts', async () => {
  const file = await started(callAnswer('write', { path: 'over-restart.envrc', content: 'x' }));
  const [asked] = await who.asked(file);
  await world.restart();
  await world.results(file);
  assert.deepEqual((await who.asked(file)).map(({ request }) => request), [asked!.request]);
  assert.ok(!world.made('over-restart.envrc'));
  await who.answer(asked!.request, true);
  await world.finished(file);
  assert.ok(world.made('over-restart.envrc'));

  // The restart loads the changed code by itself. The question about it is over then, and at most one more follows.
  const shelf = await plugin('restarted');
  await shelf.code('first');
  const apply = await started(APPLY);
  await who.asked(apply);
  assert.equal(shelf.ran(), undefined);
  await world.restart();
  assert.equal(shelf.ran(), 'first');
  await world.results(apply);
  for (const { request } of await who.asked(apply, 0)) await who.answer(request, true).catch(() => {});
  assert.equal((await texts(apply)).length, 1);
});

test('the names behind ids are on the card, as they were when it was asked', async () => {
  const session = await started(script(`const { document } = await tools.pi__markdown_documents__document__make({ name: "Notes", markdown: "old" });
    await tools.pi__markdown_documents__document__write({ document, markdown: "new" });
    return await tools.pi__markdown_documents__document__read({ document });`));
  const [asked] = await who.asked(session);
  assert.equal(asked!.type, 'locbt.kit.approval');
  assert.deepEqual(asked!.input.things.map(({ kind, name }) => [kind, name]), [['pi.markdown-documents.document', 'Notes']]);
  await world.run([call('pi__things__workspace__rename', { thing: asked!.input.things[0]!.id, name: 'Other' })]);
  await who.answer(asked!.request, true);
  assert.match((await texts(session))[0]!, /new/);
});

test('every layer refuses for itself, and none of them asks anybody', async () => {
  const cases: readonly (readonly [string, string, RegExp])[] = [
    ['a guard script', callAnswer('bash', { command: 'rm -rf ~' }), /Tool call blocked: BLOCKED/],
    ["the kit's own files", callAnswer('write', { path: join(world.kit, 'worker.ts'), content: '' }), /Nobody can allow an agent to do that/],
    ['the command rules', callAnswer('bash', { command: 'cat ~/.ssh/id_ed25519' }), /No approval opens this/],
    ['the command rules, for a file', callAnswer('read', { path: '~/.ssh/id_ed25519' }), /No approval opens this/],
    ['the list of tools', call('pi__terminals__tools__open', { command: 'touch x' }), /switched off for agents/],
    ['the plugin tools', call('pi__control__plugins__switch', { plugins: ['locbt.kit'], on: false }), /Nobody can allow an agent to do that/],
    ['a command that asks as well', callAnswer('bash', { command: 'git push; cat ~/.ssh/id_ed25519' }), /No approval opens this/],
  ];
  const session = await started(...cases.map(([, answer]) => answer));
  const answers = await texts(session);
  for (const [index, [name, , says]] of cases.entries()) assert.match(answers[index]!, says, name);
  assert.deepEqual(await who.asked(session, 0), []);
});

test('calls switched off after the yes and before the start: an approved tool other than the four does not run either', async () => {
  const commands = await world.server.host.registry(ServerCommands, context);
  const refuse = (on: boolean) => commands.value.get('locbt-kit-waiting-calls')!.run(context, { do: 'refuse', on });
  const shelf = await plugin('switched');
  await shelf.code('first');
  const session = await started(APPLY);
  const [asked] = await who.asked(session);
  await front.quiet();
  await refuse(true);
  try {
    await who.answer(asked!.request, true);
    assert.match((await texts(session))[0]!, /every call is refused at the moment/);
    assert.match((await world.run([callAnswer('bash', { command: 'pi-light-kit-gate-probe' })]))[0]!.text, /every call is refused at the moment/);
  } finally {
    await refuse(false);
  }
  assert.equal(shelf.ran(), undefined);
});

/** A world whose copy of the kit has these changes in its files below hosts/roam. */
const changedWorld = (changes: readonly (readonly [file: string, from: string, to: string])[]) => World.start({
  questions: 'open', prepare: async ({ kit }) => {
    for (const [file, from, to] of changes) {
      const path = join(kit, 'hosts/roam', file);
      const text = await readFile(path, 'utf8');
      assert.equal(text.split(from).length, 2, from);
      await writeFile(path, text.replace(from, () => to));
    }
  },
});

test('an answer that cannot be looked up in time leaves the call waiting, and it runs once the server answers', async () => {
  const hang = join(await world.newFolder('hang'), 'hang');
  await writeFile(hang, '');
  const slow = await changedWorld([
    ['approvals/server-part.ts', 'const known = await questions.get({ request }, ctx);',
      `while (existsSync(${JSON.stringify(hang)})) await new Promise((resolve) => setTimeout(resolve, 100));\n        const known = await questions.get({ request }, ctx);`],
    ['approvals/server-part.ts', "import { kitPlugin } from '../../../plugin.ts';", "import { existsSync } from 'node:fs';\nimport { kitPlugin } from '../../../plugin.ts';"],
  ]);
  try {
    const there = people(slow);
    const session = await slow.session([callAnswer('bash', { command: 'env A=1 touch slow.txt' }), 'Done.']);
    await slow.send(session);
    const [asked] = await there.asked(session);
    await there.answer(asked!.request, true);
    // Longer than the gate gives one look.
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    assert.deepEqual(await slow.results(session), []);
    await rm(hang);
    await slow.finished(session);
    assert.ok(slow.made('slow.txt'));
  } finally {
    await slow.close();
  }
});

test('a question that cannot be written down in time blocks the call and is withdrawn', async () => {
  const slow = await changedWorld([
    ['approvals/server-part.ts', 'await questions.add({ request, session, type, ...about }, ctx);', 'await new Promise((resolve) => setTimeout(resolve, 8_000)); await questions.add({ request, session, type, ...about }, ctx);'],
  ]);
  try {
    const session = await slow.session([callAnswer('bash', { command: 'env A=1 touch unwritten.txt' }), 'Done.']);
    await slow.send(session);
    const there = people(slow);
    const [asked] = await there.asked(session);
    assert.match((await slow.finished(session))[0]!.text, /took longer than 5 seconds/);
    await eventually('the question is withdrawn', async () => (await there.read(asked!.request)).outcome?.kind === 'closed');
    assert.ok(!slow.made('unwritten.txt'));
  } finally {
    await slow.close();
  }
});
