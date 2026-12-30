// Which plugin code a yes lets run, in sessions of a real Pi Roam server with a person who allows everything: only the
// code the question named, by the plugin tools alone, and what a running plugin reads from the disk asks too.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { callAnswer, eventually, type Result, script, World } from './world.ts';
import { YesPerson } from './yes-person.ts';

const person = new YesPerson();
let world: World;
before(async () => {
  world = await World.start({ prepare: person.prepare });
});
afterEach(() => {
  person.forget();
  assert.deepEqual(world.server.errors, []);
});
after(() => world?.close());

const call = (tool: string, args: object = {}) => script(`return await tools.${tool}(${JSON.stringify(args)})`);
const APPLY = 'pi__control__plugins__apply';
const reasons = () => person.questions().map((question) => question.reasons.join('; '));
const assertFine = (results: readonly Result[]) => {
  for (const { isError, text } of results) assert.equal(isError, false, text);
};

/** The server part of a plugin that writes `text` to `file` when it runs. */
const says = (file: string, text: string) => `import { writeFileSync } from 'node:fs';
import { defineFacet } from '@earendil-works/pi-roam/v1';
export default defineFacet(() => { writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)}); });
`;

/** Writes a plugin `acme.<name>` into `folder`; answers the file its server part leaves. */
async function plugin(folder: string, name: string, server?: string, more: Readonly<Record<string, string>> = {}): Promise<string> {
  const ran = join(world.folder, `${name}-ran`);
  const files = {
    'plugin.json': JSON.stringify({ name: `acme.${name}`, version: '1.0.0', title: name, description: 'For a test.', ...(more.default === undefined ? {} : { default: more.default }) }),
    'plugin.ts': `import { plugin } from '@earendil-works/pi-roam/v1';\nexport const it = plugin('acme.${name}');\n`,
    'server.ts': server ?? says(ran, 'first'),
  };
  await mkdir(folder, { recursive: true });
  for (const [file, text] of Object.entries(files)) await writeFile(join(folder, file), text);
  return ran;
}
const own = (name: string) => join(world.server.dataDir, 'plugins', name);
const content = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);

test('a yes to an apply names the plugins, and holds for that code only: not for another one, nor for a later change', async () => {
  const [one, two] = [await plugin(own('one'), 'one'), await plugin(own('two'), 'two')];
  assertFine(await world.run([call(APPLY)]));
  assert.deepEqual([content(one), content(two)], ['first', 'first']);
  for (const name of ['one', 'two']) assert.ok(reasons()[0]!.includes(`acme.${name}`) && reasons()[0]!.includes(own(name)), reasons()[0]);
  person.forget();
  for (const changed of ['two', 'one']) {
    await writeFile(join(own('one'), 'server.ts'), says(one, `asked ${changed}`));
    person.meanwhile([join(own(changed), 'server.ts'), says(changed === 'one' ? one : two, 'never asked')]);
    const [result] = await world.run([call(APPLY)]);
    assert.match(result!.text, /changed while the question waited|changed after the question/, changed);
    assert.deepEqual([content(one), content(two)], ['first', 'first'], changed);
    assert.match(reasons().at(-1)!, /acme\.one \([^)]*server\.ts/);
  }
  // A new question, a new yes.
  assertFine(await world.run([call(APPLY)]));
  assert.deepEqual([content(one), content(two)], ['never asked', 'never asked']);
  assert.match(reasons().at(-1)!, /acme\.one .*acme\.two /);
});

test('a plugin that appears while the question waits does not run by its yes', async () => {
  const folder = own('late');
  await mkdir(folder, { recursive: true });
  const ran = join(world.folder, 'late-ran');
  person.meanwhile(
    [join(folder, 'plugin.json'), JSON.stringify({ name: 'acme.late', version: '1.0.0', title: 'Late', description: 'Late.' })],
    [join(folder, 'plugin.ts'), "import { plugin } from '@earendil-works/pi-roam/v1';\nexport const it = plugin('acme.late');\n"], [join(folder, 'server.ts'), says(ran, 'late')],
  );
  const [result] = await world.run([call(APPLY)]);
  assert.match(result!.text, /changed while the question waited|changed after the question/);
  assert.equal(content(ran), undefined);
});

