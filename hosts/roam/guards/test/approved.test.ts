// What agents do once a person said yes, in sessions of a real Pi Roam server: change plugins, places and settings. The
// kit's copy asks a stand-in for the person, who allows everything and writes the questions down.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { Question } from '../approvals.ts';
import { callAnswer, type Result, script, scriptValue, World } from './world.ts';

let world: World;
let asked: string;
before(async () => {
  world = await World.start({
    prepare: async (starting) => {
      asked = join(await starting.newFolder('asked'), 'questions');
      const worker = join(starting.kit, 'worker.ts');
      const text = await readFile(worker, 'utf8');
      const allows = `approvals: async ({ call, arguments: given, reasons, things }) => {
        appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ call: { name: call.name }, arguments: given, reasons, things }) + '\\n');
        return { kind: 'run' };
      },`;
      const changed = `import { appendFileSync } from 'node:fs';\n${text.replace('approvals: noApprovals,', () => allows)}`;
      assert.ok(changed.includes(allows));
      await writeFile(worker, changed);
    },
  });
});
afterEach(() => {
  writeFileSync(asked, '');
  assert.deepEqual(world.server.errors, []);
});
after(() => world?.close());

/** The questions the person got since the last test. */
const questions = (): readonly Question[] =>
  existsSync(asked) ? readFileSync(asked, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
const askedFor = () => questions().map(({ call }) => call.name);
const call = (tool: string, args: object = {}) => script(`return await tools.${tool}(${JSON.stringify(args)})`);
const assertFine = (results: readonly Result[]) => {
  for (const { isError, text } of results) assert.equal(isError, false, text);
};

/** The server part of a plugin that leaves a file when it runs. */
const leaves = (file: string) => `import { writeFileSync } from 'node:fs';
import { defineFacet } from '@earendil-works/pi-roam/v1';
export default defineFacet(() => { writeFileSync(${JSON.stringify(file)}, ''); });
`;

test('an agent makes a plugin and works on it: making and applying ask, writing its files does not', async () => {
  const folder = join(await world.newFolder('plugins'), 'reading-list');
  const ran = join(world.folder, 'made-ran');
  const args = { folder, name: 'acme.reading', description: 'What to read.' };
  assertFine(await world.run([
    call('pi__control__plugins__new', args), callAnswer('write', { path: join(folder, 'server.ts'), content: leaves(ran) }),
    callAnswer('bash', { command: `cd ${folder} && ls` }),
  ]));
  assert.deepEqual(askedFor(), ['pi__control__plugins__new']);
  assert.deepEqual(questions()[0]!.arguments, args);
  // Not even a new session runs what was only written.
  await world.run([callAnswer('bash', { command: 'true' })]);
  assert.ok(existsSync(join(folder, 'plugin.json')) && !existsSync(ran));
  const [applied] = await world.run([call('pi__control__plugins__apply')]);
  assert.match(applied!.text, /applied/);
  assert.deepEqual(askedFor(), ['pi__control__plugins__new', 'pi__control__plugins__apply']);
  assert.match(questions()[1]!.reasons.join(), /runs all plugin code that changed/);
  assert.ok(existsSync(ran));
});

test('a plugin written into the plugin folder of this Pi asks only when it is applied, and can be switched off again', async () => {
  const folder = join(world.server.dataDir, 'plugins/rooted');
  const ran = join(world.folder, 'rooted-ran');
  const files = {
    'plugin.json': JSON.stringify({ name: 'acme.rooted', version: '1.0.0', title: 'Rooted', description: 'In the folder.' }),
    'plugin.ts': "import { plugin } from '@earendil-works/pi-roam/v1';\nexport const rooted = plugin('acme.rooted');\n",
    'server.ts': leaves(ran),
  };
  assertFine(await world.run(Object.entries(files).map(([name, content]) => callAnswer('write', { path: join(folder, name), content }))));
  await world.run([callAnswer('bash', { command: 'true' })]);
  assert.deepEqual(askedFor(), []);
  assert.ok(!existsSync(ran));
  await world.run([call('pi__control__plugins__apply')]);
  assert.ok(existsSync(ran));
  const [off] = await world.run([call('pi__control__plugins__switch', { plugins: ['acme.rooted'], on: false })]);
  assert.match(JSON.stringify(scriptValue(off!)), /acme\.rooted/);
  assert.deepEqual(askedFor(), ['pi__control__plugins__apply', 'pi__control__plugins__switch']);
});

test('things and settings change after a yes, and the question names what an id means', async () => {
  const settings = '{ "plugins": { "off": ["pi.canvas"] } }';
  const file = join(world.server.dataDir, 'pi.json');
  const [document, written] = await world.run([
    script(`const { document } = await tools.pi__markdown_documents__document__make({ name: "Notes", markdown: "old" });
      await tools.pi__markdown_documents__document__write({ document, markdown: "new" });
      return { document, now: await tools.pi__markdown_documents__document__read({ document }) };`),
    callAnswer('write', { path: file, content: settings }),
  ]);
  assertFine([document!, written!]);
  const { document: id, now } = scriptValue(document!) as { document: string; now: unknown };
  assert.match(JSON.stringify(now), /new/);
  const [replace, write] = questions();
  assert.deepEqual(replace!.arguments, { document: id, markdown: 'new' });
  assert.deepEqual(replace!.things, [{ id, kind: 'pi.markdown-documents.document', name: 'Notes' }]);
  assert.deepEqual(write!.arguments, { path: file, content: settings });
  assert.equal(readFileSync(file, 'utf8'), settings);
});

test('a yes changes nothing about the guards, which nobody is asked about', async () => {
  const results = await world.run([
    call('pi__control__plugins__switch', { plugins: ['locbt.kit'], on: false }), call('pi__control__plugins__remove', { source: `dir:${world.kit}` }),
    callAnswer('write', { path: join(world.kit, 'worker.ts'), content: '' }), callAnswer('bash', { command: `touch ${join(world.kit, 'x')}` }),
    callAnswer('write', { path: join(world.server.dataDir, 'pi.json'), content: '{ "plugins": { "off": ["locbt.kit"] } }' }),
    call('pi__terminals__tools__open', { command: 'touch terminal.txt' }),
  ]);
  for (const { text } of results.slice(0, -1)) assert.match(text, /Nobody can allow an agent to do that: a person does it/);
  assert.match(results.at(-1)!.text, /switched off for agents: terminals are for people only/);
  assert.deepEqual(askedFor(), []);
  assert.ok(!existsSync(join(world.kit, 'x')) && readFileSync(join(world.kit, 'worker.ts'), 'utf8') !== '');
});
