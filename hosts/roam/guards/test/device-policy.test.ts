// The kit named by a device policy, as it has to be installed: nobody switches it off, and a broken or missing kit
// leaves no session running without guards. The first server trusts the test's own user as its administrator; the last
// test uses Pi Roam's real rules, with files that belong to root.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ControlPlugins } from '@earendil-works/pi-roam/v1/control';
import { callAnswer, context, eventually, KIT, World } from './world.ts';

const run = promisify(execFile);
const BLOCKED = /needs a person's approval because it names the pi-roam command/;
/** A call only the gate stops: harmless when it runs all the same. */
const gated = (file: string) => callAnswer('bash', { command: `touch ${file} # pi-roam` });

let world: World;
before(async () => {
  world = await World.start({ kitFrom: 'device policy' });
});
after(() => world?.close());

test('the policy loads the gate, and not even the owner can switch it off', async () => {
  const [result] = await world.run([gated('policy.txt')]);
  assert.match(result!.text, BLOCKED);
  const answer = await world.asOwner(async (ctx) => (await ctx.get(ControlPlugins, {})).switch!({ plugins: ['locbt.kit'], on: false }, ctx));
  assert.equal(answer.kind, 'refused');
  assert.match((await world.run([gated('policy.txt')]))[0]!.text, BLOCKED);
  assert.ok(!world.made('policy.txt'));
});

test('with broken code, a running session keeps its gate, no new one starts, and a repaired kit starts them again', async () => {
  const worker = join(world.kit, 'worker.ts');
  const running = await world.session([gated('running.txt'), 'Done.', gated('running.txt'), 'Done.']);
  await world.send(running);
  await world.finished(running);
  await rename(worker, `${worker}.kept`);
  for (const [name, code] of [
    ['throws', "import { defineFacet } from '@earendil-works/pi-roam/v1';\nexport default defineFacet(() => { throw new Error('broken'); });\n"],
    ['does-not-build', 'export default {{{'],
  ] as const) {
    await writeFile(worker, code);
    await world.server.apply(context);
    const fresh = await world.session([callAnswer('bash', { command: `touch ${name}.txt` }), 'Done.']);
    // It waits for a worker that never comes.
    const sent = world.send(fresh).catch(() => {});
    await eventually(`${name}: the new session's worker failed`, async () => (await world.server.workers(context))[fresh]?.status === 'failed');
    assert.ok(!world.made(`${name}.txt`));
    void sent;
  }
  await world.send(running);
  await eventually('the running session went on', async () => (await world.results(running)).length === 2);
  for (const { text } of await world.results(running)) assert.match(text, BLOCKED);

  await rename(`${worker}.kept`, worker);
  await world.server.apply(context);
  assert.match((await world.run([gated('repaired.txt')]))[0]!.text, BLOCKED);
});

test('without the kit folder the server does not start', async () => {
  await rename(world.kit, `${world.kit}-gone`);
  await assert.rejects(world.server.restart(context), /pi-light-kit/);
});

test('by its real rules, Pi Roam takes the kit only when it and every folder above it are root\'s', async (t) => {
  const isolated = ['--map-root-user', '--map-auto', '--mount', '--pid', '--net', '--fork'];
  const possible = await run('unshare', [...isolated, 'true']).then(() => true, () => false);
  if (!possible) return t.skip('this machine lets no ordinary user make a system of its own (unshare)');
  const root = await world.newFolder('system');
  const kit = join(await world.newFolder('root-kit'), 'pi-light-kit');
  await mkdir(kit);
  // Only what the plugin is built from: this test starts no session.
  await run('cp', ['-r', ...['plugin.json', 'plugin.ts', 'server.ts', 'web.tsx', 'worker.ts', 'package.json', 'README.md', 'hosts'].map((file) => join(KIT, file)), kit]);
  const script = fileURLToPath(new URL('./root-policy.sh', import.meta.url));
  const { stdout } = await run('unshare', [...isolated, 'sh', script, root, join(KIT, 'node_modules'), kit, process.execPath]);
  const part = (name: string) => stdout.split('== ').find((text) => text.startsWith(name)) ?? '';

  const healthy = part('root owns the kit');
  assert.match(healthy, /start: 0/);
  assert.match(healthy, /locbt\.kit +required +\/opt\/pi-light-kit/);
  assert.match(healthy, /locbt\.kit is required: .*device policy[\s\S]*off: 1/);
  assert.match(part('the user owns the kit'), /\/opt\/pi-light-kit is owned by uid 1000, mode \d+: not owned by root[\s\S]*start: 1/);
  assert.match(part('others may write above the kit'), /\/opt is owned by uid 0, mode 777: others may write it[\s\S]*start: 1/);
  assert.match(part('the kit is gone'), /\/opt\/pi-light-kit is missing[\s\S]*start: 1/);
});
