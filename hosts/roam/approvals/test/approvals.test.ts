// What a question lets run and what not, in sessions of a real Pi Roam server with real people: the files the commands
// make decide, not the answers the agent gets.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import {
  AllPeople, type PiRoamPrincipal, Request, RequestInbox, type RequestId, type SessionId, SessionRequests, SessionRequestWrites,
} from '@earendil-works/pi-roam/v1';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { refused } from '@earendil-works/pi-roam/v1/testing';
import { callAnswer, context, eventually, script, scriptValue, World } from '../../guards/test/world.ts';
import { Answers, WaitingCalls } from '../contract.ts';
import { beforeGate } from './before-gate.ts';
import { people } from './people.ts';

let world: World;
let who: ReturnType<typeof people>;
/** What a plugin in front of the gate does to the next calls of `bash`. */
let front: Awaited<ReturnType<typeof beforeGate>>;
before(async () => {
  front = await beforeGate();
  world = await World.start({ questions: 'open', plugins: [front.plugin] });
  who = people(world);
  await world.proveHome();
});
afterEach(async () => {
  await world.afterGate({});
  await front.rewrite(undefined);
  assert.ok(world.homeIsWhole());
  // Archiving a session ends its worker, sometimes while it tells the server that its call ended: that is made up for
  // when the worker starts again (worker-part.ts).
  assert.deepEqual(world.server.errors.filter((error) => (error as { error?: { kind?: string } }).error?.kind !== 'transaction_cancelled'), []);
});
after(async () => {
  await world?.close();
  await front?.remove();
});

/** A command that asks people who may change the session, and only makes a file. */
const ordinary = (file: string) => callAnswer('bash', { command: `env A=1 touch ${file}` });
/** One that asks the owner, for its comment. */
const highRisk = (file: string) => callAnswer('bash', { command: `touch ${file} # pi-roam` });

/** A session whose agent makes these calls and then says "Done."; it has already started. */
async function started(...answers: readonly string[]): Promise<SessionId> {
  const session = await world.session([...answers, 'Done.']);
  await world.send(session);
  return session;
}
const texts = async (session: SessionId) => (await world.finished(session)).map(({ text }) => text);
const NO_OTHER_WAY = /Do not try another way to do the same/;

test('a yes runs exactly this call, once', async () => {
  const session = await started(ordinary('yes.txt'), ordinary('yes.txt'));
  const [first] = await who.asked(session);
  assert.equal(first!.type, 'locbt.kit.approval');
  assert.equal(first!.input.text, 'env A=1 touch yes.txt');
  assert.equal(first!.input.folder, world.folder);
  assert.ok(!world.made('yes.txt'));
  await who.answer(first!.request, true);
  await eventually('the command ran', () => world.made('yes.txt'));
  // The very same call again is another question.
  const [second] = await who.asked(session);
  assert.notEqual(second!.request, first!.request);
  await who.decline(second!.request);
  const [ran, again] = await texts(session);
  assert.doesNotMatch(ran!, /did not run/);
  assert.match(again!, /did not run/);
});

