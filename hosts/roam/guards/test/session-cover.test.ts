// What "Allow in this session" would cover: which folders are never offered, and what must stay the same. On throwaway
// folders; nothing is run.
import assert from 'node:assert/strict';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { JsonObject } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { covers } from '../../approvals/contract.ts';
import { type Places, realPlace } from '../roam-settings.ts';
import { checkRules } from '../rules/check.ts';
import { mayCover, sessionCover } from '../session-cover.ts';
import type { GuardedTool } from '../tool-rules.ts';
import { context, newFolder } from './world.ts';

let home: string;
let work: string;
before(async () => {
  home = await newFolder('home');
  work = await newFolder('work');
});
after(() => Promise.all([home, work].map((folder) => rm(folder, { recursive: true, force: true }))));

const places = async (): Promise<Places> => ({ home, kit: join(home, 'kit'), requires: [], pi: [join(home, 'running-pi')] });
const at = (folder: string, machine = 'here') => ({ folder, machine }) as unknown as Location;
const KINDS = ['writes outside the working folder'];
const coverOf = (tool: GuardedTool, args: JsonObject, target?: string, { cwd = work, machine = 'here', kinds = KINDS } = {}) =>
  realPlace(cwd, context).then((folder) => sessionCover({ tool, arguments: args, folder, location: at(cwd, machine), target, kinds }, places, context));
const offeredFor = async (target: string, tool: GuardedTool = 'write') => (await coverOf(tool, { path: target }, target)).offered?.files;

test('a folder that is too much to give at once is not offered', async () => {
  for (const folder of ['docs', 'secretive', 'example', 'settings', 'kit/skills', 'running-pi/data', 'project/.pi/x', '.ssh', '.config/gh', '.config/tool', 'locked']) {
    await mkdir(join(home, folder), { recursive: true });
  }
  await writeFile(join(home, 'secretive/.env.local'), '');
  await writeFile(join(home, 'example/.env.example'), '');
  await writeFile(join(home, 'settings/.pikitignore'), '');
  await chmod(join(home, 'locked'), 0);
  const above = home.slice(0, home.lastIndexOf('/'));
  for (const folder of [
    '', '/etc', '/etc/app', '/usr/local/share', '/var/lib/x', '/opt/app', '/boot', '/Library/Preferences', '/run/user/1000', home, above,
    ...['secretive', 'settings', 'kit', 'kit/skills', 'running-pi/data', 'project', 'project/.pi/x', 'project/.pi', '.ssh', '.gnupg/deep', '.config', '.config/gh', '.config/pi/skills',
      '.local/share', '.local/state', '.pi/agent', '.claude', '.codex', 'Library', 'Library/Application Support/Some Browser', 'locked'].map((name) => join(home, name)),
  ]) assert.equal(await offeredFor(`${folder}/file.txt`), undefined, folder || '/');
  await chmod(join(home, 'locked'), 0o700);
  for (const folder of [...['docs', 'example', 'still-to-be-made', '.config/tool'].map((name) => join(home, name)), '/srv/files', '/run/media/disk']) {
    assert.deepEqual(await offeredFor(`${folder}/file.txt`), { folder, changes: true }, folder);
  }
  assert.deepEqual(await offeredFor(join(home, 'docs/file.txt'), 'read'), { folder: join(home, 'docs'), changes: false });
});

