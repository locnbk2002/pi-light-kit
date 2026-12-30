// The way to an update, a rollback or a removal of the kit: every call refused, every waiting one found and withdrawn,
// also in sleeping sessions, and only then the kit switched off. And what happens without it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { type JsonValue, type PiRoamPrincipal, RequestInbox, type SessionId, SessionRequestWrites } from '@earendil-works/pi-roam/v1';
import { ControlPlugins } from '@earendil-works/pi-roam/v1/control';
import { ServerCommands } from '@earendil-works/pi-roam/v1/server';
import { refused } from '@earendil-works/pi-roam/v1/testing';
import { callAnswer, context, eventually, KIT, newFolder, script, World, type WorldOptions } from '../../guards/test/world.ts';
import { Answers } from '../contract.ts';
import { beforeGate } from './before-gate.ts';
import { people } from './people.ts';

const folders: string[] = [];
after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

const ordinary = (file: string) => callAnswer('bash', { command: `env A=1 touch ${file}` });
const started = async (world: World, ...answers: readonly string[]): Promise<SessionId> => {
  const session = await world.session([...answers, 'Done.']);
  await world.send(session);
  return session;
};

async function inWorld(options: WorldOptions, run: (world: World) => Promise<void>): Promise<void> {
  const world = await World.start({ questions: 'open', ...options });
  try {
    await world.proveFolders();
    await run(world);
  } finally {
    await world.close();
  }
}

/** Sends the server a command as `waiting-calls.mjs` does, a page of `limit` questions at a time. */
const command = async (world: World, args: JsonValue, limit = 100): Promise<JsonValue> => {
  const commands = await world.server.host.registry(ServerCommands, context);
  const paged = (args as { readonly do?: unknown }).do === 'page' ? { ...(args as object), limit } : args;
  return commands.value.get('locbt-kit-waiting-calls')!.run(context, paged as JsonValue);
};

/**
 * The tool itself, as a person starts it. The test server has no `server.sock`, so one stands in for it and hands each
 * line to the real command of the real server.
 */
async function socketOf(answer: (request: JsonValue) => Promise<unknown>): Promise<{ readonly folder: string; readonly server: Server }> {
  const folder = await newFolder('socket');
  folders.push(folder);
  const server = createServer((socket) => {
    let text = '';
    socket.setEncoding('utf8').on('error', () => {}).on('data', async (part) => {
      text += part;
      if (!text.endsWith('\n')) return;
      socket.end(`${JSON.stringify(await answer(JSON.parse(text)))}\n`);
    });
  });
  await new Promise<void>((resolve) => void server.listen(join(folder, 'server.sock'), resolve));
  return { folder, server };
}
const tool = (what: string, folder: string) => new Promise<{ readonly code: number; readonly text: string }>((resolve) => {
  execFile(process.execPath, [join(KIT, 'hosts/roam/approvals/waiting-calls.mjs'), what, folder], (error, out, err) =>
    resolve({ code: error === null ? 0 : Number(error.code), text: out + err }));
});
/** Runs the tool against `world`, with pages of `limit` questions. */
async function toolOf(world: World, limit = 2) {
  const seen: JsonValue[] = [];
  const { folder, server } = await socketOf(async (request) => {
    const { name, args } = request as { name: string; args: JsonValue };
    assert.equal(name, 'locbt-kit-waiting-calls');
    seen.push(args);
    return { kind: 'answer', value: await command(world, args, limit) };
  });
  return { run: (what: string) => tool(what, folder), seen, close: () => server.close() };
}

const switchKit = (world: World, on: boolean) =>
  world.asOwner(async (ctx) => (await ctx.get(ControlPlugins, {})).switch!({ plugins: ['locbt.kit'], on }, ctx));
/** Whether no session has a running worker. */
const allAsleep = async (world: World) =>
  Object.values(await world.server.workers(context)).every((state) => !/running|starting/.test(JSON.stringify(state)));

test('switching the kit off while a call waits would run it: the hazard the steps are for', async () => {
  await inWorld({ kitFrom: 'plugin folder' }, async (world) => {
    const session = await started(world, ordinary('hazard.txt'));
    await people(world).asked(session);
    assert.equal((await switchKit(world, false)).kind, 'delivered');
    await eventually('the unanswered call ran', () => world.made('hazard.txt'));
  });
});

