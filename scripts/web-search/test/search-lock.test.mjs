// One search at a time per user, whatever happens to the one that holds the lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { takeSearchLock } from '../search-lock.mjs';

const MODULE = new URL('../search-lock.mjs', import.meta.url).href;

function home(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'plk-search-lock-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** Another process that takes the lock, says whether it got it, and keeps it until it is killed. */
async function holder(folder) {
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { takeSearchLock } from ${JSON.stringify(MODULE)}; globalThis.free = takeSearchLock(${JSON.stringify(folder)}); console.log(free ? 'taken' : 'busy'); setInterval(() => {}, 1000);`],
  { stdio: ['ignore', 'pipe', 'inherit'] });
  const answer = await new Promise((resolve) => child.stdout.once('data', (data) => resolve(String(data).trim())));
  return { answer, kill: () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGKILL'); }) };
}

test('three callers: only one has it, and an old release does not free it for others', (t) => {
  const folder = home(t);
  const first = takeSearchLock(folder);
  assert.ok(first);
  assert.equal(takeSearchLock(folder), null);
  first();
  const second = takeSearchLock(folder);
  assert.ok(second);
  first(); // again, too late
  assert.equal(takeSearchLock(folder), null);
  second();
  const third = takeSearchLock(folder);
  assert.ok(third);
  third();
});

test('a killed holder frees it at once, and of several waiting processes only one gets it', async (t) => {
  const folder = home(t);
  const killed = await holder(folder);
  assert.equal(killed.answer, 'taken');
  assert.equal(takeSearchLock(folder), null);
  await killed.kill();
  const next = await Promise.all([1, 2, 3, 4, 5].map(() => holder(folder)));
  t.after(() => Promise.all(next.map(({ kill }) => kill())));
  assert.deepEqual(next.map(({ answer }) => answer).sort(), ['busy', 'busy', 'busy', 'busy', 'taken']);
});

test('what an earlier process left behind means nothing', (t) => {
  const folder = home(t);
  takeSearchLock(folder)();
  const before = fs.readdirSync(path.join(folder, '.cache/pi-light-kit'));
  assert.equal(before.length, 1); // the empty file that stays
  const free = takeSearchLock(folder);
  assert.ok(free);
  free();
  assert.deepEqual(fs.readdirSync(path.join(folder, '.cache/pi-light-kit')), before);
});

test('another failure is not taken for a busy lock', (t) => {
  const folder = home(t);
  fs.writeFileSync(path.join(folder, '.cache'), 'a file in the way');
  assert.throws(() => takeSearchLock(folder));
});

test('taking it prints nothing', (t) => {
  const folder = home(t);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { takeSearchLock } from ${JSON.stringify(MODULE)}; takeSearchLock(${JSON.stringify(folder)})();`], { encoding: 'utf8' });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
});