test('a no, a decline, and a Stop before the answer run nothing, and say so plainly', async () => {
  for (const [file, end] of [
    ['no.txt', (request: RequestId) => who.answer(request, false)],
    ['decline.txt', (request: RequestId) => who.decline(request)],
  ] as const) {
    const session = await started(ordinary(file));
    await end((await who.asked(session))[0]!.request);
    const [text] = await texts(session);
    assert.match(text!, /it needs a person's approval because it runs another command through env\.\nA person refused it\./);
    assert.match(text!, NO_OTHER_WAY);
    assert.ok(!world.made(file));
  }
  const session = await started(ordinary('stopped.txt'));
  const [asked] = await who.asked(session);
  await world.stop(session);
  await eventually('the question is withdrawn', async () => (await who.read(asked!.request)).outcome?.kind === 'closed');
  await refused(who.answer(asked!.request, true), 'invalid');
  assert.ok(!world.made('stopped.txt'));
});

test('a Stop right after the yes, before the command starts, runs nothing', async () => {
  // The plugin after the gate holds the call until the session works in a folder it never goes to.
  await world.afterGate({ holdUntilIn: '/nowhere' });
  const session = await started(ordinary('late-stop.txt'));
  await who.answer((await who.asked(session))[0]!.request, true);
  await eventually('the gate let the call through', () => world.holding());
  await world.stop(session);
  await world.afterGate({});
  await eventually('the call ended', async () => (await world.results(session)).length === 1);
  assert.ok(!world.made('late-stop.txt'));
});

test('a dotenv file is read only after the owner said yes', async () => {
  await writeFile(join(world.folder, '.env'), 'KEY=SECRET_VALUE\n');
  const session = await started(callAnswer('read', { path: '.env' }), callAnswer('read', { path: '.env' }));
  const [first] = await who.asked(session);
  assert.equal(first!.type, 'locbt.kit.owner-approval');
  assert.deepEqual(first!.input.risks, ['reads or changes something secret']);
  assert.equal(first!.input.path, join(world.folder, '.env'));
  await who.answer(first!.request, false);
  await who.answer((await who.asked(session))[0]!.request, true);
  const [no, yes] = await texts(session);
  assert.ok(!no!.includes('SECRET_VALUE'));
  assert.ok(yes!.includes('SECRET_VALUE'));
});

test('other arguments, another folder or other reasons after the question run nothing', async () => {
  // Another plugin in front of the gate changes the command while a person reads the first one.
  const changed = await started(ordinary('asked-for.txt'));
  const [question] = await who.asked(changed);
  await front.quiet();
  await front.rewrite('env A=1 touch something-else.txt');
  await who.answer(question!.request, true);
  assert.match((await texts(changed))[0]!, /no longer what the person was asked about/);
  await front.rewrite(undefined);

  // The same command with another time limit is another call.
  const timed = await started(ordinary('timed.txt'));
  const [untimed] = await who.asked(timed);
  await front.quiet();
  await front.rewrite('env A=1 touch timed.txt', 5);
  await who.answer(untimed!.request, true);
  assert.match((await texts(timed))[0]!, /no longer what the person was asked about/);
  await front.rewrite(undefined);

  const elsewhere = await world.newFolder('elsewhere');
  const moved = await started(ordinary('moved.txt'));
  const [here] = await who.asked(moved);
  await front.quiet();
  await world.move(moved, elsewhere);
  await who.answer(here!.request, true);
  assert.match((await texts(moved))[0]!, /no longer what the person was asked about/);

  for (const file of ['asked-for.txt', 'something-else.txt', 'timed.txt', 'moved.txt']) assert.ok(!world.made(file), file);
  assert.ok(!existsSync(join(elsewhere, 'moved.txt')));
});

test('a command that the rules refuse by now does not run, although a person allowed it', async () => {
  const session = await started(ordinary('changed-guard.txt'));
  const [asked] = await who.asked(session);
  await front.quiet();
  const guard = join(world.kit, 'extensions/kit-runtime/hooks/destructive-command-guard.cjs');
  const text = readFileSync(guard, 'utf8');
  await writeFile(guard, "console.error('refused by now'); process.exit(2);");
  try {
    await who.answer(asked!.request, true);
    assert.match((await texts(session))[0]!, /refused by now/);
  } finally {
    await writeFile(guard, text);
  }
  assert.ok(!world.made('changed-guard.txt'));
});

test('of two waiting calls, a yes runs only its own', async () => {
  const [one, two] = await Promise.all([started(ordinary('one.txt')), started(ordinary('two.txt'))]);
  const [first] = await who.asked(one);
  await who.asked(two);
  await who.answer(first!.request, true);
  await world.finished(one);
  assert.ok(world.made('one.txt') && !world.made('two.txt'));
  await world.stop(two);
});

test('the calls of a script wait each for itself, and a script that ends early withdraws what is left', async () => {
  const session = await started(script(`return await Promise.all(["a", "b", "c", "d"].map(async (name) => {
    try { await tools.bash({ command: "env A=1 touch script-" + name + ".txt" }); return "ran"; } catch (error) { return String(error); }
  }))`));
  for (const { request, input } of await who.asked(session, 4)) await who.answer(request, /script-[bd]/.test(input.text));
  const [a, b, c, d] = scriptValue((await world.finished(session))[0]!) as string[];
  assert.deepEqual([b, d], ['ran', 'ran']);
  for (const text of [a, c]) assert.match(text!, /A person refused it[\s\S]*Do not try another way/);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((name) => world.made(`script-${name}.txt`)), [false, true, false, true]);

  const racing = await started(script(`return await Promise.race([
    tools.bash({ command: "env A=1 touch race-lost.txt" }), tools.bash({ command: "env A=1 touch race-won.txt" })])`));
  const [lost, won] = (await who.asked(racing, 2)).toSorted((x, y) => (x.input.text < y.input.text ? -1 : 1));
  await who.answer(won!.request, true);
  await world.finished(racing);
  await eventually('the other question is withdrawn', async () => (await who.read(lost!.request)).outcome?.kind === 'closed');
  assert.ok(world.made('race-won.txt') && !world.made('race-lost.txt'));
});

