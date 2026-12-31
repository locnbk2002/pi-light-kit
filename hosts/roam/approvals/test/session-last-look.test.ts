// "Allow in this session" at the moments where something changes: while the server looks a yes up for the last time, while
// a call is about to run, and while a question waits. On a real Pi Roam server; what holds a call still are files, not
// time.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { epochNow, type RequestId, type SessionId, until } from '@earendil-works/pi-roam/v1';
import { callAnswer, eventually, newFolder, script, scriptValue, World } from '../../guards/test/world.ts';
import { ALLOWED_MAX, EditorApproval, SessionAllowances } from '../contract.ts';
import { QuestionStore } from '../store.ts';
import { beforeGate } from './before-gate.ts';
import { type Asked, people } from './people.ts';

let world: World;
let who: ReturnType<typeof people>;
let front: Awaited<ReturnType<typeof beforeGate>>;
/** While `hold` is here, the server stops in the middle of looking up a yes, and writes `held`. */
let barrier: string;
const shelves: string[] = [];

before(async () => {
  barrier = await newFolder('barrier');
  front = await beforeGate();
  world = await World.start({ questions: 'open', plugins: [front.plugin], prepare: async ({ kit }) => {
    const path = join(kit, 'hosts/roam/approvals/session-allowances.ts');
    const text = await readFile(path, 'utf8');
    // The last of what is asked about who gave it and about archives.
    const last = 'const archivedAt = (await lastArchive(runtime.value.store, ctx)) ?? Number.POSITIVE_INFINITY;';
    assert.equal(text.split(last).length, 2);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';\n${text.replace(last, () => `${last}
      while (existsSync(${JSON.stringify(join(barrier, 'hold'))})) {
        writeFileSync(${JSON.stringify(join(barrier, 'held'))}, '');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }`)}`);
  } });
  who = people(world);
  await world.proveFolders();
});
afterEach(async () => {
  await rm(join(barrier, 'hold'), { force: true });
  await world.afterGate({});
  assert.ok(world.homeIsWhole());
});
after(async () => {
  await world?.close();
  await front?.remove();
  await Promise.all([barrier, ...shelves].map((folder) => rm(folder, { recursive: true, force: true })));
});

const command = (file: string) => `env A=1 tee -a ${file} <<< ran`;
const runs = (file: string) => callAnswer('bash', { command: command(file) });
const times = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0);
const write = (path: string) => callAnswer('write', { path, content: 'x' });
const forSession = (asked: Asked) => who.answer(asked.request, true, world.owner, true);
const results = async (session: SessionId, count: number) => {
  await eventually(`${count} results`, async () => (await world.results(session)).length >= count);
  return (await world.results(session)).map(({ text }) => text);
};
/** A folder outside the working folder that may be allowed: only in the sandbox, whose /run is empty and its own. */
async function shelf(): Promise<string> {
  assert.equal(process.env.TEST_SANDBOX, '1');
  await mkdir('/run/media', { recursive: true });
  const folder = await mkdtemp('/run/media/roam-last-look-');
  shelves.push(folder);
  return folder;
}
const IN_SANDBOX = { skip: process.env.TEST_SANDBOX !== '1' };
/** A session whose agent makes one of `answers` for each message, and has got the first. */
async function started(...answers: readonly string[]): Promise<{ readonly session: SessionId; readonly asked: Asked }> {
  const session = await world.session(answers.flatMap((answer) => [answer, 'Done.']));
  await world.send(session);
  return { session, asked: (await who.asked(session))[0]! };
}
async function next(session: SessionId, before: Asked): Promise<Asked> {
  let found: Asked | undefined;
  await eventually('another question', async () => {
    found = (await who.asked(session)).find(({ request }) => request !== before.request);
    return found !== undefined;
  });
  return found!;
}

const ENDED = /what a person allowed in this session has ended/;

test('taken back while the server looks it up for the last time: the call does not run', async () => {
  const { session, asked } = await started(runs('late.txt'), runs('late.txt'));
  await forSession(asked);
  await results(session, 1);
  await front.quiet();
  await world.afterGate({ holdUntilIn: '/nowhere' });
  await world.send(session);
  await eventually('the gate let the call through', () => world.holding());
  await writeFile(join(barrier, 'hold'), '');
  await rm(join(barrier, 'held'), { force: true });
  await world.afterGate({});
  await eventually('the last lookup runs', () => existsSync(join(barrier, 'held')));
  // As "Take back" does it, without another lookup that would wait here too.
  await world.asServer(async (ctx) => (await ctx.get(QuestionStore, {})).endAllowance({ request: asked.request, session }, ctx));
  await rm(join(barrier, 'hold'));
  assert.match((await results(session, 2))[1]!, ENDED);
  assert.equal(times(join(world.folder, 'late.txt')), 1);
});

test('a second yes for the same does not save a call whose own yes was taken back', async () => {
  await world.afterGate({ holdUntilIn: '/nowhere' });
  const both = script(`const run = () => tools.bash({ command: ${JSON.stringify(command('both.txt'))} }).then(() => 'ran', String);
    return await Promise.all([run(), run()]);`);
  const session = await world.session([both, 'Done.']);
  await world.send(session);
  const [one, two] = await who.asked(session, 2);
  await front.quiet();
  await forSession(one!);
  await eventually('the first is about to run', () => world.holding());
  await forSession(two!);
  await eventually('both are allowed', async () => (await who.allowances(session)).length === 2);
  await who.takeBack(session, one!.request);
  await world.afterGate({});
  const said = scriptValue((await world.finished(session))[0]!) as string[];
  assert.deepEqual(said.filter((text) => text === 'ran').length, 1, said.join('\n'));
  assert.ok(said.some((text) => ENDED.test(text)), said.join('\n'));
  assert.equal(times(join(world.folder, 'both.txt')), 1);
});

