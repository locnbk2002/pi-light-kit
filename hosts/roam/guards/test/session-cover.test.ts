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
import { COMMAND_RULES, SECRET_FILES, SECRET_FOLDERS } from '../rules/command-rules.ts';
import { namesOnceOnly } from '../rules/once-only.ts';
import { onlyUnclear } from '../rules/unclear.ts';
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

test('a command that is the owner\'s only because nobody can tell what it does may be allowed; what is asked about each time may not', async () => {
  const env = new NodeExecutionEnv({ cwd: work });
  const mayLast = async (command: string) => {
    const { verdict, risks, kinds } = await checkRules({ tool: 'bash', arguments: { command }, path: undefined, env, home }, context);
    assert.equal(verdict, 'ask', command);
    assert.ok(risks.length > 0, command);
    return onlyUnclear(risks) && kinds !== undefined;
  };
  for (const command of [
    'cd $1', 'rm "$X"', 'W=$(mktemp -d); cd "$W" && npm test', 'git -C $DIR status', 'case $x in a) ls;; esac', '$X --version', 'eval "$X"', 'sh -c "$X"',
    'for f in $(cat list); do rm "$f"; done', 'NODE_OPTIONS="--require ./x.js" npm test', 'LD_PRELOAD=./x.so ls', 'cat list | sh',
  ]) assert.ok(await mayLast(command), command);
  for (const command of [
    // It names, or may turn out to be, what is asked about each time.
    'cd $1 && git push', '$X push', 'git $X', 'gh "$X"', 'npm $X', 'docker $X', 'cat list | xargs git', 'G=$(which git); $G push origin main', 'eval "$X merge"', '$X publish', '$X deploy-all', 'cd $1 && gh release create v1',
    'cd $1 && npm publish', 'cd $1 && kubectl apply -f x', '$X apply', 'cd $1 && sudo ls', 'cd $1 && gh pr merge 3', 'cd $1 && cat .env', 'cd $1 && gh auth token', '$X auth token', 'eval "$X login"',
    // Known well, and never for a whole session.
    'ssh host ls', 'cd $1 && ssh host ls', 'X=ssh; $X host ls', 'gh api -X PUT repos/a/b/pulls/3/merge', 'gh extension install a/b', 'npm install -g x', 'cd $1 && brew install x', 'node vet-codex.mjs', 'cd $1 && gh repo delete a/b',
  ]) assert.ok(!(await mayLast(command)), command);
});

/** The ways to write one of `options`: as it is, with a value, in a group, shortened, and by a word the shell fills in. */
const spellings = (options: readonly string[] = ['']) => options.flatMap((option) => [
  option, ...(/^-[A-Za-z]$/.test(option) ? [`-i${option[1]}`, `${option}value`, `-i$X`, '-{i,X}', '$X', '`echo a`', '-`echo a`', '"-i`echo a`"'] : []), ...(/^--[a-z-]{5,}$/.test(option) ? [option.slice(0, 5), `${option}=x`, '"$X"'] : []),
]);