for (const waits of [true, false]) {
  test(`a subagent's calls wait too, ${waits ? 'waited for' : 'on its own'}, and stopping it withdraws the question`, async () => {
    const name = `helper-${waits}`;
    const model = await world.model([ordinary(`${name}-yes.txt`), ordinary(`${name}-no.txt`), 'Done.']);
    const spawn = { name, task: 'Go.', model, ...(waits ? { wait: true } : {}) };
    const session = await started(script(`return await tools.pi__subagents__tools__spawn(${JSON.stringify(spawn)})`));
    const [yes] = await who.asked(session);
    assert.ok(!world.made(`${name}-yes.txt`));
    await who.answer(yes!.request, true);
    await eventually('it ran', () => world.made(`${name}-yes.txt`));
    const [no] = await who.asked(session);
    await who.answer(no!.request, false);
    await world.finished(session);
    assert.ok(!world.made(`${name}-no.txt`));

    const other = `${name}-2`;
    const second = await world.model([ordinary(`${other}.txt`), 'Done.']);
    const stopping = await started(script(`const { conversation } = await tools.pi__subagents__tools__spawn(${JSON.stringify({ name: other, task: 'Go.', model: second })});
      const agents = (await tools.pi__subagents__tools__list({})).agents;
      return agents.find((agent) => agent.name === ${JSON.stringify(other)}).conversation;`));
    const [left] = await who.asked(stopping);
    const conversation = String(scriptValue((await world.finished(stopping))[0]!)) as ConversationKey;
    await who.as(world.owner, async (ctx) => {
      const { AgentConversation } = await import('@earendil-works/pi-roam/v1/sessions');
      const { withTicks } = await import('@earendil-works/pi-roam/v1');
      await withTicks(await ctx.get(AgentConversation, { session: stopping, conversation }), 'stop')!.abort(ctx);
    });
    await eventually('its question is withdrawn', async () => (await who.read(left!.request)).outcome?.kind === 'closed');
    assert.ok(!world.made(`${other}.txt`));
  });
}

test('a restart, and an update of the kit, leave the calls waiting and run none', async () => {
  const session = await started(ordinary('after-restart.txt'));
  const [asked] = await who.asked(session);
  await world.restart();
  // Its worker starts again and passes the gate again: the same question, not a second one.
  await world.results(session);
  assert.deepEqual((await who.asked(session)).map(({ request }) => request), [asked!.request]);
  const worker = join(world.kit, 'worker.ts');
  const text = readFileSync(worker, 'utf8');
  for (let version = 1; version <= 3; version++) {
    await writeFile(worker, `${text}Object.assign(globalThis, { kitVersion: ${version} });\n`);
    await world.server.apply(context);
    assert.deepEqual((await who.asked(session)).map(({ request }) => request), [asked!.request]);
    assert.ok(!world.made('after-restart.txt'));
  }
  await who.answer(asked!.request, true);
  await world.finished(session);
  assert.ok(world.made('after-restart.txt'));
});

test('an archived session\'s question is closed, and its call does not run after the session is restored', async () => {
  const session = await started(ordinary('archived.txt'));
  const [asked] = await who.asked(session);
  await who.archive(session, true);
  await assert.rejects(who.answer(asked!.request, true));
  await who.archive(session, false);
  const [text] = await texts(session);
  assert.match(text!, /withdrawn before anybody answered/);
  assert.ok(!world.made('archived.txt'));
});

test('an ordinary question: a Viewer and a Participant may not answer, an Editor may', async () => {
  const [viewer, participant, editor] = await Promise.all([who.person('Vi', 'viewer'), who.person('Pa', 'participant'), who.person('Edi', 'editor')]);
  const session = await started(ordinary('by-editor.txt'));
  const [asked] = await who.asked(session, 1, editor);
  for (const person of [viewer, participant]) {
    await refused(who.answer(asked!.request, true, person), 'forbidden');
    await refused(who.decline(asked!.request, person), 'forbidden');
  }
  assert.ok(!world.made('by-editor.txt'));
  await who.answer(asked!.request, true, editor);
  await world.finished(session);
  assert.ok(world.made('by-editor.txt'));
  const { outcome } = await who.read(asked!.request);
  assert.deepEqual(outcome?.kind === 'resolved' && outcome.answers?.map(({ person }) => person), [editor.person]);
});