test('a link that takes the place of the working folder after the question or right before the run: nothing runs, also when allowed once', async () => {
  for (const [name, lasting, late] of [['once', false, true], ['session', true, true], ['waiting', false, false]] as const) {
    const [above, there] = [await world.newFolder(`${name}-above`), await world.newFolder(`${name}-there`)];
    const [folder, moved] = [join(above, 'work'), join(above, 'moved')];
    await mkdir(folder);
    const turn = async () => {
      await rename(folder, moved);
      await symlink(there, folder);
    };
    const session = await world.session([runs('x.txt'), 'Done.']);
    await world.move(session, folder);
    if (late) await world.afterGate({ holdUntilIn: '/nowhere' });
    await world.send(session);
    const [asked] = await who.asked(session);
    assert.equal(asked!.input.folder, folder);
    await front.quiet();
    if (!late) await turn();
    await who.answer(asked!.request, true, world.owner, lasting);
    if (late) {
      await eventually('the gate let the call through', () => world.holding());
      await turn();
      await world.afterGate({});
    }
    assert.match((await results(session, 1))[0]!, late ? /the folder it works in leads elsewhere/ : /no longer what the person was asked about/, name);
    assert.deepEqual([times(join(moved, 'x.txt')), times(join(there, 'x.txt'))], [0, 0], name);
  }
});

test('an allowed folder that holds a secret by now: the next write asks, one about to run does not run, and without it the yes counts again', IN_SANDBOX, async () => {
  const folder = await shelf();
  const secret = join(folder, '.env');
  const { session, asked } = await started(write(`${folder}/a.txt`), write(`${folder}/deep/b.txt`), write(`${folder}/c.txt`), write(`${folder}/d.txt`));
  await forSession(asked);
  await results(session, 1);
  await writeFile(secret, '');
  await world.send(session);
  const again = await next(session, asked);
  await who.decline(again.request);
  await results(session, 2);
  await rm(secret);

  await world.afterGate({ makeFile: secret });
  await world.send(session);
  assert.match((await results(session, 3))[2]!, /its folder may not be allowed for a whole session any more/);
  await world.afterGate({});
  await rm(secret);

  await world.send(session);
  await results(session, 4);
  assert.deepEqual(['a.txt', 'deep/b.txt', 'c.txt', 'd.txt'].map((name) => existsSync(join(folder, name))), [true, false, false, true]);
});

test('a folder that holds a secret by the time of the answer is not allowed for the session', IN_SANDBOX, async () => {
  const folder = await shelf();
  const { session, asked } = await started(write(`${folder}/a.txt`));
  assert.ok(asked.input.cover !== undefined);
  await front.quiet();
  await writeFile(join(folder, '.env'), '');
  await forSession(asked);
  assert.match((await results(session, 1))[0]!, /its folder may not be allowed for a whole session any more/);
  assert.deepEqual(await who.allowances(session), []);
  assert.ok(!existsSync(join(folder, 'a.txt')));
});

test('a session holds only so many: one more is refused and says so, "Allow once" works, and one taken back makes room', async () => {
  const session = await world.session([runs('more.txt'), 'Done.', runs('more.txt'), 'Done.', runs('more.txt'), 'Done.']);
  const id = (index: number) => `req-of-the-test-${String(index).padStart(3, '0')}` as RequestId;
  await world.asServer(async (ctx) => {
    const questions = await ctx.get(QuestionStore, {});
    for (let index = 0; index < ALLOWED_MAX; index++) {
      const about = { request: id(index), session, conversation: '1', call: 'c', task: '1', action: 'x', card: 'x', type: EditorApproval.name, title: `Run: ${index}` };
      await questions.add({ ...about, cover: { key: String(index), kinds: ['x'] } }, ctx);
      await questions.give({ request: id(index), person: world.owner.person, by: 'x', at: epochNow() }, ctx);
      await questions.ended({ request: id(index), session }, ctx);
    }
  });
  assert.equal((await who.allowances(session)).length, ALLOWED_MAX);
  await world.send(session);
  const [first] = await who.asked(session);
  await forSession(first!);
  assert.match((await results(session, 1))[0]!, new RegExp(`${ALLOWED_MAX} things are allowed in this session already`));
  await world.send(session);
  const second = await next(session, first!);
  await who.answer(second.request, true);
  await results(session, 2);
  assert.equal(times(join(world.folder, 'more.txt')), 1);
  assert.equal((await who.allowances(session)).length, ALLOWED_MAX);
  await who.takeBack(session, id(0));
  await world.send(session);
  await forSession(await next(session, second));
  await results(session, 3);
  assert.equal(times(join(world.folder, 'more.txt')), 2);
  assert.ok((await who.allowances(session)).some(({ title }) => title.includes('more.txt')));
});

test('a list that is open looks again: what an archive ended goes, for a Viewer too', async () => {
  const { session, asked } = await started(runs('listed.txt'));
  await forSession(asked);
  await results(session, 1);
  const other = await world.session(['Done.']);
  const watcher = await who.person('Watcher', 'viewer');
  await who.as(watcher, async (ctx) => {
    const list = await ctx.get(SessionAllowances, { session });
    const watching = await list.allowed.watch(ctx);
    try {
      assert.equal((await until(list.allowed, () => true, ctx)).length, 1);
      await who.archive(other, true);
      await list.look({}, ctx);
      await until(list.allowed, (now) => now.length === 0, ctx);
    } finally {
      await watching.stop();
    }
  });
});
