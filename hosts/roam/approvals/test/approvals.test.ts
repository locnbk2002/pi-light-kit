// What a question lets run and what not, in sessions of a real Pi Roam server with real people: the files the commands
// make decide, not the answers the agent gets.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import {
  AllPeople, type PiRoamPrincipal, Request, RequestInbox, type RequestId, type SessionId, SessionRequests, SessionRequestWrites,
  PI_WORKSPACE, Workspace,
} from '@earendil-works/pi-roam/v1';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { refused } from '@earendil-works/pi-roam/v1/testing';
import { callAnswer, context, eventually, script, scriptValue, standIn, World, type WorldOptions } from '../../guards/test/world.ts';
import { Answers, EditorApproval, type ShownCall, WaitingCalls } from '../contract.ts';
import { cardDigest } from '../digest.ts';
import { archivedSessions, lastArchive } from '../pi-roam-store.ts';
import { QuestionStore } from '../store.ts';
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
  await world.proveFolders();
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
/** One that asks the owner, for the program it names. */
const highRisk = (file: string) => callAnswer('bash', { command: `touch ${file} && : pi-roam` });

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
  const [asked] = await who.asked(session);
  await front.quiet();
  await who.answer(asked!.request, true);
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

/**
 * A yes to a question whose call is another one by now. Such a call may pass the gate again by itself before the yes
 * comes, and ends then: its question is closed. Either way what the agent gets says how it went, and that is waited for.
 */
const yesOrGone = (request: RequestId) => who.answer(request, true).catch(async (error) => {
  if ((await who.read(request)).outcome?.kind !== 'closed') throw error;
});

test('other arguments, another folder or other reasons after the question run nothing', async () => {
  // Another plugin in front of the gate changes the command while a person reads the first one.
  const changed = await started(ordinary('asked-for.txt'));
  const [question] = await who.asked(changed);
  await front.quiet();
  await front.rewrite('env A=1 touch something-else.txt');
  await yesOrGone(question!.request);
  assert.match((await texts(changed))[0]!, /no longer what the person was asked about/);
  await front.rewrite(undefined);

  // The same command with another time limit is another call.
  const timed = await started(ordinary('timed.txt'));
  const [untimed] = await who.asked(timed);
  await front.quiet();
  await front.rewrite('env A=1 touch timed.txt', 5);
  await yesOrGone(untimed!.request);
  assert.match((await texts(timed))[0]!, /no longer what the person was asked about/);
  await front.rewrite(undefined);

  const elsewhere = await world.newFolder('elsewhere');
  const moved = await started(ordinary('moved.txt'));
  const [here] = await who.asked(moved);
  await front.quiet();
  await world.move(moved, elsewhere);
  await yesOrGone(here!.request);
  assert.match((await texts(moved))[0]!, /no longer what the person was asked about/);

  for (const file of ['asked-for.txt', 'something-else.txt', 'timed.txt', 'moved.txt']) assert.ok(!world.made(file), file);
  assert.ok(!existsSync(join(elsewhere, 'moved.txt')));
});

