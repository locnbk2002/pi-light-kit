// "Allow in this session", in sessions of a real Pi Roam server with real people: what one yes lets run, what still asks,
// and what ends it. Files the calls make decide, and which questions are open.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { type Ctx, type PiRoamPrincipal, type SessionId, Workspace, type WorkspaceId } from '@earendil-works/pi-roam/v1';
import { refused } from '@earendil-works/pi-roam/v1/testing';
import { callAnswer, context, eventually, script, World } from '../../guards/test/world.ts';
import { epochNow, type RequestId } from '@earendil-works/pi-roam/v1';
import { Answers, EditorApproval, offersSession, OwnerApproval, SessionAllowances, type ShownCall } from '../contract.ts';
import { RISKS } from '../../guards/rules/risks.ts';
import { QuestionStore } from '../store.ts';
import { beforeGate } from './before-gate.ts';
import { type Asked, people } from './people.ts';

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
  // Archiving a session ends its worker, sometimes while it tells the server that its call ended.
  assert.deepEqual(world.server.errors.filter((error) => (error as { error?: { kind?: string } }).error?.kind !== 'transaction_cancelled'), []);
});
after(async () => {
  await world?.close();
  await front?.remove();
});

/** Asks an ordinary question, and adds a line to `file` each time it runs. */
const command = (file: string) => `env A=1 tee -a ${file} <<< ran`;
const runs = (file: string, more: object = {}) => callAnswer('bash', { command: command(file), ...more });
const times = (file: string) => (existsSync(join(world.folder, file)) ? readFileSync(join(world.folder, file), 'utf8').trim().split('\n').length : 0);
const write = (path: string) => callAnswer('write', { path, content: 'x' });