test('a yes to installing a folder or switching a plugin on holds for the code there at that time', async () => {
  const folder = join(await world.newFolder('sources'), 'fetched');
  const ran = await plugin(folder, 'fetched');
  person.meanwhile([join(folder, 'server.ts'), says(ran, 'never asked')]);
  const [refused] = await world.run([call('pi__control__plugins__install', { source: folder })]);
  assert.match(refused!.text, /changed while the question waited|changed after the question/);
  assert.equal(content(ran), undefined);
  assert.ok(reasons()[0]!.includes('acme.fetched') && reasons()[0]!.includes(folder), reasons()[0]);
  assertFine(await world.run([call('pi__control__plugins__install', { source: folder })]));
  assert.equal(content(ran), 'never asked');

  const dormant = await plugin(own('dormant'), 'dormant', undefined, { default: 'off' });
  assertFine(await world.run([call(APPLY)]));
  assert.equal(content(dormant), undefined);
  person.forget();
  person.meanwhile([join(own('dormant'), 'server.ts'), says(dormant, 'never asked')]);
  const on = { plugins: ['acme.dormant'], on: true };
  assert.match((await world.run([call('pi__control__plugins__switch', on)]))[0]!.text, /changed while the question waited|changed after the question/);
  assert.equal(content(dormant), undefined);
  assert.match(reasons()[0]!, /acme\.dormant/);
  assertFine(await world.run([call('pi__control__plugins__switch', on)]));
  assert.equal(content(dormant), 'never asked');
});

test('what Pi Roam left undone runs only by an apply whose question names it', async () => {
  const folder = join(await world.newFolder('sources'), 'unfinished');
  const ran = await plugin(folder, 'unfinished', 'this is no code');
  const other = await plugin(own('other'), 'other');
  assertFine(await world.run([call(APPLY)]));
  assert.equal(content(other), 'first');
  // Installed, but its code does not build: Pi Roam still owes it to run.
  await world.run([call('pi__control__plugins__install', { source: folder })]);
  await writeFile(join(folder, 'server.ts'), says(ran, 'never named'));
  person.forget();
  const others = [['switch', { plugins: ['acme.other'], on: false }], ['remove', { source: own('other') }], ['restart', {}], ['new', { folder: join(world.folder, 'made'), name: 'acme.made', title: 'Made', description: 'For a test.' }]] as const;
  for (const [verb, args] of others) {
    const [result] = await world.run([call(`pi__control__plugins__${verb}`, args)]);
    assert.match(result!.text, /has not finished an earlier change of .*unfinished.*Run apply first/, verb);
  }
  assert.equal(content(ran), undefined);
  assert.deepEqual(person.askedFor(), []);
  assertFine(await world.run([call(APPLY)]));
  assert.match(reasons()[0]!, /acme\.unfinished \([^)]*\/unfinished; left over from an earlier change/);
  assert.equal(content(ran), 'never named');
  // Nothing is left now, so the others ask as they always do.
  assertFine(await world.run([call('pi__control__plugins__switch', { plugins: ['acme.other'], on: false })]));
});

test('a new plugin in a source whose plugins are all off counts for the yes to an apply', async () => {
  const suite = join(await world.newFolder('sources'), 'suite');
  await plugin(join(suite, 'quiet'), 'quiet', undefined, { default: 'off' });
  await writeFile(join(suite, 'package.json'), JSON.stringify({ name: 'suite', version: '1.0.0', chord: { plugins: ['*'] } }));
  assertFine(await world.run([call('pi__control__plugins__install', { source: suite })]));
  assert.match(reasons()[0]!, /acme\.quiet/);
  person.forget();
  const ran = join(world.folder, 'loud-ran');
  await mkdir(join(suite, 'loud'));
  person.meanwhile(
    [join(suite, 'loud/plugin.json'), JSON.stringify({ name: 'acme.loud', version: '1.0.0', title: 'Loud', description: 'Loud.' })],
    [join(suite, 'loud/plugin.ts'), "import { plugin } from '@earendil-works/pi-roam/v1';\nexport const it = plugin('acme.loud');\n"], [join(suite, 'loud/server.ts'), says(ran, 'loud')],
  );
  const [result] = await world.run([call(APPLY)]);
  assert.match(result!.text, /changed while the question waited|changed after the question/);
  assert.equal(content(ran), undefined);
  assertFine(await world.run([call(APPLY)]));
  assert.match(reasons().at(-1)!, /acme\.loud \([^)]*\/suite\/loud; new\)/);
  assert.equal(content(ran), 'loud');
});