test('after refusing and withdrawing, nothing waits in any session, and switching the kit off runs nothing', async () => {
  await inWorld({ kitFrom: 'plugin folder', idleMs: 500 }, async (world) => {
    const who = people(world);
    const helper = await world.model([ordinary('by-helper.txt'), 'Done.']);
    const several = await started(world, script(`await Promise.allSettled(["a", "b", "c", "d"].map((name) => tools.bash({ command: "env A=1 touch several-" + name + ".txt" })))`));
    const single = await started(world, ordinary('single.txt'));
    const spawning = await started(world, script(`await tools.pi__subagents__tools__spawn(${JSON.stringify({ name: 'helper', task: 'Go.', model: helper })})`));
    await who.asked(several, 4);
    await Promise.all([who.asked(single), who.asked(spawning)]);
    await eventually('every session sleeps', () => allAsleep(world));
    // One that never ran has told nothing about itself yet.
    await world.session(['Done.']);

    const waiting = await toolOf(world);
    const listed = await waiting.run('list');
    assert.equal(listed.code, 1, listed.text);
    for (const expected of ['NOT refused', '1 session has never said', '6 waiting calls (', 'single.txt', 'by-helper.txt', 'NOT DONE']) assert.ok(listed.text.includes(expected), listed.text);
    assert.ok(waiting.seen.filter((args) => (args as { do: string }).do === 'page').length > 1);
    // Without the switch new questions would follow, so nothing is withdrawn.
    assert.equal((await waiting.run('withdraw')).code, 1);
    assert.equal((await who.asked(several, 4)).length, 4);

    assert.equal((await waiting.run('refuse')).code, 0);
    // A yes that comes now, and a new call that needs none, run nothing either.
    await who.answer((await who.asked(single))[0]!.request, true);
    assert.match((await world.finished(single))[0]!.text, /every call is refused at the moment/);
    assert.match((await world.run([callAnswer('bash', { command: 'touch harmless.txt' })]))[0]!.text, /every call is refused at the moment/);

    const withdrawn = await waiting.run('withdraw');
    assert.equal(withdrawn.code, 0, withdrawn.text);
    for (const expected of ['0 waiting calls', 'CHECKED: every call is refused', 'NOT CHECKED, because', 'restart Pi Roam and run `list` again']) assert.ok(withdrawn.text.includes(expected), withdrawn.text);
    waiting.close();

    assert.equal((await switchKit(world, false)).kind, 'delivered');
    // Every session wakes without the gate; the calls ended before.
    for (const session of [several, single, spawning]) await world.results(session);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    for (const file of ['several-a.txt', 'several-b.txt', 'several-c.txt', 'several-d.txt', 'single.txt', 'by-helper.txt', 'harmless.txt']) {
      assert.ok(!world.made(file), file);
    }

    // Back again, the switch is still set until somebody lifts it.
    assert.equal((await switchKit(world, true)).kind, 'delivered');
    assert.match((await world.run([callAnswer('bash', { command: 'touch back.txt' })]))[0]!.text, /every call is refused at the moment/);
    assert.deepEqual(await command(world, { do: 'refuse', on: false }), { refusing: null });
    await world.run([callAnswer('bash', { command: 'touch back.txt' })]);
    assert.ok(world.made('back.txt'));
  });
});

test('a call that was let through before the switch does not start after it, and no question can follow', async () => {
  await inWorld({}, async (world) => {
    const who = people(world);
    // The plugin after the gate holds each call between the check and the start of the command.
    await world.afterGate({ holdUntilIn: '/nowhere' });
    const session = await started(world, ordinary('allowed-before.txt'));
    const [asked] = await who.asked(session);
    await who.answer(asked!.request, true);
    await eventually('the gate let the call through', () => world.holding());
    await command(world, { do: 'refuse', on: true });
    await world.afterGate({});
    assert.match((await world.finished(session))[0]!.text, /every call is refused at the moment/);
    assert.ok(!world.made('allowed-before.txt'));

    // What a call that passed the switch in the last moment would do next: write its question down, or ask for the answer.
    const waiting = await world.session(['Done.']);
    const principal: PiRoamPrincipal = { kind: 'worker', session: waiting };
    await (await world.server.client(principal, context)).root(async (ctx) => {
      const own = await ctx.get(Answers, { session: waiting });
      const request = (await (await ctx.get(SessionRequestWrites, { session: waiting })).raise({
        type: 'locbt.kit.approval', why: 'x', origin: { conversation: '1', toolCall: 'c' }, invocation: '1',
        input: { tool: 'bash', kind: 'command', options: [], things: [], plugins: [], text: 'x', characters: 1, lines: 1, reasons: [], risks: [], digest: 'x' },
      }, ctx)).request;
      const about = { request, conversation: '1', call: 'c', task: '1', action: 'x', card: 'x' };
      await refused(own.record({ ...about, title: 'x' }, ctx), 'forbidden');
      await command(world, { do: 'refuse', on: false });
      await own.record({ ...about, title: 'x' }, ctx);
      assert.equal((await own.answer(about, ctx)).kind, 'open');
      await command(world, { do: 'refuse', on: true });
      await refused(own.answer(about, ctx), 'forbidden');
      await own.ended({ request }, ctx);
    }, context);
    // `withdraw` finds the session that never ran and the question of no call in it.
    const calls = await toolOf(world);
    const withdrawn = await calls.run('withdraw');
    calls.close();
    assert.equal(withdrawn.code, 0, withdrawn.text);
    assert.equal(await who.as(world.owner, async (ctx) => (await ctx.get(RequestInbox, {})).count({}, ctx)), 0);
  });
});

