// The kit loads in Pi Roam. `pi-roam plugin check` alone does not say so: it accepts a plugin that then fails to load.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { PROBE, probeAnswer } from '../self-check.ts';
import { callAnswer, context, eventually, KIT, World } from './world.ts';

const PI_ROAM = join(KIT, 'node_modules/@earendil-works/pi-roam/dist/pi-roam.js');
const check = (folder: string) => promisify(execFile)(process.execPath, [PI_ROAM, 'plugin', 'check', folder]);
const json = (file: string) => JSON.parse(readFileSync(join(KIT, file), 'utf8'));

test('both manifests of the kit say the same, and the peer is the tested Pi Roam', () => {
  const [plugin, pack] = [json('plugin.json'), json('package.json')];
  assert.equal(plugin.version, pack.version);
  assert.equal(plugin.description, pack.description);
  assert.ok(pack.keywords.includes('pi-package') && pack.keywords.includes('pi-roam-plugin'));
  const [major, minor] = pack.devDependencies['@earendil-works/pi-roam'].split('.');
  assert.equal(pack.peerDependencies['@earendil-works/pi-roam'], `~${major}.${minor}.0`);
  assert.equal(pack.peerDependenciesMeta['@earendil-works/pi-roam'].optional, true);
});

test('the kit passes the check, and loads in the server and in a session', async () => {
  const world = await World.start({ prepare: async ({ kit }) => void (await check(kit)) });
  try {
    const [result] = await world.run([callAnswer('bash', { command: 'touch loaded.txt && : pi-roam' })]);
    assert.match(result!.text, /needs a person's approval/);
    assert.deepEqual(world.server.errors, []);
  } finally {
    await world.close();
  }
});

test('an entry file that imports what Pi Roam cannot build passes the check, and a session shows that it does not load', async () => {
  const world = await World.start({
    prepare: async ({ kit }) => {
      const worker = join(kit, 'worker.ts');
      // This file finds the skills with `import.meta`.
      await writeFile(worker, `import { stageLoadText } from './extensions/workflow-routing/routing-text.ts';\nconsole.log(stageLoadText);\n${await readFile(worker, 'utf8')}`);
      await check(kit);
    },
  });
  try {
    const session = await world.session(['Done.']);
    void world.send(session).catch(() => {});
    await eventually('the session has no worker', async () => (await world.server.workers(context))[session]?.status === 'failed');
  } finally {
    await world.close();
  }
});

test('the probe tells a gate that is not there, and one that is not whole, from a healthy one', async () => {
  const readme = readFileSync(join(KIT, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(readme.includes(PROBE) && readme.includes(probeAnswer('<version>', [])));
  const { version } = json('plugin.json');
  for (const [change, says] of [
    [(code: string) => code, probeAnswer(version, [])],
    // Pi Roam loads both of these without a word.
    [() => "import { defineFacet } from '@earendil-works/pi-roam/v1';\nexport default defineFacet(() => {});\n", 'command not found'],
    [
      (code: string) => code.replace('gateExtension({', '((gate) => ({ ...gate, wraps: gate.wraps!.slice(3, -1) }))(gateExtension({').replace('askPeople(session, leftovers, () => bell.ring()))),\n      })', '$&)'),
      probeAnswer(version, ['the lock on read', 'the lock on write', 'the lock on edit', 'the lock on 1 other tools']),
    ],
  ] as const) {
    const world = await World.start({
      prepare: async ({ kit }) => {
        const worker = join(kit, 'worker.ts');
        await writeFile(worker, change(await readFile(worker, 'utf8')));
      },
    });
    try {
      const [result] = await world.run([callAnswer('bash', { command: PROBE })]);
      assert.ok(result!.text.includes(says), result!.text);
      assert.deepEqual(world.server.errors, []);
    } finally {
      await world.close();
    }
  }
});