test('files: writing and editing are one group, reading another, and each holds for its machine and folder alone', async () => {
  const { offered } = await coverOf('write', { path: '/srv/a/x' }, '/srv/a/x');
  const covered = async (...call: Parameters<typeof coverOf>) => covers(offered!, (await coverOf(...call)).call);
  assert.ok(await covered('edit', { path: 'elsewhere' }, '/srv/a/deep/y'));
  // Also from another working folder: what counts is where the file is.
  assert.ok(await covered('write', { path: '/srv/a/y' }, '/srv/a/y', { cwd: home }));
  for (const target of ['/srv/ab/x', '/srv/x', '/srv/a', '/srv/A/x']) assert.ok(!(await covered('write', { path: target }, target)), target);
  assert.ok(!(await covered('read', { path: '/srv/a/x' }, '/srv/a/x')));
  assert.ok(!(await covered('write', { path: '/srv/a/x' }, '/srv/a/x', { machine: 'other' })));
  assert.ok(!(await covered('write', { path: '/srv/a/x' }, '/srv/a/x', { kinds: [...KINDS, 'something new'] })));
  assert.ok(!(await covered('bash', { command: 'touch /srv/a/x' })));
});

test('a folder counts for a file only while no folder between them, and none of the two, is too much to give', async () => {
  const folder = join(work, 'given');
  await mkdir(join(folder, 'a/b'), { recursive: true });
  const { offered } = await coverOf('write', { path: 'x' }, join(folder, 'x'));
  const file = join(folder, 'a/b/x');
  const both = async () => {
    const counts = await mayCover(folder, file, await places(), context);
    assert.equal(covers(offered!, (await coverOf('write', { path: 'x' }, file)).call), counts);
    return counts;
  };
  assert.ok(await both());
  for (const place of ['', 'a', 'a/b']) {
    const settings = join(folder, place, '.pikitignore');
    await writeFile(settings, '');
    assert.equal(await both(), false, place);
    await rm(settings);
  }
  // Above the folder it says nothing about this yes.
  await writeFile(join(work, '.pikitignore'), '');
  assert.ok(await both());
  await rm(join(work, '.pikitignore'));
});

test('a command: its text, options, folder and machine, and where a link to the folder leads', async () => {
  const [one, two, link] = [join(work, 'one'), join(work, 'two'), join(work, 'link')];
  await Promise.all([mkdir(one), mkdir(two)]);
  await symlink(one, link);
  const args = { command: 'git clean -n', timeout: 5 };
  const { offered } = await coverOf('bash', args, undefined, { cwd: link });
  const covered = async (...[tool, given, target, rest]: Parameters<typeof coverOf>) => covers(offered!, (await coverOf(tool, given, target, { cwd: link, ...rest })).call);
  assert.ok(await covered('bash', { timeout: 5, command: 'git clean -n' }));
  const others: readonly JsonObject[] = [{ command: 'git clean -n ', timeout: 5 }, { command: 'git clean -n' }, { command: 'git clean -n', timeout: 6 }];
  for (const other of others) assert.ok(!(await covered('bash', other)), JSON.stringify(other));
  assert.ok(!(await covered('bash', args, undefined, { machine: 'other' })));
  assert.ok(!(await covered('bash', args, undefined, { cwd: one })));
  await rm(link);
  await symlink(two, link);
  assert.ok(!(await covered('bash', args)));
});

test('the kinds of reasons: a file tool writes outside, a command to the places its question names, all of them or none', async () => {
  const env = new NodeExecutionEnv({ cwd: work });
  const kinds = async (tool: GuardedTool, args: JsonObject, path?: string) => (await checkRules({ tool, arguments: args, path, env, home }, context)).kinds;
  assert.deepEqual(await kinds('write', { path: '/srv/a' }, '/srv/a'), KINDS);
  assert.deepEqual(await kinds('write', { path: '/srv/b' }, '/srv/b'), KINDS);
  assert.deepEqual(await kinds('bash', { command: 'touch /srv/a /srv/b' }), ['writes to /srv/a', 'writes to /srv/b']);
  assert.deepEqual(await kinds('bash', { command: 'git reset --hard && touch /srv/a' }), ['it throws away work that git cannot bring back (git reset --hard)', 'writes to /srv/a']
    .map((kind) => kind.replace(/^it /, '')));
  assert.equal(await kinds('bash', { command: 'touch /srv/a /srv/b /srv/c /srv/d' }), undefined);
  assert.deepEqual(await kinds('bash', { command: 'ls' }), []);
});
