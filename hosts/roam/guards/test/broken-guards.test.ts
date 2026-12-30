// Guards that are missing, crash, hang or answer nonsense, in sessions of a real Pi Roam server: a call then runs only
// when the guard is the one that may fail. The files the commands make decide, not the answers.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { callAnswer, eventually, script, scriptValue, standIn, World } from './world.ts';

const REQUIRED = ['privacy-block.cjs', 'scout-block.cjs', 'destructive-command-guard.cjs'];
const OPTIONAL = 'context-firewall.cjs';

/** What a broken script does. */
const FAULTS: Readonly<Record<string, string>> = {
  exits: 'process.exit(1);',
  throws: 'throw new Error("broken");',
  dies: 'process.kill(process.pid, "SIGKILL");',
  babbles: 'console.log("all good, go ahead"); process.exit(0);',
  answersAList: 'console.log("[]"); process.exit(0);',
  floods: 'const more = () => process.stdout.write("x".repeat(65536), more); more();',
  hangs: 'setInterval(() => {}, 1000);',
};

let world: World;
let kitRuntime: string;
const hookPath = (id: string) => join(kitRuntime, 'hooks', id);

before(async () => {
  world = await World.start();
  kitRuntime = join(world.kit, 'extensions/kit-runtime');
});
afterEach(() => assert.deepEqual(world.server.errors, []));
after(() => world?.close());

/** Runs `body` with files of the kit replaced (`null`: gone), and puts them back. */
async function withFiles(files: Readonly<Record<string, string | null>>, body: () => Promise<void>): Promise<void> {
  const paths = Object.keys(files).map((file) => join(kitRuntime, file));
  for (const [index, text] of Object.values(files).entries()) {
    await rename(paths[index]!, `${paths[index]}.kept`);
    if (text !== null) await writeFile(paths[index]!, text);
  }
  try {
    await body();
  } finally {
    for (const path of paths) await rename(`${path}.kept`, path);
  }
}

/** A script that misbehaves as the command asks (`# <script> <fault>`), and otherwise lets the call through. */
const misbehaving = (id: string) => `const input = require('fs').readFileSync(0, 'utf8');
const fault = /# (\\S+) (\\w+)/.exec(JSON.parse(input).tool_input.command ?? '');
if (fault?.[1] === ${JSON.stringify(id)}) ({ ${Object.entries(FAULTS).map(([name, code]) => `${name}() { ${code} }`).join(', ')} })[fault[2]]();`;

test('a required guard that fails in any way stops the call; the guard against large output does not', async () => {
  const ids = [...REQUIRED, OPTIONAL];
  const cases = ids.flatMap((id) => Object.keys(FAULTS).map((fault) => ({ id, fault, file: `${id}-${fault}.txt` })));
  const commands = [...cases.map(({ id, fault, file }) => `touch ${file} # ${id} ${fault}`), 'touch healthy.txt'];
  await withFiles(Object.fromEntries(ids.map((id) => [`hooks/${id}`, standIn(misbehaving(id))])), async () => {
    // A few at a time: with all at once, a busy machine is slow enough to look like a hanging guard.
    const [result] = await world.run([script(`const commands = ${JSON.stringify(commands)};
      const answers = {};
      const next = async () => { for (let c; (c = commands.shift()) !== undefined; ) {
        try { await tools.bash({ command: c }); answers[c] = "ran"; } catch (error) { answers[c] = String(error).slice(0, 300); }
      } };
      await Promise.all([next(), next(), next(), next(), next()]);
      return answers;`)]);
    const answers = scriptValue(result!) as Record<string, string>;
    for (const { id, fault, file } of cases) {
      const answer = answers[`touch ${file} # ${id} ${fault}`]!;
      assert.equal(world.made(file), id === OPTIONAL, `${file}: ${answer}`);
      if (id !== OPTIONAL) assert.match(answer, new RegExp(`The guard ${id} failed, so the call did not run`));
    }
    assert.ok(world.made('healthy.txt'), answers['touch healthy.txt']);
  });
});

test('a guard whose own code is broken stops the call, although the script itself reports success', async () => {
  const broken = 'throw new Error("a broken update");';
  for (const library of ['privacy-checker', 'scout-checker', 'destructive-command-checker', 'hook-logger']) {
    await withFiles({ [`hooks/lib/${library}.cjs`]: broken }, async () => {
      const [result] = await world.run([callAnswer('bash', { command: `touch ${library}.txt` })]);
      assert.match(result!.text, /The guard \S+ failed, so the call did not run: it ended with exit code \d+/, library);
      assert.ok(!world.made(`${library}.txt`), library);
    });
  }
});

test('a missing script or crash watch stops the call', async () => {
  for (const file of [...REQUIRED.map((id) => `hooks/${id}`), 'security-sentinel.cjs']) {
    await withFiles({ [file]: null }, async () => {
      const [result] = await world.run([callAnswer('bash', { command: 'touch missing.txt' })]);
      assert.match(result!.text, /failed, so the call did not run/, file);
      assert.ok(!world.made('missing.txt'), file);
    });
  }
  await withFiles({ [`hooks/${OPTIONAL}`]: null }, async () => {
    await world.run([callAnswer('bash', { command: 'touch optional.txt' })]);
    assert.ok(world.made('optional.txt'));
  });
});