test('a high-risk question: only the owner may answer, whatever role others have', async () => {
  const others = await Promise.all((['viewer', 'editor', 'admin'] as const).map((role) => who.person(`Other ${role}`, role)));
  const session = await started(highRisk('by-owner.txt'), callAnswer('bash', { command: 'git push origin main' }));
  const [asked] = await who.asked(session);
  assert.equal(asked!.type, 'locbt.kit.owner-approval');
  for (const person of others) {
    await refused(who.answer(asked!.request, true, person), 'forbidden');
    await refused(who.decline(asked!.request, person), 'forbidden');
    assert.equal(await who.as(person, async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)), 0);
  }
  assert.ok(!world.made('by-owner.txt'));
  await who.answer(asked!.request, true);
  await eventually('it ran', () => world.made('by-owner.txt'));
  const [push] = await who.asked(session);
  assert.deepEqual(push!.input.risks, ['pushes to a remote repository']);
  await who.answer(push!.request, false);
  await world.finished(session);
});

test('an agent cannot answer: no tool does it, its worker is refused, and withdrawing its question runs nothing', async () => {
  const session = await started(script(`
    const names = ALL_TOOLS.map(({ name }) => name).filter((name) => /answer|approve|allow|respond|resolve/.test(name));
    const waiting = tools.bash({ command: "env A=1 touch by-agent.txt" }).then(() => "ran", String);
    const own = async () => (await tools.pi__things__workspace__requests({})).requests ?? (await tools.pi__things__workspace__requests({})).rows;
    let open = [];
    while (open.length === 0) { open = (await own()).filter(({ status }) => status === "open"); }
    await tools.pi__things__workspace__withdraw({ request: open[0].request });
    return { names, outcome: await waiting };`));
  const { names, outcome } = scriptValue((await world.finished(session))[0]!) as { names: string[]; outcome: string };
  // These read a subagent's or another session's last answer, answer a subagent's question or resolve a review comment.
  assert.deepEqual(names.sort(), ['pi__agent_to_agent__messages__answer', 'pi__subagents__tools__answer', 'pi__vcs__tools__resolve']);
  assert.match(outcome, /withdrawn before anybody answered/);
  assert.ok(!world.made('by-agent.txt'));

  const waiting = await started(ordinary('by-worker.txt'));
  const [asked] = await who.asked(waiting);
  await asWorker(waiting, async (ctx) => {
    await refused(ctx.get(Request, { request: asked!.request }).then((request) => request.answer!({ answer: { allow: true } }, ctx)), 'forbidden');
  });
  await world.stop(waiting);
  assert.ok(!world.made('by-worker.txt'));
});

/** Runs `fn` with the rights of a session's worker, as code of an agent's session at best has them. */
async function asWorker<T>(session: SessionId, fn: Parameters<typeof who.as<T>>[1]): Promise<T> {
  const principal: PiRoamPrincipal = { kind: 'worker', session };
  return (await world.server.client(principal, context)).root(fn, context);
}