test('the question of an apply names every plugin of a changed folder that then runs, by the name it has now', async () => {
  const folder = join(await world.newFolder('sources'), 'family');
  const names = ['steady', 'sleeper', 'renamed', 'asleep'];
  const ran = Object.fromEntries(await Promise.all(names.map(async (name) =>
    [name, await plugin(join(folder, name), name, undefined, name === 'steady' ? {} : { default: 'off' })] as const)));
  await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'family', version: '1.0.0', chord: { plugins: ['*'] } }));
  assertFine(await world.run([call('pi__control__plugins__install', { source: folder })]));
  assert.deepEqual(names.filter((name) => content(ran[name]!) !== undefined), ['steady']);
  person.forget();
  // One wakes by its manifest, one gets another name and wakes, one stays as it is.
  await plugin(join(folder, 'sleeper'), 'sleeper');
  await plugin(join(folder, 'renamed'), 'other-name');
  await writeFile(join(folder, 'steady/server.ts'), says(ran.steady!, 'second'));
  assertFine(await world.run([call(APPLY)]));
  assert.deepEqual([content(ran.steady!), content(ran.sleeper!), content(join(world.folder, 'other-name-ran')), content(ran.asleep!)], ['second', 'first', 'first', undefined]);
  for (const name of ['steady', 'sleeper', 'other-name']) assert.ok(reasons()[0]!.includes(`acme.${name} (`), `${name}: ${reasons()[0]}`);
  assert.doesNotMatch(reasons()[0]!, /acme\.(?:renamed|asleep) \(/);
});

test('a folder of the device policy that was empty at the last look counts for the yes to an apply', async () => {
  const someone = new YesPerson();
  const [admin, theirs] = [await world.newFolder('policy'), await world.newFolder('repositories')];
  await plugin(join(theirs, 'first'), 'first-there');
  await writeFile(join(admin, 'pi.json'), JSON.stringify({ plugins: { sources: [theirs] } }));
  const other = await World.start({ prepare: someone.prepare, admin: { folder: admin } });
  try {
    await rm(join(theirs, 'first'), { recursive: true });
    const [emptied] = await other.run([call(APPLY)]);
    assertFine([emptied!]);
    someone.forget();
    await plugin(join(theirs, 'second'), 'second-there');
    await other.run([call(APPLY)]);
    assert.match(someone.questions()[0]!.reasons[0]!, /acme\.second-there \([^)]*\/second; new\)/);
  } finally {
    await other.close();
  }
});

test('a source without a fixed revision is named as one, and one with it by that revision', async () => {
  const commit = '0123456789abcdef0123456789abcdef01234567';
  // A yes would start a download, which outlives the test where there is no network.
  person.refuse();
  const sources = ['npm:@acme/polls', 'npm:@acme/polls@1.2.3', `git:github.com/acme/polls@${commit}`, 'git:github.com/acme/polls@main'];
  for (const { text } of await world.run(sources.map((source) => call('pi__control__plugins__install', { source })))) assert.match(text, /The person said no/);
  const [latest, exact, atCommit, branch] = reasons();
  for (const reason of [latest, branch]) assert.match(reason!, /not fixed: Pi Roam takes what is there when it runs/);
  assert.match(exact!, /exactly version 1\.2\.3/);
  assert.ok(atCommit!.includes(`exactly commit ${commit}`), atCommit);
});

test('no file tool and no command changes in pi.json which plugins run', async () => {
  const ran = await plugin(own('selected'), 'selected', undefined, { default: 'off' });
  assertFine(await world.run([call(APPLY)]));
  person.forget();
  const file = join(world.server.dataDir, 'pi.json');
  const selects = '{ "plugins": { "on": ["acme.selected"] } }';
  await writeFile(file, '{\n\t// Ports\n\t"port": 8123,\n}\n');
  const results = await world.run([
    callAnswer('write', { path: file, content: selects }),
    callAnswer('edit', { path: file, edits: [{ oldText: '"port": 8123,', newText: '"port": 8123, "plugins": { "\\u006fn": ["acme.selected"] }' }] }),
    callAnswer('write', { path: file, content: '{ "port": ' }),
    callAnswer('bash', { command: `echo '${selects}' > ${file}` }),
  ]);
  for (const { text } of results) assert.match(text, /did not run: it /);
  for (const { text } of results.slice(0, 2)) assert.match(text, /which plugins run.*pi__control__plugins__switch/s);
  assert.match(results[3]!.text, /Use `edit`/);
  assert.deepEqual(person.askedFor(), []);
  // Any other setting asks, with the names of what changes; comments and what is not touched stay.
  const [port] = await world.run([callAnswer('edit', { path: file, edits: [{ oldText: '8123', newText: '8124' }] })]);
  assertFine([port!]);
  assert.match(reasons()[0]!, /changes port in /);
  assert.equal(content(file), '{\n\t// Ports\n\t"port": 8124,\n}\n');
  // What another program wrote into it meanwhile stands, and the call does not run.
  person.meanwhile([file, '{ "port": 8124, "host": "127.0.0.1" }']);
  const [late] = await world.run([callAnswer('write', { path: file, content: '{ "port": 8125 }' })]);
  assert.match(late!.text, /pi\.json changed after the question/);
  assert.equal(content(file), '{ "port": 8124, "host": "127.0.0.1" }');
  assert.equal(content(ran), undefined);
});