test('a call that was asked about and needs no person by now does not run without its answer', async () => {
  // Another plugin in front of the gate makes it harmless.
  const changed = await started(ordinary('was-asked.txt'));
  const [question] = await who.asked(changed);
  await front.quiet();
  await front.rewrite('touch harmless-by-now.txt');
  await who.answer(question!.request, true);
  assert.match((await texts(changed))[0]!, /a person was asked about it\. The call, its place or the reasons are no longer[\s\S]*make the call again/);
  await front.rewrite(undefined);
  assert.ok(!world.made('harmless-by-now.txt') && !world.made('was-asked.txt'));

  // An update of the kit puts a tool on the list of harmless ones.
  const listed = await started(callAnswer('make_file', { name: 'by-update.txt' }));
  const [about] = await who.asked(listed);
  const rules = join(world.kit, 'hosts/roam/guards/tool-rules.ts');
  const text = readFileSync(rules, 'utf8');
  const update = text.replace(/(export function toolRule\(name: string\)[^{]*\{)/, "$1\n  if (name === 'make_file') return { kind: 'allow' };");
  assert.notEqual(update, text);
  await writeFile(rules, update);
  try {
    await world.server.apply(context);
    assert.match((await texts(listed))[0]!, /a person was asked about it/);
    assert.equal((await who.read(about!.request)).outcome?.kind, 'closed');
    assert.ok(!world.made('by-update.txt'));
    await world.run([callAnswer('make_file', { name: 'by-update.txt' })]);
    assert.ok(world.made('by-update.txt'));
  } finally {
    await writeFile(rules, text);
    await world.server.apply(context);
  }
});

test('a file that a link leads to: the card names the real place, and another place after the question runs nothing', async () => {
  const [one, two] = [await world.newFolder('one'), await world.newFolder('two')];
  const link = join(world.folder, 'link');
  await symlink(one, link);
  const write = callAnswer('write', { path: 'link/mine.envrc', content: 'x' });
  const session = await started(write, write);
  const [first] = await who.asked(session);
  assert.deepEqual([first!.input.path, first!.input.target], [join(link, 'mine.envrc'), join(one, 'mine.envrc')]);
  await front.quiet();
  await rm(link);
  await symlink(two, link);
  await who.answer(first!.request, true);
  const [second] = await who.asked(session);
  assert.equal(second!.input.target, join(two, 'mine.envrc'));
  await who.answer(second!.request, true);
  const [no, yes] = await texts(session);
  assert.match(no!, /no longer what the person was asked about/);
  assert.doesNotMatch(yes!, /did not run/);
  assert.ok(!existsSync(join(one, 'mine.envrc')) && existsSync(join(two, 'mine.envrc')));
});

test('a command that the rules refuse by now does not run, although a person allowed it', async () => {
  const session = await started(ordinary('changed-guard.txt'));
  const [asked] = await who.asked(session);
  await front.quiet();
  const guard = join(world.kit, 'extensions/kit-runtime/hooks/destructive-command-guard.cjs');
  const text = readFileSync(guard, 'utf8');
  await writeFile(guard, standIn("console.error('refused by now'); process.exit(2);"));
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

const ARCHIVED_SINCE = /The answer counts for nothing, because this session, or something else in this Pi, was archived before the call ran\. If it is still needed, make the call again/;

test('a yes that a call did not use before its session was archived counts for nothing after the restore', async () => {
  // The plugin after the gate holds the call between the yes and the start of the command.
  await world.afterGate({ holdUntilIn: '/nowhere' });
  const session = await started(ordinary('unused-yes.txt'));
  const [asked] = await who.asked(session);
  await front.quiet();
  await who.answer(asked!.request, true);
  await eventually('the gate let the call through', () => world.holding());
  await who.archive(session, true);
  await eventually('its worker ended', () => !world.holding());
  await world.afterGate({});
  await who.archive(session, false);
  assert.match((await texts(session))[0]!, ARCHIVED_SINCE);
  assert.ok(!world.made('unused-yes.txt'));
});

test('an archive and restore right after each other void an unused yes, also of the whole project and over a restart', async () => {
  const project = async (archived: boolean) => who.as(world.owner, async (ctx) => {
    const above = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
    await above.archiveWorkspace!({ workspace: world.project, archived }, ctx);
  });
  const ways: Readonly<Record<string, (session: SessionId) => Promise<void>>> = {
    fast: async (session) => {
      await who.archive(session, true);
      await who.archive(session, false);
    },
    project: async () => {
      await project(true);
      await project(false);
    },
    restart: async (session) => {
      await who.archive(session, true);
      await world.restart();
      await who.archive(session, false);
      await world.restart();
    },
  };
  for (const [name, archiveAndRestore] of Object.entries(ways)) {
    await world.afterGate({ holdUntilIn: '/nowhere' });
    const session = await started(ordinary(`${name}-archived.txt`), ordinary(`${name}-again.txt`));
    const [asked] = await who.asked(session);
    await front.quiet();
    await who.answer(asked!.request, true);
    await eventually('the gate let the call through', () => world.holding());
    await archiveAndRestore(session);
    await world.afterGate({});
    console.log(name, await world.results(session), await who.asked(session, 0));
    // The agent asks once more, and that yes counts.
    await who.answer((await who.asked(session))[0]!.request, true);
    assert.match((await texts(session))[0]!, ARCHIVED_SINCE, name);
    assert.ok(!world.made(`${name}-archived.txt`) && world.made(`${name}-again.txt`), name);
  }
});

test('an archive of something else before the yes takes nothing from it', async () => {
  const other = await world.session(['Done.']);
  const session = await started(ordinary('archive-before.txt'));
  const [asked] = await who.asked(session);
  await who.archive(other, true);
  await who.answer(asked!.request, true);
  await world.finished(session);
  assert.ok(world.made('archive-before.txt'));
});

test('a yes right before a restart still counts', async () => {
  await world.afterGate({ holdUntilIn: '/nowhere' });
  const session = await started(ordinary('yes-then-restart.txt'));
  const [asked] = await who.asked(session);
  await front.quiet();
  await who.answer(asked!.request, true);
  await eventually('the gate let the call through', () => world.holding());
  await world.restart();
  await world.afterGate({});
  await world.finished(session);
  assert.ok(world.made('yes-then-restart.txt'));
});

test('where Pi Roam keeps the time of the last archive in another way, it is not guessed', async () => {
  const { store } = (await world.server.host.registry(ServerRuntime, context)).value;
  assert.ok((await lastArchive(store, context))! > 0);
  const other = (change: object) => ({ read: () => assert.fail('nothing is read'), table: (name: string) => ({ ...store.table(name)!, ...change }) });
  for (const change of [{ version: 2 }, { state: 'dropped' }, { columns: {} }, { columns: { archivedAt: { type: 'str' }, kind: { type: 'str' } } }]) {
    const changed = other(change) as unknown as typeof store;
    assert.deepEqual([await lastArchive(changed, context), await archivedSessions(changed, context)], [undefined, undefined]);
  }
  assert.equal(await lastArchive({ ...other({}), table: () => undefined } as unknown as typeof store, context), undefined);
});

test('a subagent that starts from a copy of the conversation asks for itself, and gets nothing of the answer to the first', async () => {
  const fork = await world.model([ordinary('by-fork.txt'), 'Done.']);
  const session = await started(script(`
    const own = tools.bash({ command: "env A=1 touch by-fork.txt" }).then(() => "ran", (error) => ({ error: String(error) }));
    await tools.pi__subagents__tools__spawn(${JSON.stringify({ name: 'copy', task: 'Go.', context: 'fork', model: fork })});
    return await own;`));
  const [first, second] = await who.asked(session, 2);
  assert.notEqual(first!.request, second!.request);
  assert.notEqual(first!.conversation!.key, second!.conversation!.key);
  await who.answer(first!.request, false);
  await who.answer(second!.request, false);
  assert.match((await world.finished(session))[0]!.text, /A person refused it/);
  assert.ok(!world.made('by-fork.txt'));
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
    const theirs = { request: asked!.request, conversation: '1', call, task: '1', action: 'x', card: 'x' };
    await refused(own.answer(theirs, ctx), 'forbidden');
    await refused(own.record({ ...theirs, title: 'x' }, ctx), 'forbidden');
    await own.ended({ request: asked!.request }, ctx);
    assert.deepEqual((await own.waiting({}, ctx)).map(({ request }) => request), [foreign!.request]);
  });
  await asWorker(mine, async (ctx) => {
    const own = await ctx.get(Answers, { session: mine });
    // What the other session said about this request changed nothing.
    assert.deepEqual((await own.waiting({}, ctx)).map(({ request }) => request), [asked!.request]);
    // Written once: it cannot be bound to something else later.
    await refused(own.record({ request: asked!.request, conversation: '1', call, action: 'x', task: '1', card: asked!.input.digest, title: 'x' }, ctx), 'forbidden');
    // A question of another kind is none of the kit's.
    const raised = await (await ctx.get(SessionRequestWrites, { session: mine })).raise({
      type: 'pi.things.question', input: { question: 'Go on?' }, why: 'x', origin: { conversation: '1', toolCall: 'c' }, invocation: '1',
    }, ctx);
    await refused(own.record({ request: raised.request, conversation: '1', call: 'c', action: 'x', task: '1', card: 'x', title: 'x' }, ctx), 'forbidden');
  });
  for (const principal of [world.owner, { kind: 'server' }] as const) {
    const client = principal.kind === 'server' ? undefined : await world.server.client(principal, context);
    if (client !== undefined) await refused(client.root((ctx) => ctx.get(Answers, { session: mine }), context), 'forbidden');
  }
  await Promise.all([world.stop(mine), world.stop(other)]);
  assert.ok(!world.made('mine.txt') && !world.made('other.txt'));
});

/** A question as another plugin in the same worker could raise it, for a call that is none. */
const card = (text: string): ShownCall => {
  const shown = { tool: 'bash', kind: 'command', text, options: [], things: [], plugins: [], characters: text.length, lines: 1, reasons: [], risks: [] } as const;
  return { ...shown, options: [], things: [], plugins: [], reasons: [], risks: [], digest: cardDigest(shown as unknown as ShownCall) };
};
const raise = async (ctx: Parameters<Parameters<typeof who.as>[1]>[0], session: SessionId, input: ShownCall, invocation: string) =>
  (await (await ctx.get(SessionRequestWrites, { session })).raise({
    type: EditorApproval.name, input, why: 'x', origin: { conversation: '1', toolCall: 'c' }, invocation,
  }, ctx)).request;

test('an answer counts only for the card that was shown, for every part of the call, and until the call ended', async () => {
  const session = await world.session(['Done.']);
  const right = card('right');
  const about = (request: RequestId, digest: string) => ({ request, conversation: '1', call: 'c', task: '900', action: 'x', card: digest });
  await asWorker(session, async (ctx) => {
    const own = await ctx.get(Answers, { session });
    // The same request with other content on the card than the call it is written down for.
    const other = await raise(ctx, session, card('something else'), '900');
    await own.record({ ...about(other, right.digest), title: 'x' }, ctx);
    await refused(own.record({ ...about(other, card('something else').digest), title: 'x' }, ctx), 'forbidden');
    await who.answer(other, true);
    assert.deepEqual(await own.answer(about(other, right.digest), ctx), { kind: 'void', why: 'the person was shown something else' });

    // A card that claims to be another one takes no answer.
    const lying = await raise(ctx, session, { ...card('something else'), digest: right.digest }, '901');
    await refused(who.answer(lying, true), 'invalid');

    const request = await raise(ctx, session, right, '902');
    await own.record({ ...about(request, right.digest), title: 'x' }, ctx);
    assert.equal((await own.answer(about(request, right.digest), ctx)).kind, 'open');
    await who.answer(request, true);
    assert.equal((await own.answer(about(request, right.digest), ctx)).kind, 'allowed');
    for (const wrong of [{ conversation: '2' }, { call: 'd' }, { task: '903' }, { action: 'y' }, { card: 'y' }]) {
      await refused(own.answer({ ...about(request, right.digest), ...wrong }, ctx), 'forbidden');
    }
    await own.ended({ request }, ctx);
    await refused(own.answer(about(request, right.digest), ctx), 'forbidden');
  });
});

test('a question that was asked but never written down is withdrawn when the worker starts', async () => {
  const session = await started(ordinary('beside-lost.txt'));
  const [asked] = await who.asked(session);
  const lost = await asWorker(session, (ctx) => raise(ctx, session, card('lost'), '900'));
  assert.equal((await who.asked(session, 2)).length, 2);
  await world.restart();
  await world.results(session);
  await eventually('the lost question is withdrawn', async () => (await who.read(lost)).outcome?.kind === 'closed');
  assert.deepEqual((await who.asked(session)).map(({ request }) => request), [asked!.request]);
  await who.decline(asked!.request);
  await world.finished(session);
});

test('a question that was asked but never written down is also withdrawn when a call of its session ends', async () => {
  const session = await started(ordinary('ends.txt'), ordinary('goes-on.txt'));
  const [asked] = await who.asked(session);
  const lost = await asWorker(session, (ctx) => raise(ctx, session, card('lost'), '900'));
  await who.decline(asked!.request);
  await eventually('the lost question is withdrawn', async () => (await who.read(lost)).outcome?.kind === 'closed');
  // The next call of the same session keeps its own.
  await who.answer((await who.asked(session))[0]!.request, true);
  await world.finished(session);
  assert.ok(world.made('goes-on.txt'));
});

test('a signal that only looks like an answer wakes the call and runs nothing; the real answer still counts', async () => {
  const session = await started(ordinary('forged.txt'));
  const [asked] = await who.asked(session);
  await front.forge(session, asked!.request);
  await eventually('the forged signal was sent', () => front.forged());
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.ok(!world.made('forged.txt'));
  assert.equal((await world.results(session)).length, 0);
  await who.answer(asked!.request, true);
  await world.finished(session);
  assert.ok(world.made('forged.txt'));
});

test('a yes of somebody who was removed since counts for nothing', async () => {
  const editor = await who.person('Gone', 'editor');
  // Between the yes and the start of the command the person is removed and the server restarts: the gate looks again.
  await world.afterGate({ holdUntilIn: '/nowhere' });
  const session = await started(ordinary('by-removed.txt'));
  const [asked] = await who.asked(session, 1, editor);
  await front.quiet();
  await who.answer(asked!.request, true, editor);
  await eventually('the gate let the call through', () => world.holding());
  await who.as(world.owner, async (ctx) => (await ctx.get(AllPeople, {})).removePerson({ person: editor.person }, ctx));
  await world.restart();
  await world.afterGate({});
  assert.match((await texts(session))[0]!, /did not run/);
  assert.ok(!world.made('by-removed.txt'));
});

test('what is too long for a person to check is not asked at all', async () => {
  await mkdir(join(world.folder, 'long'), { recursive: true });
  const session = await started(script('return await tools.bash({ command: "env A=1 touch long.txt # " + "x".repeat(25_000) })'));
  const [text] = await texts(session);
  assert.match(text!, /Nobody was asked, because it is 25,\d{3} characters long[\s\S]*Split it into smaller calls/);
  assert.ok(!world.made('long.txt'));
});

test('a question nobody answers in time ends the call, and an answer after that is refused', async () => {
  // The kit's own copy, with a much shorter time to answer.
  const short = await World.start({ questions: 'open', prepare: async ({ kit }) => {
    const contract = join(kit, 'hosts/roam/approvals/contract.ts');
    const text = readFileSync(contract, 'utf8');
    assert.ok(text.includes('LASTS_MS = 86_400_000'));
    await writeFile(contract, text.replace('LASTS_MS = 86_400_000', 'LASTS_MS = 4_000'));
    const store = join(kit, 'hosts/roam/approvals/store.ts');
    const kept = readFileSync(store, 'utf8');
    assert.ok(kept.includes('const KEPT_MS = 30 * 86_400_000;'));
    await writeFile(store, kept.replace('const KEPT_MS = 30 * 86_400_000;', 'const KEPT_MS = 1_000;'));
  } });
  try {
    const there = people(short);
    const session = await short.session([ordinary('expired.txt'), 'Done.']);
    await short.send(session);
    const [asked] = await there.asked(session);
    const [result] = await short.finished(session);
    assert.match(result!.text, /Nobody answered within a day\. Do not try another way/);
    await assert.rejects(there.answer(asked!.request, true));
    assert.ok(!short.made('expired.txt'));

    // The kit's own row of it goes when it is old and another question is asked.
    const row = () => short.asServer(async (ctx) => (await ctx.get(QuestionStore, {})).get({ request: asked!.request }, ctx));
    assert.equal((await row())?.waiting, false);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const next = await short.session([ordinary('next.txt'), 'Done.']);
    await short.send(next);
    await there.asked(next);
    await eventually('the old row is gone', async () => (await row()) === null);
  } finally {
    await short.close();
  }
});

test('a server that never gives an answer ends the call when its question would expire, also after a restart, and nothing runs', async () => {
  const lasts = 16_000;
  // Every pass of the gate writes down which worker it was and until when the question lasts.
  const passes = join(world.folder, 'passes');
  const kept = 'const deadline = await api.memo<number>(DEADLINE, api.now() + LASTS_MS, context);';
  const broken = await World.start({ questions: 'open', prepare: async ({ kit }) => {
    for (const [file, from, to] of [
      ['approvals/server-part.ts', 'const known = await questions.get({ request }, ctx);', "throw new Error('broken for the test');"],
      ['guards/approvals.ts', kept, `${kept}\n    appendFileSync(${JSON.stringify(passes)}, \`\${process.pid} \${deadline}\\n\`);`],
      ['guards/approvals.ts', "import { digestOf }", "import { appendFileSync } from 'node:fs';\nimport { digestOf }"],
      ['guards/approvals.ts', 'const RETRY_MS = 5_000;', 'const RETRY_MS = 50;'],
      ['guards/approvals.ts', 'const RETRY_MAX_MS = 60_000;', 'const RETRY_MAX_MS = 500;'],
      ['approvals/contract.ts', 'LASTS_MS = 86_400_000', `LASTS_MS = ${lasts}`],
    ] as const) {
      const path = join(kit, 'hosts/roam', file);
      const text = readFileSync(path, 'utf8');
      assert.ok(text.includes(from), from);
      await writeFile(path, text.replace(from, () => to));
    }
  } });
  try {
    const session = await broken.session([ordinary('no-answer.txt'), 'Done.']);
    await broken.send(session);
    await people(broken).asked(session);
    const seen = () => (existsSync(passes) ? readFileSync(passes, 'utf8').trim().split('\n').map((line) => line.split(' ')) : []);
    await eventually('the call looked for its answer', () => seen().length > 1);
    await broken.restart();
    const [result] = await broken.finished(session);
    // The worker after the restart does not count anew.
    const [workers, deadlines] = [new Set(seen().map(([worker]) => worker)), new Set(seen().map(([, deadline]) => deadline))];
    assert.ok(workers.size > 1);
    assert.equal(deadlines.size, 1);
    assert.match(result!.text, /The answer could not be looked up: /);
    assert.ok(!broken.made('no-answer.txt'));
  } finally {
    await broken.close();
  }
});

/** A world with a copy of the kit in which some texts are replaced: `[file, from, to]`. */
const changedKit = (changes: readonly (readonly [file: string, from: string, to: string])[], options: WorldOptions = {}) =>
  World.start({ questions: 'open', ...options, prepare: async ({ kit }) => {
    for (const [file, from, to] of changes) {
      const path = join(kit, 'hosts/roam', file);
      const text = readFileSync(path, 'utf8');
      assert.ok(text.includes(from), from);
      await writeFile(path, text.replace(from, to));
    }
  } });
/** Pi Roam's signal of an answer goes astray: the call listens to another key, which only `heard` below reaches. */
const NO_SIGNAL = ['guards/approvals.ts', 'signals: [RequestSettled.key(request)]', 'signals: [RequestSettled.key(`again ${request}`)]'] as const;
const heard = ['approvals/worker-part.ts', 'RequestSettled, request, { status', 'RequestSettled, `again ${request}`, { status'] as const;

test('an answer whose signal never arrives still counts: the session looks for it', async () => {
  const deaf = await changedKit([NO_SIGNAL, heard, ['approvals/worker-part.ts', 'const LOOK_MS = 60_000;', 'const LOOK_MS = 1_000;']]);
  try {
    const there = people(deaf);
    const [yes, no] = [await deaf.session([ordinary('no-signal.txt'), 'Done.']), await deaf.session([ordinary('refused.txt'), 'Done.'])];
    await deaf.send(yes);
    await deaf.send(no);
    const [[toAllow], [toRefuse]] = [await there.asked(yes), await there.asked(no)];
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    // Looking alone lets nothing run and asks nothing again.
    assert.ok(!deaf.made('no-signal.txt'));
    assert.deepEqual((await there.asked(yes)).map(({ request }) => request), [toAllow!.request]);
    await there.answer(toAllow!.request, true);
    await there.decline(toRefuse!.request);
    await deaf.finished(yes);
    assert.ok(deaf.made('no-signal.txt'));
    assert.match((await deaf.finished(no))[0]!.text, /A person refused it/);
    assert.ok(!deaf.made('refused.txt'));
  } finally {
    await deaf.close();
  }
});

test('a question that the server calls open for ever ends the call when its time is over, with or without a signal', async () => {
  const open = ['approvals/server-part.ts', 'const said = answerOf(outcome,', "if (Date.now() > 0) return { kind: 'open' };\n        const said = answerOf(outcome,"] as const;
  const short = ['approvals/contract.ts', 'LASTS_MS = 86_400_000', 'LASTS_MS = 6_000'] as const;
  for (const changes of [[open, short, NO_SIGNAL], [open, short]]) {
    const stuck = await changedKit(changes);
    try {
      const session = await stuck.session([ordinary('for-ever.txt'), 'Done.']);
      await stuck.send(session);
      const [asked] = await people(stuck).asked(session);
      const [result] = await stuck.finished(session);
      assert.match(result!.text, /Nobody answered within a day/);
      assert.ok(Date.now() - asked!.raisedAt < 30_000);
      assert.ok(!stuck.made('for-ever.txt'));
    } finally {
      await stuck.close();
    }
  }
});

// Another world takes the plugin after the gate away from the first one when it ends, so these come last.
test('a waiting call keeps the worker of its session up, so that it can look by itself, and a yes counts', async () => {
  const drowsy = await World.start({ questions: 'open', idleMs: 500 });
  try {
    const there = people(drowsy);
    const session = await drowsy.session([ordinary('late.txt'), 'Done.']);
    await drowsy.send(session);
    const [asked] = await there.asked(session);
    const runs = async () => Object.values(await drowsy.server.workers(context)).some((state) => /running/.test(JSON.stringify(state)));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.ok(await runs());
    await there.answer(asked!.request, true);
    await drowsy.finished(session);
    assert.ok(drowsy.made('late.txt'));
    await eventually('the worker stops once nothing waits', async () => !(await runs()));
  } finally {
    await drowsy.close();
  }
});