test('a session that appears while everything is withdrawn runs nothing and leaves nothing waiting', async () => {
  const front = await beforeGate();
  folders.push(dirname(front.plugin));
  await inWorld({ plugins: [front.plugin] }, async (world) => {
    const session = await started(world, ordinary('first.txt'));
    await people(world).asked(session);
    // Another pass of the gate would end the call as soon as calls are refused, and leave nothing to withdraw.
    await front.quiet();
    await command(world, { do: 'refuse', on: true });
    let late: Promise<readonly { readonly text: string }[]> | undefined;
    const { folder, server } = await socketOf(async (request) => {
      const { args } = request as { args: JsonValue };
      // Between the first look and the withdrawal.
      if ((args as { do: string }).do === 'withdraw') late ??= world.run([ordinary('late.txt')]);
      return { kind: 'answer', value: await command(world, args) };
    });
    const withdrawn = await tool('withdraw', folder);
    server.close();
    assert.equal(withdrawn.code, 0, withdrawn.text);
    assert.match((await late!)[0]!.text, /every call is refused at the moment/);
    assert.ok(!world.made('first.txt') && !world.made('late.txt'));
  });
});

test('a result counts for nothing when calls were allowed in between, also when they are refused again', async () => {
  // The switch as each `state` finds it, one after the other.
  for (const states of [[1, null], [1, 1, null], [1, 1, 2, 2], [1, 1, 1, 2]] as const) {
    let asked = 0;
    const { folder, server } = await socketOf(async (request) => {
      const { args } = request as { args: { do: string } };
      const number = states[Math.min(asked, states.length - 1)] ?? null;
      if (args.do === 'state') asked++;
      // Always the same time: only the number tells.
      const value = args.do === 'state' ? { refusing: number === null ? null : { since: 1, number } } : args.do === 'archived' ? { sessions: 0 }
        : args.do === 'page' ? { rows: [], next: null } : { sessions: [], unknown: [] };
      return { kind: 'answer', value };
    });
    const { code, text } = await tool('withdraw', folder);
    server.close();
    assert.equal(code, 1, `${JSON.stringify(states)}: ${text}`);
    assert.match(text, /refused only a part of the time/);
    assert.match(text, /NOT DONE/);
    assert.doesNotMatch(text, /^CHECKED/m);
  }
});

test('a drain stops at the first question after somebody allowed calls again, also when they are refused anew', async () => {
  await inWorld({}, async (world) => {
    const who = people(world);
    const refuse = async (on: boolean) => ((await command(world, { do: 'refuse', on })) as { refusing: { number: number } | null }).refusing?.number;
    const first = (await refuse(true))!;
    assert.equal(await refuse(true), first);
    assert.equal(await refuse(false), undefined);
    const session = await started(world, ordinary('for-people.txt'));
    const [asked] = await who.asked(session);
    assert.deepEqual(await command(world, { do: 'withdraw', session, refusal: first }), { waiting: 1, stopped: true });
    assert.ok(!(await who.read(asked!.request)).outcome);
    assert.equal(await refuse(true), first + 1);
    assert.equal(((await command(world, { do: 'withdraw', session, refusal: first })) as { stopped: boolean }).stopped, true);
    assert.deepEqual(await command(world, { do: 'withdraw', session, refusal: first + 1 }), { waiting: 0, stopped: false });
    await world.restart();
    assert.equal(await refuse(false), undefined);
    assert.equal(await refuse(true), first + 2);
  });
});