test('an empty script or one that was cut off stops the call, although it reports success', async () => {
  for (const id of REQUIRED) {
    const whole = readFileSync(hookPath(id), 'utf8');
    const main = whole.lastIndexOf('if (require.main === module)');
    for (const text of ['', '#!/usr/bin/env node\n', ...(main < 0 ? [] : [whole.slice(0, main)])]) {
      await withFiles({ [`hooks/${id}`]: text }, async () => {
        const [result] = await world.run([callAnswer('bash', { command: 'touch cut-off.txt' })]);
        assert.match(result!.text, new RegExp(`The guard ${id} failed, so the call did not run: its file is not whole`));
        assert.ok(!world.made('cut-off.txt'), id);
      });
    }
  }
});

test('guards get a clean environment and full paths', async () => {
  process.env.LOCBT_KIT_TEST_LEAK = 'a variable of the server';
  const report = join(world.home, 'report.json');
  const text = `require('fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify({ env: process.env, node: process.execPath, args: process.argv, cwd: process.cwd() }));`;
  try {
    await withFiles({ 'hooks/scout-block.cjs': standIn(text) }, async () => {
      await world.run([callAnswer('bash', { command: 'true' })]);
    });
  } finally {
    delete process.env.LOCBT_KIT_TEST_LEAK;
  }
  const { env, node, args, cwd } = JSON.parse(readFileSync(report, 'utf8'));
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'PATH', 'PI_SESSION_ID']);
  assert.equal(env.HOME, world.home);
  assert.equal(node, process.execPath);
  assert.equal(args[1], hookPath('scout-block.cjs'));
  assert.equal(cwd, world.folder);
});

const CONFLICT = '{\n<<<<<<< ours\n  "name": "a"\n=======\n  "name": "b"\n>>>>>>> theirs\n}\n';

test('a broken package.json in the project stops no call but those the guards refuse otherwise', async () => {
  const file = join(world.folder, 'package.json');
  await writeFile(file, CONFLICT);
  await mkdir(join(world.folder, 'coverage'));
  await writeFile(join(world.folder, 'coverage/index.html'), '');
  try {
    const [ran, refused, repaired] = await world.run([
      callAnswer('bash', { command: 'touch during-a-merge.txt' }),
      callAnswer('read', { path: 'coverage/index.html' }),
      callAnswer('write', { path: 'package.json', content: '{}' }),
    ]);
    assert.equal(ran!.isError, false, ran!.text);
    assert.ok(world.made('during-a-merge.txt'));
    assert.match(refused!.text, /coverage/);
    assert.equal(refused!.isError, true);
    assert.doesNotMatch(refused!.text, /failed, so the call did not run/);
    assert.equal(repaired!.isError, false, repaired!.text);
    assert.equal(readFileSync(file, 'utf8'), '{}');
  } finally {
    await Promise.all(['package.json', 'coverage'].map((name) => rm(join(world.folder, name), { recursive: true, force: true })));
  }
});

test('a guard judges from the folder a link leads to, and a call whose folder is gone does not run', async () => {
  const outside = await world.newFolder('linked');
  await Promise.all([writeFile(join(outside, 'package.json'), CONFLICT), mkdir(join(world.folder, 'gone'))]);
  await symlink(outside, join(world.folder, 'link'));
  const report = join(world.home, 'folder.txt');
  await withFiles({ 'hooks/scout-block.cjs': standIn(`require('fs').writeFileSync(${JSON.stringify(report)}, process.cwd());`) }, async () => {
    const linked = await world.session([callAnswer('bash', { command: 'touch through-the-link.txt' }), 'Done.']);
    await world.move(linked, join(world.folder, 'link'));
    await world.send(linked);
    const [ran] = await world.finished(linked);
    assert.equal(ran!.isError, false, ran!.text);
    assert.ok(existsSync(join(outside, 'through-the-link.txt')));
    assert.equal(readFileSync(report, 'utf8'), outside);
  });
  const lost = await world.session([callAnswer('bash', { command: `touch ${join(world.folder, 'from-nowhere.txt')}` }), 'Done.']);
  await world.move(lost, join(world.folder, 'gone'));
  await rm(join(world.folder, 'gone'), { recursive: true });
  await world.send(lost);
  const [blocked] = await world.finished(lost);
  assert.equal(blocked!.isError, true);
  assert.ok(!world.made('from-nowhere.txt'), blocked!.text);
});

test('a stop during a check ends the guard and never runs the call', async () => {
  const pid = join(world.home, 'pid');
  const hangs = `require('fs').writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => {}, 1000);`;
  await withFiles({ 'hooks/privacy-block.cjs': standIn(hangs) }, async () => {
    const session = await world.session([callAnswer('bash', { command: 'touch stopped.txt' }), 'Done.']);
    await world.send(session);
    await eventually('the guard runs', () => existsSync(pid) && readFileSync(pid, 'utf8') !== '');
    const started = performance.now();
    await world.stop(session);
    await eventually('the guard is gone', () => !alive(Number(readFileSync(pid, 'utf8'))));
    // Ended by the stop, not by the guard's time limit.
    assert.ok(performance.now() - started < 4_000);
  });
  // The same session goes on, and the stopped call never comes back.
  const [after] = await world.run([callAnswer('bash', { command: 'ls' })]);
  assert.equal(after!.isError, false);
  assert.ok(!world.made('stopped.txt'));
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