test("a session learns nothing of another session's answer, and of its own only with the right conversation, call and action", async () => {
  const [mine, other] = await Promise.all([started(ordinary('mine.txt')), started(ordinary('other.txt'))]);
  const [[asked], [foreign]] = await Promise.all([who.asked(mine), who.asked(other)]);
  const call = asked!.conversation!.toolCall!;
  await asWorker(other, async (ctx) => {
    await refused(ctx.get(Answers, { session: mine }), 'forbidden');
    await refused(ctx.get(WaitingCalls, { session: mine }), 'forbidden');
    await refused(ctx.get(SessionRequests, { session: mine }), 'forbidden');
    const own = await ctx.get(Answers, { session: other });
    const theirs = { request: asked!.request, conversation: '1', call, action: 'x' };
    await refused(own.answer(theirs, ctx), 'forbidden');
    await refused(own.record({ ...theirs, task: '1', title: 'x' }, ctx), 'forbidden');
    await own.ended({ request: asked!.request }, ctx);
    assert.deepEqual((await own.waiting({}, ctx)).map(({ request }) => request), [foreign!.request]);
  });
  await asWorker(mine, async (ctx) => {
    const own = await ctx.get(Answers, { session: mine });
    // What the other session said about this request changed nothing.
    assert.deepEqual((await own.waiting({}, ctx)).map(({ request }) => request), [asked!.request]);
    for (const wrong of [{ conversation: '2' }, { call: 'another' }, { action: 'another' }]) {
      await refused(own.answer({ request: asked!.request, conversation: '1', call, action: 'x', ...wrong }, ctx), 'forbidden');
    }
    // Written once: it cannot be bound to something else later.
    await refused(own.record({ request: asked!.request, conversation: '1', call, action: 'x', task: '1', title: 'x' }, ctx), 'forbidden');
    // A question of another kind is none of the kit's.
    const raised = await (await ctx.get(SessionRequestWrites, { session: mine })).raise({
      type: 'pi.things.question', input: { question: 'Go on?' }, why: 'x', origin: { conversation: '1', toolCall: 'c' }, invocation: '1',
    }, ctx);
    await refused(own.record({ request: raised.request, conversation: '1', call: 'c', action: 'x', task: '1', title: 'x' }, ctx), 'forbidden');
  });
  for (const principal of [world.owner, { kind: 'server' }] as const) {
    const client = principal.kind === 'server' ? undefined : await world.server.client(principal, context);
    if (client !== undefined) await refused(client.root((ctx) => ctx.get(Answers, { session: mine }), context), 'forbidden');
  }
  await Promise.all([world.stop(mine), world.stop(other)]);
  assert.ok(!world.made('mine.txt') && !world.made('other.txt'));
});

test('a signal that only looks like an answer wakes the call and runs nothing', async () => {
  const session = await started(ordinary('forged.txt'));
  const [asked] = await who.asked(session);
  await front.forge(asked!.request);
  await eventually('the forged signal was sent', () => front.forged());
  // It ends in an error or waits on; either way the server's record decides.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.ok(!world.made('forged.txt'));
  await world.stop(session);
  assert.ok(!world.made('forged.txt'));
});

test('a yes of somebody who was removed since counts for nothing', async () => {
  const editor = await who.person('Gone', 'editor');
  await world.afterGate({});
  const session = await started(ordinary('by-removed.txt'));
  const [asked] = await who.asked(session, 1, editor);
  // The call sleeps while the person is removed right after the answer: the answer goes with them.
  await who.answer(asked!.request, true, editor);
  await world.finished(session);
  await who.as(world.owner, async (ctx) => (await ctx.get(AllPeople, {})).removePerson({ person: editor.person }, ctx));
  const { answerOf } = await import('../server-part.ts');
  assert.equal(answerOf({ kind: 'resolved', request: asked!.request, at: 1 as never, result: { allow: true }, answers: [] }, false, world.owner.person).kind, 'refused');
});

test('what is too long for a person to check is not asked at all', async () => {
  await mkdir(join(world.folder, 'long'), { recursive: true });
  const session = await started(script('return await tools.bash({ command: "env A=1 touch long.txt # " + "x".repeat(25_000) })'));
  const [text] = await texts(session);
  assert.match(text!, /Nobody was asked, because it is 25,\d{3} characters long/);
  assert.ok(!world.made('long.txt'));
});

test('a question nobody answers in time ends the call, and an answer after that is refused', async () => {
  // The kit's own copy, with a much shorter time to answer.
  const short = await World.start({ questions: 'open', prepare: async ({ kit }) => {
    const contract = join(kit, 'hosts/roam/approvals/contract.ts');
    const text = readFileSync(contract, 'utf8');
    assert.ok(text.includes('lasts: 7 * 86_400_000'));
    await writeFile(contract, text.replace('lasts: 7 * 86_400_000', 'lasts: 4_000'));
  } });
  try {
    const there = people(short);
    const session = await short.session([ordinary('expired.txt'), 'Done.']);
    await short.send(session);
    const [asked] = await there.asked(session);
    const [result] = await short.finished(session);
    assert.match(result!.text, /Nobody answered in time\. Do not try another way/);
    await assert.rejects(there.answer(asked!.request, true));
    assert.ok(!short.made('expired.txt'));
  } finally {
    await short.close();
  }
});
