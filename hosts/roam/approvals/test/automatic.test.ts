// "Approve automatically", in sessions of a real Pi Roam server with real people: what runs without a question, what
// stays refused, who can switch it, and what ends it.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { type Rung, type SessionId, until } from '@earendil-works/pi-roam/v1';
import type { Approvals } from '../../guards/approvals.ts';
import { withAutomaticYes } from '../../guards/automatic-approvals.ts';
import { callAnswer, context, eventually, script, World } from '../../guards/test/world.ts';
import { Answers, AutomaticApprovals } from '../contract.ts';
import { QuestionStore } from '../store.ts';
import { people } from './people.ts';

let world: World;
let who: ReturnType<typeof people>;
before(async () => {
  world = await World.start({ questions: 'open' });
  who = people(world);
  await world.proveFolders();
});
afterEach(() => {
  assert.ok(world.homeIsWhole());
});
after(() => world?.close());

/** Asks an ordinary question, and leaves `file` when it runs. */
const makes = (file: string) => callAnswer('bash', { command: `env A=1 tee ${file} <<< ran` });
/** Asks the owner, because nobody can tell where it changes to, and leaves `file` when it runs. */
const makesUnclear = (file: string) => callAnswer('bash', { command: `cd "$(pwd)" && echo ran > ${file}` });
const NOBODY = /Nobody was asked about this \w+, because approvals are automatic here\. It would have asked because /;

/** A session with these calls, in which approvals are automatic from the start. */
async function automatic(...answers: readonly string[]): Promise<SessionId> {
  const session = await world.session([...answers, 'Done.']);
  await who.automatic(session, true);
  await world.send(session);
  return session;
}
const texts = async (session: SessionId) => (await world.finished(session)).map(({ text }) => text);
/** Whether calls of `session` run without a question now, as its worker is told. */
const counts = async (session: SessionId, at = world) =>
  (await at.server.client({ kind: 'worker', session }, context)).root(async (ctx) => (await ctx.get(Answers, { session })).automatic({}, ctx), context);

test('off, which it is at first, a call asks', async () => {
  const session = await world.session([makes('off.txt'), 'Done.']);
  await world.send(session);
  const [asked] = await who.asked(session);
  await who.decline(asked!.request);
  await world.finished(session);
  assert.ok(!world.made('off.txt'));
});

test('ordinary and high-risk questions run at once, and the result says what was not asked', async () => {
  const [one, two] = await texts(await automatic(makes('one.txt'), makesUnclear('two.txt')));
  assert.match(one!, NOBODY);
  assert.match(two!, NOBODY);
  assert.ok(world.made('one.txt') && world.made('two.txt'));
});

test('a push runs too', async () => {
  const remote = join(await world.newFolder('remote'), 'r.git');
  const commit = 'git -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m one';
  const [, pushed] = await texts(await automatic(
    callAnswer('bash', { command: `git init -q -b main && git init -q --bare ${remote} && git remote add origin ${remote} && ${commit}` }),
    callAnswer('bash', { command: 'git push origin main' }),
  ));
  assert.match(pushed!, NOBODY);
  assert.ok(existsSync(join(remote, 'refs/heads/main')), pushed);
});

test('changes to Pi Roam itself run', async () => {
  const folder = join(await world.newFolder('plugins'), 'reading-list');
  const args = { folder, name: 'acme.reading', description: 'What to read.' };
  const [made] = await texts(await automatic(script(`return await tools.pi__control__plugins__new(${JSON.stringify(args)})`)));
  assert.ok(existsSync(join(folder, 'plugin.json')), made);
  assert.match(made!, NOBODY);
});

test('files with secrets and what the guards refuse stay blocked, and nobody is asked', async () => {
  const names = ['.env', '.env.local'];
  for (const name of names) await writeFile(join(world.folder, name), 'TOKEN=not-for-agents');
  const results = await world.finished(await automatic(
    callAnswer('read', { path: '.env' }), callAnswer('bash', { command: 'cat .env.local' }), callAnswer('bash', { command: 'cat .en*' }),
    callAnswer('bash', { command: 'cat ~/.gnupg/*' }), callAnswer('bash', { command: 'cat ~/.ssh/id_ed25519' }),
    callAnswer('write', { path: join(world.kit, 'worker.ts'), content: 'x' }),
  ));
  assert.equal(results.length, 6);
  for (const { text, isError } of results) {
    assert.ok(isError, text);
    assert.doesNotMatch(text, /not-for-agents/);
    assert.doesNotMatch(text, NOBODY);
  }
  for (const name of names) await rm(join(world.folder, name));
});