test('every rule with a risk and every secret file counts where nobody can read the command or knows its folder', async () => {
  const env = new NodeExecutionEnv({ cwd: work });
  const mayLast = async (command: string) => {
    const { verdict, risks, kinds } = await checkRules({ tool: 'bash', arguments: { command }, path: undefined, env, home }, context);
    return verdict !== 'deny' && onlyUnclear(risks) && kinds !== undefined;
  };
  for (const [run, option] of COMMAND_RULES.filter(({ risk }) => risk !== undefined).flatMap(({ run, with: options }) => spellings(options).map((option) => [run, option] as const))) {
    const command = [run, option].join(' ').replaceAll('*', 'x').trim();
    const quoted = command.replace(/^(.)/, "'$1'");
    for (const text of [`case $x in a) ${command} y;; esac`, `case $x in a) ${quoted} y;; esac`, `cd $1 && ${command} y`, `case $x in a) ${command.replace(' ', ' --some option ')} y;; esac`]) {
      assert.ok(!(await mayLast(text)), text);
    }
    // The same where only its program is unknown.
    const [, ...action] = command.split(' ');
    if (run.includes(' ')) for (const program of ['$X', '"$(which a)" --some option', '`which a`', 'np?', '/usr/bin/${X:-a}', 'n{a,b}']) {
      for (const text of [`${program} ${action.join(' ')} y`, `cd $1 && y=$(${program} ${action.join(' ')} y)`]) assert.ok(namesOnceOnly(text), text);
    }
  }
  const secrets = [...SECRET_FILES.map(({ path }) => path), ...SECRET_FOLDERS].map((path) => path.replace(/^~\//, '').replaceAll('*', 'x').replace(/^x\./, '.'));
  for (const path of secrets) {
    const parts = path.split('/');
    // Of a folder full of secrets the folder has to be named: a file in it may be called anything.
    const last = path.endsWith('/x') ? 2 : 1;
    for (let from = 0; from <= parts.length - last; from++) {
      const end = parts.slice(from).join('/');
      for (const text of [`cd $1 && cat "${end}"`, `cd $(pwd) && cp './${end}' y`, `case $x in a) cat "${end}";; esac`]) assert.ok(!(await mayLast(text)), text);
    }
  }
  // A part the shell fills in, and the same said in another way.
  // Any part of any of these names may be what the shell fills in.
  const names = ['.env', '.env.production', '.envrc', 'prod.env', ...secrets.map((path) => path.split('/').at(-1)!).filter((name) => name !== 'x')];
  for (const name of names) {
    for (let at = 0; at < name.length; at++) {
      // What is not told by the rest: a dot has to be written in a pattern, and one letter alone says nothing.
      const [before, after] = [name.slice(0, at), name.slice(at + 1)];
      for (const part of ['?', `[${name[at]}X]`, `[!-]`, '*', '"$X"', '$1', '${X:-a}', '$(echo a)', '`echo a`', `{${name[at]},X}`, `@(${name[at]})`]) {
        if (name[at] === '.' && /^[?[*]/.test(part)) continue;
        if (name === 'prod.env' && at === 4) continue;
        assert.ok(namesOnceOnly(`cd $1 && cat ${`${before}${part}${after}`.replaceAll(' ', '\\ ')}`), `${before}${part}${after}`);
      }
    }
  }
  for (const text of ["cd $1 && cat $'host\\x73.yml'", 'cd $1 && cat .[eE]nv.production', 'cd $1 && cat {.e,x}nv', 'cd $1 && cat ${D}env', 'cd $1 && cat {a/hosts,b}.yml', 'cd $1 && cat *.json', 'shopt -s dotglob; cd $1 && cat ?env.production', 'shopt -s "dot"glob; cd $1 && cat [.]env.production', 'bash -O dotglob -c "$X"', 'GLOBIGNORE=x; cd $1 && cat ?env.production', 'cd $1 && cat a*']) assert.ok(namesOnceOnly(text), text);
  for (const text of ['cd $1 && cat hosts.*', 'cd $1 && cat host?.yml', 'cd $1 && cat hosts.{yml,bak}', 'cd $1 && cat id_$KIND', 'cd $1 && cat .e*', 'cd $1 && cat ho""sts.yml', 'cd $1 && cat HOSTS.YML', 'cd $1 && cat hos\\\nts.yml',
    'case $x in a) pip install y;; esac', 'case $x in a) PIP_TARGET=/opt/x make;; esac', 'case $x in a) node vet-codex.mjs;; esac']) assert.ok(namesOnceOnly(text), text);
  for (const text of ['cd $1 && npm test', 'cd $1 && npm install', 'rm "$X"/*', 'for f in $(ls); do cat "$f"; done', 'cd $1 && cat src/*.ts README.md', 'cd $1 && git status', 'cd $1 && gh pr view 3', 'cd $1 && gh api repos/a/b', 'cd $1 && cat b*', 'cd $1 && rm -f *.log dist/*.js', 'cd $1 && cat "test-$N.txt"', '$X --version', 'cd $(mktemp -d) && npm install', 'cd $(mktemp -d) && tar xf ~/x.tar.gz']) assert.ok(!namesOnceOnly(text), text);
});

test('a long command that nobody can read for sure is looked at quickly', () => {
  // Each took very long, or too much memory, in a search that goes back.
  const long = ['gh repo ', '$(', '.a*'].map((part) => `cd $1 && cat ${part.repeat(Math.floor(19_000 / part.length))}`);
  for (const text of long) {
    const start = performance.now();
    namesOnceOnly(text);
    assert.ok(performance.now() - start < 5_000, text.slice(0, 30));
  }
});

test('what the owner allowed covers the same command as long as it is no more than that; what an Editor allowed never covers an owner\'s question', async () => {
  const folder = await realPlace(work, context);
  const of = (kinds: readonly string[], ownerOnly: boolean) =>
    sessionCover({ tool: 'bash', arguments: { command: 'x' }, folder, location: at(work), target: undefined, kinds, ownerOnly }, places, context);
  const [owners, editors] = [await of(['a', 'b'], true), await of(['a', 'b'], false)];
  assert.ok(covers(owners.offered!, owners.call));
  assert.ok(covers(owners.offered!, (await of(['a'], false)).call));
  assert.ok(!covers(owners.offered!, (await of(['a', 'c'], true)).call));
  assert.ok(!covers(editors.offered!, owners.call));
  assert.ok(covers(editors.offered!, editors.call));
});