async function started(...answers: readonly string[]): Promise<SessionId> {
  const session = await world.session([...answers, 'Done.']);
  await world.send(session);
  return session;
}
const texts = async (session: SessionId) => (await world.finished(session)).map(({ text }) => text);
/** Waits until the session's agent got `count` results: a session that said "Done." before says nothing new when it is done again. */
const results = async (session: SessionId, count: number) => {
  await eventually(`${count} results`, async () => (await world.results(session)).length >= count);
  return (await world.results(session)).map(({ text }) => text);
};
const forSession = (asked: Asked, by = world.owner) => who.answer(asked.request, true, by, true);
/** The next question of the session, which is another one than `before`. */
async function next(session: SessionId, before: Asked): Promise<Asked> {
  let found: Asked | undefined;
  await eventually('another question', async () => {
    found = (await who.asked(session)).find(({ request }) => request !== before.request);
    return found !== undefined;
  });
  return found!;
}
/** A session in which `answers[0]` was allowed for the session and ran; each `send` makes the next call. */
async function allowed(...answers: readonly string[]): Promise<{ readonly session: SessionId; readonly asked: Asked }> {
  const session = await world.session(answers.flatMap((answer) => [answer, 'Done.']));
  await world.send(session);
  const [asked] = await who.asked(session);
  await forSession(asked!);
  await world.finished(session);
  return { session, asked: asked! };
}
const asWorker = async <T>(session: SessionId, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
  (await world.server.client({ kind: 'worker', session }, context)).root(fn, context);

const EARLIER = /ran without a new question: .+ allowed it in this session on \d{4}-/;

test('the very same command runs again without a question, and its result and the log say why', async () => {
  const session = await started(runs('same.txt'), runs('same.txt'), runs('same.txt'));
  const [asked] = await who.asked(session);
  assert.equal(asked!.type, 'locbt.kit.approval');
  assert.ok(asked!.input.cover !== undefined && asked!.input.cover.files === undefined);
  await forSession(asked!);
  const [first, second, third] = await texts(session);
  assert.equal(times('same.txt'), 3, first);
  assert.doesNotMatch(first!, EARLIER);
  assert.match(second!, EARLIER);
  assert.match(third!, EARLIER);
  const log = readFileSync(join(world.home, '.pi/agent/pi-light-kit/logs/hook-log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(log.filter(({ hook, tool }) => hook === 'session-approval' && tool === 'bash').length, 2);
  const [one, ...others] = await who.allowances(session);
  assert.deepEqual([one!.request, one!.title, others.length], [asked!.request, `Run: ${command('same.txt')}`, 0]);
});

test('"Allow once" allows nothing for later', async () => {
  const session = await started(runs('once.txt'), runs('once.txt'));
  const [asked] = await who.asked(session);
  await who.answer(asked!.request, true);
  await who.decline((await next(session, asked!)).request);
  await texts(session);
  assert.equal(times('once.txt'), 1);
  assert.deepEqual(await who.allowances(session), []);
});

test('another command, another option, another session and another folder ask again', async () => {
  const session = await started(runs('exact.txt'), runs('exact.txt '), runs('exact.txt', { timeout: 9 }));
  const [first] = await who.asked(session);
  await forSession(first!);
  const spaced = await next(session, first!);
  await who.decline(spaced.request);
  await who.decline((await next(session, spaced)).request);
  await texts(session);
  const other = await started(runs('exact.txt'));
  await who.decline((await who.asked(other))[0]!.request);
  await texts(other);
  assert.equal(times('exact.txt'), 1);

  const elsewhere = await world.newFolder('elsewhere');
  const moved = await allowed(runs('moved.txt'), runs('moved.txt'));
  await world.move(moved.session, elsewhere);
  await world.send(moved.session);
  const there = await next(moved.session, moved.asked);
  assert.equal(there.input.folder, elsewhere);
  await who.decline(there.request);
  await results(moved.session, 2);
  assert.ok(!existsSync(join(elsewhere, 'moved.txt')));
});

/** A folder outside /tmp, where writing asks nobody: only in the sandbox, whose /run is empty and its own. */
async function outsideFolder(name: string): Promise<string> {
  assert.equal(process.env.TEST_SANDBOX, '1');
  await mkdir('/run/media', { recursive: true });
  return mkdtemp(`/run/media/roam-${name}-`);
}
const IN_SANDBOX = { skip: process.env.TEST_SANDBOX !== '1' };

test('a new reason for the same command asks again: a link that leads out of the folder by now', IN_SANDBOX, async () => {
  const [inside, outside] = [join(world.folder, 'inside'), await outsideFolder('turned')];
  await mkdir(inside);
  const link = join(world.folder, 'way');
  await symlink(inside, link);
  const { session, asked } = await allowed(runs('way/x.txt'), runs('way/x.txt'));
  await rm(link);
  await symlink(outside, link);
  await world.send(session);
  const again = await next(session, asked);
  assert.ok(again.input.reasons.some((reason) => reason.includes(outside)), again.input.reasons.join());
  await who.decline(again.request);
  await results(session, 2);
  assert.ok(!existsSync(join(outside, 'x.txt')));
});

test('a command that may write to one place asks again when it would write to another', IN_SANDBOX, async () => {
  const [one, two] = [await outsideFolder('one'), await outsideFolder('two')];
  const link = join(world.folder, 'store');
  await symlink(one, link);
  const { session, asked } = await allowed(runs('store/x.txt'), runs('store/x.txt'), runs('store/x.txt'));
  await world.send(session);
  await results(session, 2);
  assert.equal(readFileSync(join(one, 'x.txt'), 'utf8'), 'ran\nran\n');
  await rm(link);
  await symlink(two, link);
  await world.send(session);
  await who.decline((await next(session, asked)).request);
  await results(session, 3);
  assert.ok(!existsSync(join(two, 'x.txt')));
});

test('a risk is never allowed for a session, and one that comes to an allowed command asks the owner', async () => {
  const risky = await started(callAnswer('bash', { command: 'touch risky.txt && : pi-roam' }));
  const [high] = await who.asked(risky);
  assert.equal(high!.input.cover, undefined);
  await refused(forSession(high!), 'invalid');
  await who.decline(high!.request);
  await texts(risky);

  const { session, asked } = await allowed(runs('named-later'), runs('named-later'));
  // The same words now name a secret file.
  const secret = join(world.folder, '.env');
  await rm(join(world.folder, 'named-later'));
  await writeFile(secret, 'A=1\n');
  await symlink(secret, join(world.folder, 'named-later'));
  await world.send(session);
  const again = await next(session, asked);
  assert.equal(again.type, 'locbt.kit.owner-approval');
  assert.equal(again.input.cover, undefined);
  await who.decline(again.request);
  await results(session, 2);
  assert.equal(readFileSync(secret, 'utf8'), 'A=1\n');
  await rm(secret);
});

/** Nobody can tell what it does, so the owner is asked; adds a line to `file` each time it runs. */
const unclear = (file: string) => callAnswer('bash', { command: `X=$(echo ran); cd "$PWD" && : "$X" && cd $(pwd) && echo "$X" >> ${file}` });

test('the owner may allow exactly one command that nobody can read for sure, and nobody else may', async () => {
  const editor = await who.person('Eve', 'editor');
  const session = await started(unclear('unclear.txt'), unclear('unclear.txt'), unclear('unclear-other.txt'));
  const [asked] = await who.asked(session);
  assert.equal(asked!.type, 'locbt.kit.owner-approval');
  assert.deepEqual(asked!.input.risks, [RISKS.unclear]);
  assert.equal(asked!.input.cover?.ownerOnly, true);
  await assert.rejects(forSession(asked!, editor));
  assert.equal(times('unclear.txt'), 0);
  await forSession(asked!);
  const other = await next(session, asked!);
  assert.equal(times('unclear.txt'), 2);
  assert.match(other.input.text, /unclear-other/);
  await who.decline(other.request);
  assert.match((await texts(session))[1]!, EARLIER);
  // An Editor sees it and may take it back, which only makes it ask again.
  const [one] = await who.allowances(session, editor);
  assert.equal(one!.cover.ownerOnly, true);
  await who.takeBack(session, asked!.request, editor);
  assert.deepEqual(await who.allowances(session), []);
});

test('a push in a command that nobody can read for sure is never allowed for a session', async () => {
  const session = await started(callAnswer('bash', { command: 'cd $(pwd) && git push nowhere main' }), callAnswer('bash', { command: '$NOTHING push' }));
  const [first] = await who.asked(session);
  assert.equal(first!.input.cover, undefined);
  await refused(forSession(first!), 'invalid');
  await who.decline(first!.request);
  const second = await next(session, first!);
  assert.equal(second.input.cover, undefined);
  await refused(forSession(second), 'invalid');
  await who.decline(second.request);
  await texts(session);
});

test('what only the owner may allow ends for everybody who is not the owner', async () => {
  const editor = await who.person('Former owner', 'editor');
  const session = await world.session(['Done.']);
  const give = (request: RequestId, person: typeof editor.person, ownerOnly: boolean) => world.asServer(async (ctx) => {
    const questions = await ctx.get(QuestionStore, {});
    const about = { request, session, conversation: '1', call: 'c', task: '1', action: 'x', card: 'x', type: OwnerApproval.name, title: 'x' };
    await questions.add({ ...about, cover: { key: request, kinds: ['x'], ...(ownerOnly ? { ownerOnly } : {}) } }, ctx);
    await questions.give({ request, person, by: 'x', at: epochNow() }, ctx);
    await questions.ended({ request, session }, ctx);
  });
  await give('req-owner' as RequestId, world.owner.person, true);
  await give('req-former' as RequestId, editor.person, true);
  await give('req-editor' as RequestId, editor.person, false);
  await asWorker(session, async (ctx) => {
    const own = await ctx.get(Answers, { session });
    const covered = async (key: string, ownerOnly: boolean) => (await own.covered({ call: { key, kinds: ['x'], ...(ownerOnly ? { ownerOnly } : {}) } }, ctx)) !== null;
    assert.equal(await covered('req-owner', true), true);
    assert.equal(await covered('req-former', true), false);
    assert.equal(await covered('req-former', false), false);
    assert.equal(await covered('req-editor', false), true);
    assert.equal(await covered('req-editor', true), false);
  });
  assert.deepEqual((await who.allowances(session)).map(({ request }) => request).sort(), ['req-editor', 'req-owner']);
});

test('a card offers it for nothing but doubt about one command, and says whose it is', () => {
  const cover = { key: 'k', kinds: ['x'] };
  const owners = { ...cover, ownerOnly: true };
  assert.ok(offersSession({ cover, risks: [], kind: 'command' }));
  assert.ok(offersSession({ cover: owners, risks: [RISKS.unclear], kind: 'command' }));
  for (const card of [
    { cover: undefined, risks: [] }, { cover: owners, risks: [] }, { cover, risks: [RISKS.unclear] }, { cover: owners, risks: [RISKS.unclear, RISKS.push] },
    ...Object.entries(RISKS).filter(([name]) => name !== 'unclear').map(([, risk]) => ({ cover: owners, risks: [risk] })),
    { cover: { ...owners, files: { folder: '/srv', changes: true } }, risks: [RISKS.unclear] },
  ]) assert.ok(!offersSession({ kind: 'command', ...card }), JSON.stringify(card));
  for (const kind of ['file', 'tool'] as const) assert.ok(!offersSession({ cover: owners, risks: [RISKS.unclear], kind }));
  assert.notEqual(EditorApproval.name, OwnerApproval.name);
});

test('files: the folder and all below it by their real place, for writing and editing alike', IN_SANDBOX, async () => {
  const [shelf, other] = [await outsideFolder('shelf'), await outsideFolder('other')];
  await symlink(other, join(shelf, 'out'));
  await symlink(shelf, join(world.folder, 'to-shelf'));
  const session = await started(
    write(`${shelf}/a.txt`), write(`${shelf}/deep/b.txt`), write('to-shelf/c.txt'),
    callAnswer('edit', { path: `${shelf}/a.txt`, edits: [{ oldText: 'x', newText: 'y' }] }),
    write(`${shelf}/out/d.txt`), write(`${shelf}/../climbed.txt`), write(`${shelf}/.env`),
  );
  const [asked] = await who.asked(session);
  assert.deepEqual(asked!.input.cover!.files, { folder: shelf, changes: true });
  await forSession(asked!);
  // A link in the folder that leads out of it, a path that climbs out, and a secret file: each a question of its own.
  const linked = await next(session, asked!);
  assert.equal(linked.input.target, join(other, 'd.txt'));
  await who.decline(linked.request);
  const climbed = await next(session, linked);
  assert.equal(climbed.input.path, '/run/media/climbed.txt');
  await who.decline(climbed.request);
  const secret = await next(session, climbed);
  assert.equal(secret.type, 'locbt.kit.owner-approval');
  await who.decline(secret.request);
  await texts(session);
  assert.deepEqual(['a.txt', 'deep/b.txt', 'c.txt'].map((name) => readFileSync(join(shelf, name), 'utf8')), ['y', 'x', 'x']);
  for (const file of [join(other, 'd.txt'), '/run/media/climbed.txt', join(shelf, '.env')]) assert.ok(!existsSync(file), file);
});

test('a link in an allowed folder that is turned right before the write is not followed', IN_SANDBOX, async () => {
  const [shelf, other] = [await outsideFolder('shelf'), await outsideFolder('other')];
  await mkdir(join(shelf, 'real'));
  await symlink(join(shelf, 'real'), join(shelf, 'link'));
  const { session } = await allowed(write(`${shelf}/first.txt`), write(`${shelf}/link/late.txt`));
  await world.afterGate({ turnLink: [join(shelf, 'link'), other] });
  await world.send(session);
  assert.match((await results(session, 2))[1]!, /its path names another file than when it was checked/);
  assert.ok(!existsSync(join(other, 'late.txt')) && !existsSync(join(shelf, 'real/late.txt')));
});

test('taken back while a call is about to run: it does not run, and the next one asks', async () => {
  const { session, asked } = await allowed(runs('back.txt'), runs('back.txt'), runs('back.txt'));
  await front.quiet();
  // The plugin after the gate holds the next call: the gate has let it through already.
  await world.afterGate({ holdUntilIn: '/nowhere' });
  await world.send(session);
  await eventually('the gate let the call through', () => world.holding());
  await who.takeBack(session, asked.request);
  assert.deepEqual(await who.allowances(session), []);
  await world.afterGate({});
  assert.match((await results(session, 2))[1]!, /what a person allowed in this session has ended/);
  await world.send(session);
  await who.decline((await next(session, asked)).request);
  await results(session, 3);
  assert.equal(times('back.txt'), 1);
});

test('taken back before the first call ran: that one does not run either', async () => {
  await world.afterGate({ holdUntilIn: '/nowhere' });
  const session = await started(runs('first.txt'));
  const [asked] = await who.asked(session);
  await front.quiet();
  await forSession(asked!);
  await eventually('the gate let the call through', () => world.holding());
  await who.takeBack(session, asked!.request);
  await world.afterGate({});
  assert.match((await texts(session))[0]!, /has ended/);
  assert.equal(times('first.txt'), 0);
});

test("the session's subagents are covered", async () => {
  const child = await world.model([runs('family.txt'), 'Done.']);
  const spawn = script(`return await tools.pi__subagents__tools__spawn(${JSON.stringify({ name: 'child', task: 'Go.', context: 'fresh', model: child })});`);
  const { session } = await allowed(runs('family.txt'), spawn);
  await world.send(session);
  await eventually('the subagent ran it', () => times('family.txt') === 2);
  assert.equal((await who.allowances(session)).length, 1);
});

test('a restart keeps it; an archive ends it, also after a restore', async () => {
  const { session, asked } = await allowed(runs('kept.txt'), runs('kept.txt'), runs('kept.txt'));
  await world.restart();
  await world.send(session);
  await results(session, 2);
  assert.equal(times('kept.txt'), 2);
  await who.archive(session, true);
  await who.archive(session, false);
  await world.send(session);
  await who.decline((await next(session, asked)).request);
  await results(session, 3);
  assert.deepEqual(await who.allowances(session), []);
  assert.equal(times('kept.txt'), 2);
});

test('it ends when who gave it may no longer answer there, and two people each give their own', async () => {
  const [ann, ben] = [await who.person('Ann', 'editor'), await who.person('Ben', 'editor')];
  const session = await world.session([runs('ann.txt'), runs('ben.txt'), 'Done.', runs('ann.txt'), runs('ben.txt'), 'Done.']);
  await world.send(session);
  const [first] = await who.asked(session, 1, ann);
  await forSession(first!, ann);
  const second = await next(session, first!);
  await forSession(second, ben);
  await world.finished(session);
  assert.deepEqual((await who.allowances(session, ben)).map(({ by }) => by), ['Ann', 'Ben']);
  await world.asOwner(async (ctx) => {
    const project = await ctx.get(Workspace, { workspace: world.project });
    await project.setRole!({ party: { kind: 'person', person: ann.person }, role: 'viewer' }, ctx);
  });
  await world.send(session);
  const again = await next(session, second);
  assert.equal(again.input.text, command('ann.txt'));
  await who.decline(again.request);
  await results(session, 4);
  assert.deepEqual([times('ann.txt'), times('ben.txt')], [1, 2]);
  assert.deepEqual((await who.allowances(session, ben)).map(({ by }) => by), ['Ben']);
});

test('who may not answer may look and take nothing back; another Editor may', async () => {
  const [watcher, helper, editor] = await Promise.all([who.person('Watcher', 'viewer'), who.person('Helper', 'participant'), who.person('Other', 'editor')]);
  const { session, asked } = await allowed(runs('seen.txt'));
  assert.equal((await who.allowances(session, watcher)).length, 1);
  for (const one of [watcher, helper]) await assert.rejects(who.takeBack(session, asked.request, one));
  assert.equal((await who.allowances(session)).length, 1);
  await who.takeBack(session, asked.request, editor);
  assert.deepEqual(await who.allowances(session), []);
});

test('a worker can only ask whether a call is covered: nothing it says gives, keeps or widens anything', async () => {
  const session = await started(runs('worker.txt'));
  const [asked] = await who.asked(session);
  const { key, kinds } = asked!.input.cover!;
  await asWorker(session, async (ctx) => {
    const own = await ctx.get(Answers, { session });
    assert.equal(await own.covered({ call: { key, kinds } }, ctx), null);
    await refused(ctx.get(SessionAllowances, { session }), 'forbidden');
    // A card with a wider offer than the one that was shown.
    const shown: ShownCall = asked!.input;
    const about = { request: asked!.request, conversation: '1', call: 'c', task: '1', action: 'x', card: shown.digest, title: 'x' };
    await refused(own.record({ ...about, shown: { ...shown, cover: { key, kinds: [...kinds, 'more'] } } }, ctx), 'forbidden');
  });
  await forSession(asked!);
  await texts(session);
  await asWorker(session, async (ctx) => {
    const own = await ctx.get(Answers, { session });
    assert.notEqual(await own.covered({ call: { key, kinds } }, ctx), null);
    assert.equal(await own.covered({ call: { key, kinds: [...kinds, 'something new'] } }, ctx), null);
    assert.equal(await own.covered({ call: { key, kinds: [] } }, ctx), null);
    assert.equal(await own.covered({ call: { key: 'another', kinds } }, ctx), null);
    assert.equal(await own.covered({ call: { key, kinds, file: '/srv/x' } }, ctx), null);
  });
  const other = await world.session(['Done.']);
  await asWorker(other, async (ctx) => {
    assert.equal(await (await ctx.get(Answers, { session: other })).covered({ call: { key, kinds } }, ctx), null);
  });
});

test('the switch that refuses every call ends it for good', async () => {
  const { session, asked } = await allowed(runs('switch.txt'), runs('switch.txt'));
  await world.asServer(async (ctx) => {
    const questions = await ctx.get(QuestionStore, {});
    await questions.refuse({ on: true }, ctx);
    await questions.refuse({ on: false }, ctx);
  });
  assert.deepEqual(await who.allowances(session), []);
  await world.send(session);
  await who.decline((await next(session, asked)).request);
  await results(session, 2);
  assert.equal(times('switch.txt'), 1);
});

test('a session that is removed takes its own with it, and no other', async () => {
  const [gone, stays] = [await allowed(runs('gone.txt')), await allowed(runs('stays.txt'))];
  await who.archive(gone.session, true);
  await world.asOwner(async (ctx) => {
    const project = await ctx.get(Workspace, { workspace: world.project });
    await project.removeWorkspace!({ workspace: gone.session as unknown as WorkspaceId }, ctx);
  });
  const given = (session: SessionId) => world.asServer(async (ctx) => (await (await ctx.get(QuestionStore, {})).givenIn({ session }, ctx)).length);
  await eventually('its record is gone', async () => (await given(gone.session)) === 0);
  assert.equal(await given(stays.session), 1);
});

test('an apply with the kit leaves it, and one without the kit ends it', async () => {
  const { session } = await allowed(runs('apply.txt'));
  await world.server.apply(context);
  await world.restart();
  assert.equal((await who.allowances(session)).length, 1);

  // A Pi of its own, where the kit can be taken out and put back, with nobody the wiser.
  const other = await World.start({ questions: 'open', kitFrom: 'plugin folder' });
  try {
    const there = people(other);
    const working = await other.session([runs('off.txt'), 'Done.']);
    await other.send(working);
    await there.answer((await there.asked(working))[0]!.request, true, other.owner, true);
    await other.finished(working);
    assert.equal((await there.allowances(working)).length, 1);
    const link = join(other.server.userRoot, 'pi-light-kit');
    await rm(link);
    await other.server.apply(context);
    await symlink(other.kit, link);
    await other.server.apply(context);
    assert.deepEqual(await there.allowances(working), []);
  } finally {
    await other.close();
  }
});