test('subagents ask nobody either', async () => {
  const { provider, model } = await world.model([makes('child.txt'), 'Done.']);
  const task = { name: 'Child', task: 'Go.', model: { provider, model, thinking: 'off' } };
  const [spawned] = await texts(await automatic(script(`return await tools.pi__subagents__tools__spawn(${JSON.stringify(task)})`)));
  await eventually(`the subagent made its file; ${spawned}`, () => world.made('child.txt'));
});

test('it holds for one session or for every one, and off counts from the next call on', async () => {
  const session = await world.session([makes('here-1.txt'), 'Done.', makes('here-2.txt'), 'Done.']);
  const other = await world.session([makes('other.txt'), 'Done.']);
  await who.automatic(session, true);
  assert.deepEqual([await counts(session), await counts(other)], [true, false]);
  await world.send(session);
  await world.finished(session);
  assert.ok(world.made('here-1.txt'));
  await who.automatic(session, false);
  await world.send(session);
  const [asked] = await who.asked(session);
  await who.decline(asked!.request);
  assert.ok(!world.made('here-2.txt'));

  await who.automatic(session, true, true);
  await world.send(other);
  await world.finished(other);
  assert.ok(world.made('other.txt'));
  await who.automatic(session, false, true);
  assert.equal(await counts(other), false);
});

test('a question that waits already still needs its answer', async () => {
  const session = await world.session([makes('waits.txt'), 'Done.']);
  await world.send(session);
  const [asked] = await who.asked(session);
  await who.automatic(session, true);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.ok(!world.made('waits.txt'));
  await who.answer(asked!.request, true);
  await world.finished(session);
  assert.ok(world.made('waits.txt'));
});

test('calls stay refused while every call is refused', async () => {
  const refuse = (on: boolean) => world.asServer(async (ctx) => (await ctx.get(QuestionStore, {})).refuse({ on }, ctx));
  await refuse(true);
  try {
    const [text] = await texts(await automatic(makes('refused.txt')));
    assert.match(text!, /every call is refused at the moment/);
    assert.ok(!world.made('refused.txt'));
  } finally {
    await refuse(false);
  }
});

test('when it cannot be looked up, a person is asked', async () => {
  const approvals = { wasAsked: async () => false, decide: async () => ({ kind: 'block', reason: 'a person was asked' }) } as unknown as Approvals;
  const { decide } = withAutomaticYes(async () => { throw new Error('gone'); }, approvals);
  assert.deepEqual(await decide({ reasons: ['x'] } as never, {} as never, context), { kind: 'block', reason: 'a person was asked' });
});

// The last two: who joins here stays in the project.
test('it counts only while nobody but the owner can send messages there', async () => {
  const session = await world.session([makes('others.txt'), 'Done.']);
  await who.automatic(session, true);
  await who.person('Viewer', 'viewer' as Rung);
  assert.equal(await counts(session), true);
  await who.person('Participant', 'participant' as Rung);
  assert.equal(await counts(session), false);
  await world.send(session);
  const [asked] = await who.asked(session);
  await who.decline(asked!.request);
  await world.finished(session);
  assert.ok(!world.made('others.txt'));
});

test('only an owner can switch it: no Admin and no agent', async () => {
  const session = await world.session(['Done.']);
  const admin = await who.person('Admin', 'admin' as Rung);
  await who.as(admin, async (ctx) => {
    const held = await ctx.get(AutomaticApprovals, { session });
    await assert.rejects(async () => held.set!({ everywhere: false, on: true }, ctx));
  });
  assert.equal(await who.as(world.owner, async (ctx) => until((await ctx.get(AutomaticApprovals, { session })).here, () => true, ctx)), false);
  const agent = async () => (await world.server.client({ kind: 'worker', session }, context)).root(async (ctx) =>
    (await ctx.get(AutomaticApprovals, { session })).set!({ everywhere: true, on: true }, ctx), context);
  await assert.rejects(agent, /only for people in this session/);
});