test('archived sessions are counted, and the tool says that it looked into none', async () => {
  await inWorld({}, async (world) => {
    const who = people(world);
    const sessions = [await world.session(['Done.']), await world.session(['Done.'])];
    await command(world, { do: 'refuse', on: true });
    const calls = await toolOf(world);
    await calls.run('withdraw');
    assert.doesNotMatch((await calls.run('list')).text, /archived session/);
    await who.archive(sessions[0]!, true);
    const one = await calls.run('list');
    assert.equal(one.code, 0, one.text);
    assert.match(one.text, /1 archived session was NOT LOOKED INTO[\s\S]*An update of the kit is safe[\s\S]*Before you remove the kit[\s\S]*restore, stop and empty/);
    await who.archive(sessions[1]!, true);
    assert.match((await calls.run('list')).text, /2 archived sessions were NOT LOOKED INTO/);
    await who.archive(sessions[1]!, false);
    assert.match((await calls.run('list')).text, /1 archived session was/);
    calls.close();
  });
  const { folder, server } = await socketOf(async (request) => {
    const { do: what } = (request as { args: { do: string } }).args;
    return { kind: 'answer', value: { state: { refusing: { since: 1, number: 1 } }, page: { rows: [], next: null }, working: { sessions: [], unknown: [] }, archived: { sessions: null } }[what] };
  });
  assert.match((await tool('list', folder)).text, /ARCHIVED SESSIONS WERE NOT LOOKED INTO, and how many there are cannot be told/);
  server.close();
});

test('a call in an archived session cannot be ended: the tool names it and fails, until the session is restored', async () => {
  await inWorld({ idleMs: 500 }, async (world) => {
    const who = people(world);
    const session = await started(world, ordinary('archived.txt'));
    await who.asked(session);
    await who.archive(session, true);
    const waiting = await toolOf(world);
    await waiting.run('refuse');
    const first = await waiting.run('withdraw');
    assert.equal(first.code, 2, first.text);
    for (const expected of ['CANNOT BE CHECKED, because the session is archived', 'ARCHIVED session', 'NOT DONE']) assert.ok(first.text.includes(expected), first.text);
    await who.archive(session, false);
    const second = await waiting.run('withdraw');
    assert.equal(second.code, 0, second.text);
    waiting.close();
    assert.ok(!world.made('archived.txt'));
  });
});

test('a call that waits behind a hundred settled ones is found, and those cost nothing', async () => {
  await inWorld({}, async (world) => {
    const who = people(world);
    // Asks without running a guard first, so a hundred of them take little time.
    const session = await started(world, script(`for (let index = 0; index < 101; index++) await tools.pi__control__plugins__check_updates({}).catch(() => {});`));
    for (let answered = 0; answered < 100; answered++) await who.decline((await who.asked(session))[0]!.request);
    await who.asked(session);
    const waiting = await toolOf(world, 100);
    const listed = await waiting.run('list');
    assert.equal(listed.code, 1);
    assert.ok(listed.text.includes('1 waiting call (1 page read)') && listed.text.includes('check_updates'), listed.text);
    await waiting.run('refuse');
    const withdrawn = await waiting.run('withdraw');
    assert.equal(withdrawn.code, 0, withdrawn.text);
    waiting.close();
  });
});

test('whatever the tool cannot find out makes it fail', async () => {
  const empty = await newFolder('no-server');
  folders.push(empty);
  const nobody = await tool('list', empty);
  assert.equal(nobody.code, 2);
  assert.match(nobody.text, /CANNOT BE CHECKED: Pi Roam in \S+ cannot be reached/);
  assert.equal((await tool('everything', empty)).code, 2);
  const page = { rows: [], next: null };
  const answers: readonly (readonly [string, (args: { do: string }) => unknown, RegExp])[] = [
    ['no kit', () => ({ kind: 'unknown', name: 'x' }), /does not have this kit, or it is switched off/],
    ['an error', () => ({ kind: 'failed', error: 'broken' }), /did not run the command: broken/],
    ['another protocol', () => ({ hello: 1 }), /did not run the command/],
    ['no state', () => ({ kind: 'answer', value: {} }), /did not say whether calls are refused/],
    ['a strange page', (args) => ({ kind: 'answer', value: args.do === 'state' ? { refusing: { since: 1, number: 1 } } : {} }), /page of the waiting calls was not understood/],
    ['endless pages', (args) => ({ kind: 'answer', value: args.do === 'state' ? { refusing: { since: 1, number: 1 } } : { rows: [], next: 'same' } }), /has no end/],
    ['no sessions', (args) => ({ kind: 'answer', value: args.do === 'state' ? { refusing: { since: 1, number: 1 } } : args.do === 'page' ? page : {} }), /sessions at work was not understood/],
    ['no archived sessions', (args) => ({ kind: 'answer', value: args.do === 'state' ? { refusing: { since: 1, number: 1 } } : args.do === 'page' ? page : args.do === 'working' ? { sessions: [], unknown: [] } : {} }), /number of archived sessions was not understood/],
  ];
  for (const [name, answer, expected] of answers) {
    const { folder, server } = await socketOf(async (request) => answer((request as { args: { do: string } }).args));
    for (const what of ['list', 'withdraw']) {
      const { code, text } = await tool(what, folder);
      assert.equal(code, 2, `${name}: ${text}`);
      assert.match(text, expected, name);
    }
    server.close();
  }
});