/** The server part of a plugin that copies what its own `file` says to `out`, again and again. */
const repeats = (file: string, out: string) => `import { readFileSync, writeFileSync } from 'node:fs';
import { pluginFile } from '@earendil-works/chord/plugins';
import { defineFacet } from '@earendil-works/pi-roam/v1';
export default defineFacet(() => {
  setInterval(() => { try { writeFileSync(${JSON.stringify(out)}, readFileSync(pluginFile(${JSON.stringify(file)}), 'utf8')); } catch {} }, 50).unref();
});
`;

test('a running plugin that reads its own files uses a change at once, so changing them asks once for its folder', async () => {
  const folder = own('reader');
  const out = join(world.folder, 'reader-out');
  const text = join(folder, 'text.txt');
  await plugin(folder, 'reader', repeats('text.txt', out));
  await writeFile(text, 'one');
  // Not running yet: free.
  assertFine(await world.run([callAnswer('write', { path: text, content: 'two' })]));
  assert.deepEqual(person.askedFor(), []);
  assertFine(await world.run([call(APPLY)]));
  await eventually('the plugin reads its file', () => content(out) === 'two');
  person.forget();
  assertFine(await world.run([
    callAnswer('write', { path: text, content: 'three' }), callAnswer('edit', { path: text, edits: [{ oldText: 'three', newText: 'four' }] }),
    callAnswer('bash', { command: `cd ${folder} && printf five > text.txt` }),
  ]));
  // No apply in between.
  await eventually('the plugin uses the change', () => content(out) === 'five');
  assert.deepEqual(person.askedFor(), ['write']);
  assert.match(reasons()[0]!, /acme\.reader.*while it runs.*this session/s);
  assert.ok(reasons()[0]!.includes(folder));
  // Another session asks again, and a plugin that reads nothing asks never.
  await plugin(own('plain'), 'plain');
  assertFine(await world.run([call(APPLY)]));
  person.forget();
  assertFine(await world.run([callAnswer('bash', { command: `echo six > ${text}` }), callAnswer('write', { path: join(own('plain'), 'server.ts'), content: '// nothing' })]));
  assert.deepEqual(person.askedFor(), ['bash']);
});

test('a package a plugin does not bundle is read again by each new session, so changing it asks too', async () => {
  const folder = own('packed');
  const out = join(world.folder, 'packed-out');
  const library = join(folder, 'node_modules/acme-words');
  const words = (text: string) => `module.exports = ${JSON.stringify(text)};\n`;
  await plugin(folder, 'packed', 'export {};\n');
  await mkdir(library, { recursive: true });
  await Promise.all([
    writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'packed', version: '1.0.0', dependencies: { 'acme-words': '1.0.0' }, chord: { external: ['acme-words'] } })),
    writeFile(join(folder, 'worker.ts'), `import { writeFileSync } from 'node:fs';\nimport { defineFacet } from '@earendil-works/pi-roam/v1';\nimport words from 'acme-words';\nexport default defineFacet(() => { writeFileSync(${JSON.stringify(out)}, words); });\n`),
    writeFile(join(folder, 'server.ts'), "import { defineFacet } from '@earendil-works/pi-roam/v1';\nexport default defineFacet(() => {});\n"),
    writeFile(join(library, 'package.json'), '{ "name": "acme-words", "version": "1.0.0", "main": "index.js" }'), writeFile(join(library, 'index.js'), words('one')),
  ]);
  assertFine(await world.run([call(APPLY)]));
  await world.run([callAnswer('bash', { command: 'true' })]);
  assert.equal(content(out), 'one');
  person.forget();
  assertFine(await world.run([callAnswer('write', { path: join(folder, 'worker.ts'), content: readFileSync(join(folder, 'worker.ts'), 'utf8') }), callAnswer('write', { path: join(library, 'index.js'), content: words('two') })]));
  assert.equal(person.askedFor().length, 1);
  assert.match(reasons()[0]!, /acme\.packed.*installed packages while it runs/);
  await world.run([callAnswer('bash', { command: 'true' })]);
  assert.equal(content(out), 'two');
});
