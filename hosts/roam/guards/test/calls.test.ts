// One call through the gate's own hook and wrapper, with stand-ins for Pi Roam around them: what happens when a part
// hangs, answers something unknown, changes what it was given or belongs to another machine, and what stays behind.
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT, type Context, type RequestId, withAbortSignal } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { createCodingTools, type ExecutionEnv, type Extension, NodeExecutionEnv, type TaskId, type ToolHookCall } from '@earendil-works/pi-roam/v1/worker';
import type { Approvals as AllApprovals, Decision, Question } from '../approvals.ts';
import { gateExtension, type GateOptions, type OpenCall } from '../gate.ts';
import { LIMITS, type StartProcess } from '../guard-process.ts';
import type { PluginList } from '../plugin-list.ts';
import { missingParts, PROBE, probeAnswer, type Registered } from '../self-check.ts';
import { ASKS, BROWSER_UPLOAD, FENCED_TOOLS, RUNS_AGAIN, WEB_SEARCH } from '../tool-rules.ts';
import { KIT, newFolder } from './world.ts';

let folder: string;
before(async () => {
  folder = await newFolder('calls');
});
after(() => rm(folder, { recursive: true, force: true }));

const HERE = 'this-machine';
/** Where the conversation of the calls works; `child` is one that a person placed on another machine. */
const PLACED: Readonly<Record<string, string>> = { conversation: HERE, child: 'other' };

/** `env` with some of it replaced. */
const withPart = (env: ExecutionEnv, parts: Readonly<Record<string, unknown>>) => new Proxy(env, {
  get: (target, key) => {
    if (typeof key === 'string' && Object.hasOwn(parts, key)) return parts[key];
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

type Approvals = AllApprovals['decide'];

/** What Pi Roam's server says of a Pi with nothing but its own plugins. */
const NO_PLUGINS: PluginList = { plugins: [], base: [], own: '/nowhere', since: 0, sources: [], roots: [], owed: [], asked: null };

/** A gate whose guards allow everything at once, with what the test changes. */
function gate(changes: Omit<Partial<GateOptions>, 'approvals'> & { readonly approvals?: Approvals; readonly covered?: AllApprovals['covered'] } = {}) {
  const calls = new Map<TaskId, OpenCall>();
  const env = new NodeExecutionEnv({ cwd: folder });
  const asked: Question[] = [];
  let started = 0;
  const allows: StartProcess = async () => {
    started++;
    return { write() {}, closeStdin() {}, close() {}, exited: Promise.resolve(0) };
  };
  const refuses: Approvals = async (question) => {
    asked.push(question);
    return { kind: 'block', reason: 'nobody is there' };
  };
  const { startProcess = allows, approvals = refuses, covered = async () => undefined, ...rest } = changes;
  const extension: Extension = gateExtension({
    name: 'test.gate',
    session: 'session',
    harness: () => ({
      location: async (conversation) => ({ machine: PLACED[JSON.stringify(conversation).includes('child') ? 'child' : 'conversation'], folder }) as unknown as Location,
      // As Pi Roam does: none for a machine these agents do not have, also when it is given by its name.
      env: async ({ machine }) => (machine === HERE ? env : machine === 'other' ? withPart(env, { id: 'pi-env:other' }) : undefined),
    }),
    startProcess: (...args) => startProcess(...args),
    own: { node: process.execPath, kit: KIT, version: '1.2.3', requires: ['pi.harness'] },
    piFolders: [],
    identify: async () => undefined,
    plugins: async () => NO_PLUGINS,
    serverStart: async () => 1,
    refusal: async () => undefined,
    approvals: { decide: approvals, covered, wasAsked: async () => false, unasked: async () => undefined, ended: async () => {} },
    checkQuestion: () => null,
    logEarlier: async () => {},
    calls,
    ...rest,
  });
  // The hook's and the tools' types ask for a whole Pi Roam; the gate uses only this much of them.
  const { beforeTool, afterTool } = extension.hooks![0]!.handlers as {
    beforeTool: (call: ToolHookCall, api: object, context: Context) => Promise<{ block?: string; sleep?: object; arguments?: object } | undefined>;
    afterTool: (call: ToolHookCall, result: object, api: object, context: Context) => Promise<{ diagnostics?: unknown[] } | undefined>;
  };
  let id = 0;
  /** What the calls remember while they wait, by call. */
  const memos = new Map<string, unknown>();
  const memo = async (key: string, candidate: unknown) => memos.get(key) ?? (memos.set(key, candidate), candidate);
  /** One call, up to its result; answers with what the hook said and what the tool ran with. */
  const run = async (tool: string, args: object, { context = BACKGROUND_CONTEXT, later = () => {}, parent, conversation = 'conversation', extensions = [extension], taskId = `task-${id++}`, runs }: {
    readonly context?: Context;
    /** What a later plugin's hook does with the call. */
    readonly later?: (call: ToolHookCall) => unknown;
    readonly parent?: string;
    readonly conversation?: string;
    /** What the calling agent has. */
    readonly extensions?: readonly Registered[];
    /** The call's own id: a call that wakes from its wait has the one it had. */
    readonly taskId?: string;
    /** What the tool does. */
    readonly runs?: (args: never, api: never, context: Context) => Promise<unknown>;
  } = {}) => {
    const call = { id: taskId, name: tool, arguments: args, ...(parent === undefined ? {} : { parent: { taskId: parent } }) } as unknown as ToolHookCall;
    const api = { taskId, conversationId: conversation, env, agent: async () => ({ extensions }), memo: (name: string, candidate: unknown) => memo(`${taskId} ${name}`, candidate) };
    let ran: unknown;
    let output: unknown;
    let error: Error | undefined;
    const answer = await beforeTool(call, api, context).catch((thrown: Error) => ({ block: `threw: ${thrown.message}` }));
    if (answer?.block === undefined && !(answer !== undefined && 'sleep' in answer)) {
      await later(call);
      const wrap = extension.wraps!.find((one) => one.kind === 'tool' && one.tool === tool);
      const real = { name: tool, execute: async (given: unknown, ...rest: readonly unknown[]) => { ran = given; return runs?.(given as never, rest[0] as never, rest[1] as Context) ?? { output: [] }; } };
      const wrapped = wrap === undefined ? real : (wrap.wrap(real as never) as unknown as typeof real);
      const given = (answer as { arguments?: object } | undefined)?.arguments ?? call.arguments;
      output = await (wrapped.execute as (...all: unknown[]) => Promise<unknown>)(given, api, context).catch((thrown: Error) => { error = thrown; });
    }
    const result = answer !== undefined && 'sleep' in answer ? undefined : await afterTool(call, { output: [] }, api, context);
    return { answer, ran, output, error: error?.message, result, taskId };
  };
  /** The tool's run alone, without the hook before it: after a crash, or after a wait in the tool (`wake`). */
  const again = async (tool: string, args: object, wake?: object) => {
    let ran: unknown;
    const real = { name: tool, execute: async (given: unknown) => { ran = given; return { output: [] }; } };
    const wrap = extension.wraps!.find((one) => one.kind === 'tool' && one.tool === tool)!;
    const { execute } = wrap.wrap(real as never) as unknown as { execute: (...all: unknown[]) => Promise<unknown> };
    const error = await execute(args, { taskId: 'again', conversationId: 'conversation', env, wake }, BACKGROUND_CONTEXT).then(() => undefined, ({ message }: Error) => message);
    return { ran, error };
  };
  return { run, again, calls, asked, extension, started: () => started, beforeTool, afterTool };
}

const stoppable = () => {
  const stop = new AbortController();
  return { stop: () => stop.abort(new Error('stopped')), context: withAbortSignal(stop.signal, BACKGROUND_CONTEXT) };
};

test('a checked call runs with what was checked, and one changed in place afterwards does not run', async () => {
  const { run } = gate();
  assert.deepEqual((await run('bash', { command: 'true', timeout: undefined })).ran, { command: 'true' });
  const changed = await run('bash', { command: 'true' }, { later: (call) => Object.assign(call.arguments, { command: 'touch x' }) });
  assert.equal(changed.ran, undefined);
  assert.match(changed.error!, /another plugin changed the call after it was checked/);
  const deep = await run('edit', { path: 'a', edits: [{ oldText: 'a', newText: 'b' }] }, {
    later: (call) => Object.assign((call.arguments as { edits: object[] }).edits[0]!, { newText: 'c' }),
  });
  assert.equal(deep.ran, undefined);
  assert.match(deep.error!, /another plugin changed the call/);
});

test('the approvals get the place and copies they cannot change', async () => {
  const seen: Question[] = [];
  const meddles: Approvals = async (question) => {
    seen.push(question);
    assert.throws(() => Object.assign(question.arguments, { command: 'touch x' }), TypeError);
    assert.throws(() => Object.assign(question.call.arguments as object, { command: 'touch x' }), TypeError);
    return { kind: 'run' };
  };
  const { run } = gate({ approvals: meddles });
  assert.deepEqual((await run('bash', { command: 'sleep 0 && : pi-roam' })).ran, { command: 'sleep 0 && : pi-roam' });
  assert.deepEqual((await run('some_tool', { a: 1 })).ran, { a: 1 });
  for (const { location } of seen) assert.deepEqual(location, { machine: HERE, folder });
  assert.equal(seen.length, 2);
});

test('only a whole decision the gate knows counts, and any other blocks', async () => {
  const signals = [{ signal: 'answer', key: 'a' }];
  for (const decision of [
    undefined, null, 'run', true, [], {}, { kind: 'later' }, { kind: 'allow' }, { kind: '' }, { kind: ['run'] },
    { kind: 'block' }, { kind: 'block', reason: '' }, { kind: 'block', reason: ' ' }, { kind: 'block', reason: 1 }, { kind: 'block', reason: null },
    ...[
      undefined, null, true, 1, 'soon', {}, [], { until: 'soon' }, { until: NaN }, { until: Infinity }, { until: -1 }, { until: null }, { signals: [] }, { signals: 'answer' },
      { signals: {} }, { signals: [null] }, { signals: [{}] }, { signals: [{ signal: 'answer' }] }, { signals: [...signals, { signal: '', key: 'a' }] }, { until: '1', signals }, { until: 1, signals: [1] },
    ].map((sleep) => ({ kind: 'sleep', sleep })),
  ]) {
    const { run, calls } = gate({ approvals: async () => decision as unknown as Decision });
    for (const [tool, args] of [['bash', { command: 'sleep 0 && : pi-roam' }], ['some_tool', {}]] as const) {
      const { answer, ran } = await run(tool, args);
      assert.match(answer?.block ?? '', /needs a person's approval because .* the answer was not understood/, JSON.stringify(decision));
      assert.equal(ran, undefined);
    }
    assert.equal(calls.size, 0);
  }
  for (const sleep of [{ until: 0 }, { signals }, { until: 5, signals }]) {
    const { answer } = await gate({ approvals: async () => ({ kind: 'sleep', sleep }) as unknown as Decision }).run('some_tool', {});
    assert.deepEqual(answer, { sleep });
  }
  assert.deepEqual((await gate({ approvals: async () => ({ kind: 'block', reason: 'no' }) }).run('some_tool', {})).answer, { block: 'no' });
});

test('an answer that fails, or that waits for the person in the hook itself, blocks soon', async () => {
  const limits = { ...LIMITS, answerMs: 100 };
  for (const [approvals, says] of [
    [() => new Promise<never>(() => {}), /looking up the answer took longer than 0\.1 seconds/],
    [() => { throw new Error('the store is broken'); }, /the store is broken/],
  ] as const) {
    const { run, calls } = gate({ approvals: approvals as Approvals, limits });
    for (const [tool, args] of [['bash', { command: 'sleep 0 && : pi-roam' }], ['some_tool', {}]] as const) {
      const begun = performance.now();
      const { answer, ran } = await run(tool, args);
      assert.ok(performance.now() - begun < 2_000);
      assert.match(answer!.block!, /did not run: it needs a person's approval because/);
      assert.match(answer!.block!, says);
      assert.equal(ran, undefined);
    }
    assert.equal(calls.size, 0);
  }
});

test('the last look before the run has a time limit, and a stop during it starts nothing', async () => {
  const never = () => new Promise<never>(() => {});
  let looks = 0;
  let onLastLook: () => unknown = never;
  const location = async () => {
    // The first look is the check's own.
    if (++looks % 2 === 0) await onLastLook();
    return { machine: HERE, folder } as unknown as Location;
  };
  const { run, calls } = gate({ harness: () => ({ location, env: async () => new NodeExecutionEnv({ cwd: folder }) }), limits: { ...LIMITS, runMs: 100 } });
  const begun = performance.now();
  const late = await run('bash', { command: 'true' });
  assert.ok(performance.now() - begun < 2_000);
  assert.match(late.error!, /bash did not run: the last look at its place took longer than 0\.1 seconds/);
  assert.equal(late.ran, undefined);
  const { stop, context } = stoppable();
  onLastLook = stop;
  const stopped = await run('bash', { command: 'true' }, { context });
  assert.match(stopped.error!, /stopped/);
  assert.equal(stopped.ran, undefined);
  assert.equal(calls.size, 0);
});

test('a link turned to another file between the check and the run is not followed', async () => {
  const work = join(folder, 'turning');
  await Promise.all(['one', 'two'].map((name) => mkdir(join(work, name), { recursive: true })));
  await Promise.all(['one/a.txt', 'two/a.txt'].map((name) => writeFile(join(work, name), name)));
  const turn = (link: string, to: string) => async () => {
    await symlink(to, `${link}.new`);
    await rename(`${link}.new`, link);
  };
  const { run } = gate();
  for (const [link, path] of [[join(work, 'folder'), join(work, 'folder/a.txt')], [join(work, 'file.txt'), join(work, 'file.txt')]] as const) {
    const [before, after] = link === path ? ['one/a.txt', 'two/a.txt'] : ['one', 'two'];
    for (const [tool, args] of Object.entries({ read: { path }, write: { path, content: '' }, edit: { path, edits: [] } })) {
      await turn(link, before)();
      assert.deepEqual((await run(tool, args)).ran, args);
      const { ran, error } = await run(tool, args, { later: turn(link, after) });
      assert.match(error!, /its path names another file than when it was checked/, tool);
      assert.equal(ran, undefined);
    }
  }
});

test('a link turned while the last answer of the server is on its way, or later, leads no file tool elsewhere', async () => {
  const work = join(folder, 'turning-late');
  const link = join(work, 'link');
  const path = 'turning-late/link/a.txt';
  const turn = async (to: string) => {
    await symlink(to, `${link}.new`);
    await rename(`${link}.new`, link);
  };
  const texts = () => Promise.all(['one', 'two'].map((name) => readFile(join(work, name, 'a.txt'), 'utf8')));
  await Promise.all(['one', 'two'].map((name) => mkdir(join(work, name), { recursive: true })));
  const tools = createCodingTools().tools!;
  const calls = { read: { path }, write: { path, content: 'new' }, edit: { path, edits: [{ oldText: 'old', newText: 'new' }] } };
  for (const [tool, args] of Object.entries(calls)) {
    const { execute } = tools.find(({ name }) => name === tool)!;
    const real = execute as unknown as (...all: unknown[]) => Promise<unknown>;
    const reset = async () => {
      await Promise.all(['one', 'two'].map((name) => writeFile(join(work, name, 'a.txt'), `old ${name}`)));
      await turn('one');
    };
    await reset();
    let late = false;
    const slow = gate({ refusal: async () => { if (late) await turn('two'); return undefined; } });
    const stopped = await slow.run(tool, args, { later: () => { late = true; }, runs: real });
    assert.match(stopped.error!, /its path names another file than when it was checked/, tool);
    assert.equal(stopped.ran, undefined);
    assert.deepEqual(await texts(), ['old one', 'old two'], tool);
    // Even in the instant before the tool opens it, and its answer still names the path of the call.
    await reset();
    const { output, error } = await gate().run(tool, args, { runs: async (...all) => { await turn('two'); return real(...all); } });
    assert.equal(error, undefined);
    assert.deepEqual(await texts(), [tool === 'read' ? 'old one' : tool === 'write' ? 'new' : 'new one', 'old two'], tool);
    assert.ok(JSON.stringify(output).includes(tool === 'read' ? 'old one' : path) && !JSON.stringify(output).includes(work), JSON.stringify(output));
  }
});

test('a pi.json that changes while the last answer of the server is on its way is not written', async () => {
  const pi = join(folder, 'late-pi');
  const path = join(pi, 'pi.json');
  await mkdir(pi, { recursive: true });
  await writeFile(path, '{ "port": 1 }');
  let late = false;
  const { run } = gate({
    piFolders: [pi], approvals: async () => ({ kind: 'run' }),
    refusal: async () => {
      if (late) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await writeFile(path, '{ "port": 2 }');
      }
      return undefined;
    },
  });
  const { ran, error } = await run('write', { path, content: '{ "port": 3 }' }, { later: () => { late = true; } });
  assert.match(error!, /pi\.json changed after the question/);
  assert.equal(ran, undefined);
});

test('nobody is asked about a write into the guards, however the command gets to their folder', async () => {
  // No command runs here: the tool behind the gate is a stand-in.
  const [above, name] = [dirname(KIT), basename(KIT)];
  const { run, asked } = gate({ approvals: async (question) => { asked.push(question); return { kind: 'run' }; } });
  for (const command of [`env -C ${above} touch ${name}/worker.ts`, `make -C ${above} ${name}/worker.ts`, `(cd ${above} && rm -rf ${name})`, `find ${KIT} -execdir touch x \\;`, `env -C ${KIT} touch x`]) {
    const { answer, ran } = await run('bash', { command });
    assert.match(answer!.block!, /Nobody can allow an agent to do that/, command);
    assert.equal(ran, undefined);
  }
  assert.equal(asked.length, 0);
});

test('on another machine nothing runs, not even a guard', async () => {
  const { run, started } = gate();
  for (const [tool, args] of Object.entries({ read: { path: 'a' }, write: { path: 'a', content: '' }, edit: { path: 'a', edits: [] }, bash: { command: 'true' } })) {
    const { answer, ran } = await run(tool, args, { conversation: 'child' });
    assert.match(answer!.block!, new RegExp(`${tool} did not run: agents work only on the machine Pi Roam runs on`));
    assert.equal(ran, undefined);
  }
  assert.equal(started(), 0);
});

test('the web search works for an agent on another machine too: nothing of it runs there', async () => {
  const { run, started } = gate();
  const { answer, ran } = await run(WEB_SEARCH, { question: 'q' }, { conversation: 'child' });
  assert.equal(answer, undefined);
  assert.ok(ran);
  assert.equal(started(), 0);
});

test('a web search runs once, with the question that was checked and nothing else', async () => {
  const seen: unknown[] = [];
  const { run, again, asked, calls } = gate({ checkQuestion: (question) => { seen.push(question); return question === 'bad' ? { message: 'No.' } : null; } });
  assert.deepEqual((await run(WEB_SEARCH, { question: 'q' })).ran, { question: 'q' });
  assert.deepEqual(await run(WEB_SEARCH, { question: 'bad' }).then(({ answer, ran }) => [answer, ran]), [{ block: `${WEB_SEARCH} did not run. No.` }, undefined]);
  const changed = await run(WEB_SEARCH, { question: 'q' }, { later: (call) => Object.assign(call.arguments, { question: 'bad' }) });
  assert.match(changed.error!, /another plugin changed the call after it was checked/);
  assert.equal(changed.ran, undefined);
  // After a crash, without the hook.
  assert.match((await again(WEB_SEARCH, { question: 'q' })).error!, /this call was not checked/);
  assert.deepEqual(seen, ['q', 'bad', 'q']);
  assert.deepEqual([asked.length, calls.size], [0, 0]);
});

test('a subagent goes to another machine for nobody, whatever names it, and one that is there already runs nothing', async () => {
  const { run, asked, started } = gate({ approvals: async () => ({ kind: 'run' }) });
  for (const tool of ['pi__subagents__tools__spawn', 'pi__subagents__tools__update']) {
    for (const conversation of ['conversation', 'child']) {
      const answerTo = async (location: unknown) => (await run(tool, { name: 'x', location }, { conversation })).answer;
      for (const location of [undefined, null, { folder: '/a' }, { folder: '/a', machine: HERE }]) assert.equal(await answerTo(location), undefined, JSON.stringify(location));
      // Also the machine the child works on itself, and this one by its name.
      for (const machine of ['other', 'This device', '', null, 1]) {
        assert.match((await answerTo({ folder: '/a', machine }))!.block!, /did not run: agents work only on the machine Pi Roam runs on/, String(machine));
      }
      for (const location of ['other', 1]) assert.ok((await answerTo(location))?.block);
    }
  }
  assert.equal(asked.length, 0);
  // A folder alone passes for the child too: what it would run there is refused.
  assert.match((await run('bash', { command: 'true' }, { conversation: 'child' })).answer!.block!, /agents work only on the machine Pi Roam runs on/);
  assert.equal(started(), 0);
});

test('what a person allowed runs once, with exactly those arguments, for every tool that asks', async () => {
  const seen: Question[] = [];
  const { run, again, calls, beforeTool, afterTool } = gate({ approvals: async (question) => { seen.push(question); return { kind: 'run' }; } });
  const args = { workspace: 'w', deep: { list: ['a'] } };
  for (const tool of Object.keys(ASKS)) {
    const allowed = await run(tool, args);
    assert.deepEqual(allowed.ran, args, tool);
    assert.equal(allowed.answer, undefined);
    assert.deepEqual(seen.at(-1)?.arguments, args);
    const changed = await run(tool, structuredClone(args), { later: (call) => Object.assign((call.arguments as typeof args).deep, { list: ['b'] }) });
    assert.match(changed.error!, /another plugin changed the call after it was checked/, tool);
    assert.equal(changed.ran, undefined);
    // After a crash Pi Roam runs a tool that may be repeated again, without the hook.
    if (tool !== RUNS_AGAIN) assert.match((await again(tool, args)).error!, /this call was not checked/, tool);
  }
  // One yes is one run, also when another plugin around the tool runs it twice.
  const call = { id: 'again', name: 'pi__control__plugins__apply', arguments: args } as unknown as ToolHookCall;
  const api = { taskId: 'again', conversationId: 'conversation', memo: async (_name: string, candidate: unknown) => candidate };
  await beforeTool(call, api, BACKGROUND_CONTEXT);
  assert.deepEqual((await again(call.name, args)).ran, args);
  assert.match((await again(call.name, args)).error!, /this call was not checked/);
  await afterTool(call, { output: [] }, api, BACKGROUND_CONTEXT);
  // A call that waited in its tool goes on.
  assert.deepEqual((await again('pi__subagents__tools__spawn', args, { kind: 'signal' })).ran, args);
  assert.ok((await again('bash', { command: 'true' }, { kind: 'signal' })).error);
  assert.equal(calls.size, 0);
  assert.ok(FENCED_TOOLS.length > 90);
});

test('every locked tool looks once more whether calls are switched off and where the session works, right before it runs', async () => {
  const run = async (tool: string, change: 'nothing' | 'refused' | 'unknown' | 'moved') => {
    let later = false;
    const env = new NodeExecutionEnv({ cwd: folder });
    const { run: once } = gate({
      approvals: async () => ({ kind: 'run' }),
      identify: async () => ({ id: 'x', kind: 'pi.canvas.board', name: 'Board' }),
      refusal: async () => {
        if (later && change === 'unknown') throw new Error('the server is gone');
        return later && change === 'refused' ? 'the owner said so' : undefined;
      },
      harness: () => ({ env: async () => env, location: async () => ({ machine: HERE, folder: later && change === 'moved' ? '/elsewhere' : folder }) as unknown as Location }),
    });
    const args = tool === WEB_SEARCH ? { question: 'q' } : tool === BROWSER_UPLOAD ? { selector: '#f', path: 'a' } : tool === 'bash' ? { command: 'true' } : ['read', 'write', 'edit'].includes(tool) ? { path: 'a', content: '', edits: [] } : { name: 'x', folder: join(folder, 'new') };
    return once(tool, args, { later: () => { later = true; } });
  };
  for (const tool of FENCED_TOOLS) {
    assert.notEqual((await run(tool, 'nothing')).ran, undefined, tool);
    for (const [change, says] of [['refused', /every call is refused at the moment, because the owner said so/], ['unknown', /the server is gone/], ['moved', /moved to another folder or machine/]] as const) {
      const { ran, error } = await run(tool, change);
      assert.equal(ran, undefined, `${tool} ${change}`);
      assert.match(error!, says, tool);
    }
  }
});

test('a tool that goes on after a wait of its own does not go on while calls are switched off', async () => {
  let why: string | undefined;
  const { again } = gate({ refusal: async () => why });
  assert.deepEqual(await again('pi__subagents__tools__spawn', { name: 'x' }, {}), { ran: { name: 'x' }, error: undefined });
  why = 'the owner said so';
  const { ran, error } = await again('pi__subagents__tools__spawn', { name: 'x' }, {});
  assert.equal(ran, undefined);
  assert.match(error!, /does not go on: every call is refused at the moment, because the owner said so/);
});

test('while calls are switched off nothing is checked and nobody is asked', async () => {
  const { run, asked, started } = gate({ refusal: async () => 'the owner said so' });
  for (const [tool, args] of [['bash', { command: 'git push' }], ['read', { path: 'a' }], ['codemode', {}], ['some_tool', {}], ['bash', { command: PROBE }]] as const) {
    assert.match((await run(tool, args)).answer!.block!, /every call is refused at the moment, because the owner said so/);
  }
  assert.deepEqual([asked.length, started()], [0, 0]);
});

test('a restart that Pi Roam repeats only says how it went, and never starts one', async () => {
  let start = 100;
  let restarts = 0;
  const memos = new Map<string, unknown>();
  const api = {
    taskId: 'restart', conversationId: 'conversation',
    memo: async (name: string, ...rest: unknown[]) => {
      if (rest.length > 1 && !memos.has(name)) memos.set(name, rest[0]);
      return memos.get(name);
    },
  };
  const { extension, beforeTool, calls } = gate({ approvals: async () => ({ kind: 'run' }), serverStart: async () => start });
  // Pi Roam's own tool, as far as it decides whether to restart.
  const real = {
    name: RUNS_AGAIN,
    execute: async (_args: object, { memo }: typeof api, context: Context) => {
      if ((await memo('the tool', start, context)) !== start) return 'restarted';
      restarts++;
      return 'asked';
    },
  };
  const wrap = extension.wraps!.find((one) => one.kind === 'tool' && one.tool === RUNS_AGAIN)!;
  const { execute } = wrap.wrap(real as never) as unknown as typeof real;
  const call = { id: 'restart', name: RUNS_AGAIN, arguments: {} } as unknown as ToolHookCall;
  // Never allowed.
  await assert.rejects(execute({}, api, BACKGROUND_CONTEXT), /cut off before the server restarted.*Make the call again/);
  assert.equal(await beforeTool(call, api, BACKGROUND_CONTEXT), undefined);
  // Cut off after the yes and before the tool kept anything.
  calls.clear();
  await assert.rejects(execute({}, api, BACKGROUND_CONTEXT), /cut off before the server restarted.*Make the call again/);
  assert.equal(memos.has('the tool'), false);
  start = 200;
  assert.equal(await execute({}, api, BACKGROUND_CONTEXT), 'restarted');
  assert.equal(restarts, 0);
  // The usual way: it restarts once, and answers after that.
  memos.clear();
  assert.equal(await beforeTool(call, api, BACKGROUND_CONTEXT), undefined);
  assert.equal(await execute({}, api, BACKGROUND_CONTEXT), 'asked');
  calls.clear();
  await assert.rejects(execute({}, api, BACKGROUND_CONTEXT), /cut off before the server restarted/);
  start = 300;
  assert.equal(await execute({}, api, BACKGROUND_CONTEXT), 'restarted');
  assert.equal(restarts, 1);
});

test('a change that Pi Roam left undone lets only an apply run, also when it turns up after the question', async () => {
  let owed: PluginList['owed'] = [{ name: 'acme.left', folder: null, on: true }];
  const { run, asked } = gate({ approvals: async (question) => { asked.push(question); return { kind: 'run' }; }, plugins: async () => ({ ...NO_PLUGINS, owed }) });
  const others = [['remove', { source: 'npm:@acme/a' }], ['switch', { plugins: ['acme.x'], on: false }], ['switch', { plugins: ['acme.x'], on: true }], ['restart', {}],
    ['install', { source: 'npm:@acme/b' }], ['new', { folder: '/nowhere/x', name: 'acme.x' }], ['update', {}], ['retry', { source: 'npm:@acme/a' }]] as const;
  for (const [verb, args] of others) assert.match((await run(`pi__control__plugins__${verb}`, args)).answer!.block!, /has not finished an earlier change of acme\.left.*Run apply first/, verb);
  assert.equal(asked.length, 0);
  assert.deepEqual((await run('pi__control__plugins__apply', {})).ran, {});
  assert.match(asked[0]!.reasons[0]!, /acme\.left \(.*left over from an earlier change/);
  for (const [verb, args] of others) {
    owed = [];
    const { ran, error } = await run(`pi__control__plugins__${verb}`, args, { later: () => { owed = [{ name: 'acme.left', folder: null, on: true }]; } });
    assert.equal(ran, undefined, verb);
    assert.match(error!, /did not run: .*Run apply first/, verb);
  }
});

test('a stop while the person\'s answer arrives starts nothing', async () => {
  const { stop, context } = stoppable();
  const { run } = gate({ approvals: async () => { stop(); return { kind: 'run' }; } });
  assert.equal((await run('pi__control__plugins__apply', {}, { context })).ran, undefined);
  const late = stoppable();
  const { error, ran } = await gate({ approvals: async () => ({ kind: 'run' }) }).run('pi__control__plugins__apply', {}, { context: late.context, later: late.stop });
  assert.match(error!, /stopped/);
  assert.equal(ran, undefined);
});

test('no answer of a person lets an agent switch off, remove or replace the guards', async () => {
  const { run, asked } = gate({ approvals: async (question) => { asked.push(question); return { kind: 'run' }; }, piFolders: ['/pi'] });
  for (const [tool, args] of [
    ['pi__control__plugins__switch', { plugins: ['locbt.kit'], on: false }], ['pi__control__plugins__remove', { source: `dir:${KIT}` }],
    ['pi__control__plugins__switch', { plugins: ['pi.harness'], on: false }],
    ['write', { path: join(KIT, 'worker.ts'), content: '' }], ['edit', { path: join(KIT, 'plugin.json'), edits: [] }], ['write', { path: '/etc/pi/pi.json', content: '{}' }],
    ['write', { path: '~/.pi/agent/pi-light-kit/.pikit.json', content: '{}' }], ['bash', { command: 'pi-roam plugin off locbt.kit' }], ['bash', { command: `true && touch ${KIT}/x` }],
  ] as const) {
    const { answer, ran } = await run(tool, args);
    assert.match(answer?.block ?? '', /Nobody can allow an agent to do that: a person does it\. Say what you would change and why/, JSON.stringify(args));
    assert.equal(ran, undefined);
  }
  assert.equal(asked.length, 0);
  for (const args of [{ plugins: ['pi.canvas'], on: false }, { plugins: ['acme.x'], on: true }]) assert.deepEqual((await run('pi__control__plugins__switch', args)).ran, args);
  assert.equal(asked.length, 2);
});

test('a yes that comes after a wait holds for the plugin code, or the pi.json, of the first question alone', async () => {
  const data = join(folder, 'waiting');
  const plugin = join(data, 'plugins/acme');
  const settings = join(data, 'pi.json');
  await mkdir(plugin, { recursive: true });
  await writeFile(settings, '{ "port": 1 }');
  let answer: Decision = { kind: 'sleep', sleep: { until: 1 } };
  const seen: Question[] = [];
  const { run, calls } = gate({ piFolders: [data], approvals: async (question) => { seen.push(question); return answer; } });
  for (const [tool, args, file] of [
    ['pi__control__plugins__apply', {}, join(plugin, 'server.ts')], ['pi__control__plugins__restart', {}, join(plugin, 'server.ts')],
    ['write', { path: settings, content: '{ "port": 2 }' }, settings], ['edit', { path: settings, edits: [{ oldText: '"port": 1', newText: '"port": 2' }] }, settings],
  ] as const) {
    for (const changes of [false, true]) {
      const taskId = `${tool} ${changes}`;
      answer = { kind: 'sleep', sleep: { until: 1 } };
      assert.deepEqual((await run(tool, args, { taskId })).answer, { sleep: { until: 1 } });
      if (changes) await writeFile(file, '{ "port": 1, "host": "127.0.0.1" }');
      answer = { kind: 'run' };
      const { answer: said, ran } = await run(tool, args, { taskId });
      if (changes) assert.match(said!.block!, /changed while the question waited\. Make the call again/, taskId);
      assert.deepEqual(ran, changes ? undefined : args, taskId);
      if (file === settings) await writeFile(settings, '{ "port": 1 }');
      else await rm(file, { force: true });
    }
    // The change comes after the yes.
    const late = await run(tool, args, { later: () => writeFile(file, '{ "port": 1, "host": "0.0.0.0" }') });
    assert.match(late.error!, /changed after the question\. Make the call again/, tool);
    assert.equal(late.ran, undefined);
    if (file === settings) await writeFile(settings, '{ "port": 1 }');
  }
  for (const { basis } of seen) assert.match(basis!, /^[\da-f]{64}$/);
  assert.equal(calls.size, 0);
});

test('of two allowed changes of the same pi.json at once, the second does not run on content its approval did not see', async () => {
  const data = join(folder, 'at-once');
  const settings = join(data, 'pi.json');
  await mkdir(data);
  await symlink(data, join(folder, 'at-once-link'));
  await writeFile(settings, '{ "port": 1 }');
  const { run } = gate({ piFolders: [data], approvals: async () => ({ kind: 'run' }) });
  const [entered, goOn, checked] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const first = run('edit', { path: settings, edits: [{ oldText: '"port": 1', newText: '"port": 2' }] }, { runs: async () => {
    entered.resolve();
    await goOn.promise;
    await writeFile(settings, '{ "port": 2 }');
    return { output: [] };
  } });
  await entered.promise;
  // By another name of the same file.
  const second = run('write', { path: join(folder, 'at-once-link/pi.json'), content: '{ "port": 3 }' }, { later: () => checked.resolve() });
  await checked.promise;
  // Time for a gate that does not wait to let it run; one that waits needs none.
  await new Promise((resolve) => setTimeout(resolve, 200));
  goOn.resolve();
  assert.equal((await first).error, undefined);
  const late = await second;
  assert.equal(late.ran, undefined);
  assert.match(late.error!, /changed after the question\. Make the call again/);
  // One that failed keeps nobody waiting.
  const fails = await run('write', { path: settings, content: '{ "port": 4 }' }, { runs: async () => { throw new Error('no space'); } });
  assert.match(fails.error!, /no space/);
  assert.equal((await run('write', { path: settings, content: '{ "port": 5 }' })).error, undefined);
});

test('calls that are switched off while the plugin code is looked at for the last time do not run', async () => {
  const data = join(folder, 'switched-off');
  await mkdir(join(data, 'plugins/acme'), { recursive: true });
  let last = false;
  let why: string | undefined;
  const { run } = gate({
    piFolders: [data], approvals: async () => ({ kind: 'run' }), refusal: async () => why,
    plugins: async () => { if (last) why = 'the owner switched every call off'; return NO_PLUGINS; },
  });
  const { ran, error } = await run('pi__control__plugins__apply', {}, { later: () => { last = true; } });
  assert.equal(ran, undefined);
  assert.match(error!, /every call is refused at the moment/);
});

test('a pi.json does not change once a source from it waits to be installed, also when that comes after the yes', async () => {
  const data = join(folder, 'sources-wait');
  const settings = join(data, 'pi.json');
  await mkdir(data, { recursive: true });
  await writeFile(settings, '{ "port": 1 }');
  let sources: PluginList['sources'] = [];
  const { run } = gate({ piFolders: [data], approvals: async () => ({ kind: 'run' }), plugins: async () => ({ ...NO_PLUGINS, sources }) });
  for (const [tool, args] of [['write', { path: settings, content: '{ "port": 2 }' }], ['edit', { path: settings, edits: [{ oldText: '"port": 1', newText: '"port": 2' }] }]] as const) {
    sources = [];
    assert.deepEqual((await run(tool, args)).ran, args);
    const late = await run(tool, args, { later: () => { sources = [{ source: 'npm:@acme/a', label: '@acme/a', folder: null, revision: null, waits: true, inFile: true }]; } });
    assert.equal(late.ran, undefined, tool);
    assert.match(late.error!, /Make the call again/);
    assert.match((await run(tool, args)).answer!.block!, /try again to install @acme\/a/);
  }
});

test('a yes for the session: right before the run its own request is asked for, after all other questions and before the folder', async () => {
  const [real, other, link] = [join(folder, 'real'), join(folder, 'other'), join(folder, 'linked')];
  await Promise.all([mkdir(real), mkdir(other)]);
  await symlink(real, link);
  const env = new NodeExecutionEnv({ cwd: link });
  const seen: string[] = [];
  const request = 'request-1' as RequestId;
  let still = true;
  let turns = false;
  const { run } = gate({
    harness: () => ({ location: async () => { seen.push('place'); return { machine: HERE, folder: link } as unknown as Location; }, env: async () => env }),
    refusal: async () => { seen.push('refusal'); return undefined; },
    plugins: async () => { seen.push('plugins'); return NO_PLUGINS; },
    approvals: async () => ({ kind: 'run', session: { given: 'now', request } }),
    covered: async (_call, asked) => {
      seen.push(`covered ${asked}`);
      if (turns) {
        await rm(link);
        await symlink(other, link);
      }
      return still ? { request, by: 'x', at: 1 } : undefined;
    },
  });
  const command = { command: 'env A=1 touch x' };
  const late = { later: () => { seen.length = 0; } };
  assert.deepEqual((await run('bash', command, late)).ran, command);
  assert.deepEqual(seen, ['plugins', 'refusal', 'covered request-1', 'place']);
  still = false;
  const ended = await run('bash', command, late);
  assert.equal(ended.ran, undefined);
  assert.match(ended.error!, /what a person allowed in this session has ended/);
  [still, turns] = [true, true];
  const turned = await run('bash', command, late);
  assert.equal(turned.ran, undefined);
  assert.match(turned.error!, /the folder it works in leads elsewhere/);
});

test('a yes for the session that names no request, or that the call could not get, runs nothing', async () => {
  const request = 'request-1' as RequestId;
  for (const [session, command] of [['now', 'env A=1 touch x'], [{ given: 'now' }, 'env A=1 touch x'], [{ given: 'once', request }, 'env A=1 touch x'], [{ given: 'now', request }, ': pi-roam']] as const) {
    const { answer, ran } = await gate({ approvals: async () => ({ kind: 'run', session }) as unknown as Decision }).run('bash', { command });
    assert.match(answer!.block!, /the answer was not understood/, JSON.stringify(session));
    assert.equal(ran, undefined);
  }
});

test('without the list of plugins no plugin code runs, and neither files nor commands that could change it', async () => {
  const { run, asked } = gate({ plugins: async () => { throw new Error('the server gave no list'); } });
  for (const [tool, args] of [['pi__control__plugins__apply', {}], ['pi__control__plugins__switch', { plugins: ['acme.x'], on: true }], ['write', { path: 'a', content: '' }], ['bash', { command: 'touch x' }]] as const) {
    const { answer, ran } = await run(tool, args);
    assert.match(answer!.block!, /the server gave no list/, tool);
    assert.equal(ran, undefined);
  }
  assert.equal(asked.length, 0);
  for (const [tool, args] of [['read', { path: 'a' }], ['pi__control__plugins__list', {}]] as const) assert.deepEqual((await run(tool, args)).ran, args);
});

test('the question names the things and places whose ids are in the arguments, and does without when that fails', async () => {
  const id = '01a2c246-c7c2-77fd-a350-53e7f1bfc6fd';
  const thing = { id, kind: 'pi.coding.project', name: 'Work' };
  const args = { workspace: id, of: { thing: id }, name: 'Work' };
  for (const [identify, things] of [
    [async (asked: unknown) => (asked === id ? thing : undefined), [thing]], [async () => undefined, []], [() => new Promise<never>(() => {}), []], [async () => { throw new Error('gone'); }, []],
  ] as const) {
    const { run, asked } = gate({ identify, limits: { ...LIMITS, answerMs: 50 } });
    assert.match((await run('pi__things__workspace__archive', args)).answer!.block!, /nobody is there/);
    assert.deepEqual(asked[0]!.things, things);
    assert.deepEqual(asked[0]!.arguments, args);
  }
});

test('a page opens by itself only for a kind of thing that was looked at', async () => {
  const kinds: Record<string, string | undefined> = { text: 'pi.markdown-documents.document', drawing: 'pi.canvas.board', page: 'pi.html-widgets.widget', other: 'some.new.kind' };
  const { run, asked } = gate({ identify: async (id) => (kinds[String(id)] === undefined ? undefined : { id: String(id), kind: kinds[String(id)]!, name: 'x' }) });
  for (const thing of ['text', 'drawing']) assert.equal((await run('pi__things__workspace__open', { thing })).answer, undefined, thing);
  for (const thing of ['page', 'other', 'unknown', undefined]) assert.ok((await run('pi__things__workspace__open', { thing })).answer?.block, thing);
  assert.equal(asked.length, 4);
});

test('one time limit holds for the whole check, whichever part hangs', async () => {
  const never = () => new Promise<never>(() => {});
  const env = new NodeExecutionEnv({ cwd: folder });
  const slowEnv = withPart(env, { exists: never });
  const location = async () => ({ machine: HERE, folder }) as unknown as Location;
  const limits = { ...LIMITS, callMs: 150 };
  for (const [part, changes, tool, args] of [
    ['the place', { harness: () => ({ location: never, env: async () => env }) }, 'bash', { command: 'true' }],
    ['the environment', { harness: () => ({ location, env: never }) }, 'bash', { command: 'true' }],
    ['a file', { harness: () => ({ location, env: async () => slowEnv }) }, 'read', { path: "it's" }],
    ['the start of a guard', { startProcess: never }, 'bash', { command: 'true' }],
    ['the kind of a thing', { identify: never }, 'pi__things__workspace__open', { thing: 'x' }],
    ['another machine', { harness: () => ({ location, env: never }) }, 'pi__subagents__tools__spawn', { location: { folder, machine: 'other' } }],
  ] as const) {
    const { run, calls } = gate({ ...changes, limits });
    const begun = performance.now();
    const { answer, ran } = await run(tool, args);
    assert.ok(performance.now() - begun < 2_000, part);
    assert.match(answer!.block!, /took longer than 0\.15 seconds|did not answer within/, part);
    assert.equal(ran, undefined);
    assert.equal(calls.size, 0, part);
  }
});

test('a stop ends the check at once and starts no process after it', async () => {
  const { stop, context } = stoppable();
  let started = 0;
  const { run, calls } = gate({
    startProcess: async () => {
      started++;
      stop();
      return { write() {}, closeStdin() {}, close() {}, exited: new Promise(() => {}) };
    },
  });
  const begun = performance.now();
  const { answer, ran } = await run('bash', { command: 'true' }, { context });
  assert.ok(performance.now() - begun < 2_000);
  assert.match(answer!.block!, /threw: stopped/);
  assert.equal(ran, undefined);
  // The same stopped run asks again.
  await run('bash', { command: 'true' }, { context });
  assert.equal(started, 1);
  assert.equal(calls.size, 0);
});

test('nothing stays behind after many calls, however they end', async () => {
  const remarks: StartProcess = async (_env, { onStdout }) => {
    onStdout(Buffer.from(JSON.stringify({ systemMessage: 'a remark' })));
    return { write() {}, closeStdin() {}, close() {}, exited: Promise.resolve(0) };
  };
  const { run, calls, beforeTool, afterTool } = gate({ startProcess: remarks });
  for (let round = 0; round < 100; round++) {
    const ran = await run('bash', { command: 'true' });
    assert.equal(ran.result?.diagnostics?.length, 1);
    await run('bash', { command: 'true' }, { later: (call) => Object.assign(call.arguments, { command: 'x' }) });
    await run('bash', { command: 'sleep 0 && : pi-roam' });
    await run('some_tool', {});
    await run('codemode', { code: '' });
    // From a script that has ended already.
    await run('bash', { command: 'true' }, { parent: 'gone' });
    const { stop, context } = stoppable();
    stop();
    await run('bash', { command: 'true' }, { context });
  }
  assert.equal(calls.size, 0);

  const asleep = gate({ approvals: async () => ({ kind: 'sleep', sleep: { until: 1 } }) as unknown as Decision });
  for (let round = 0; round < 100; round++) {
    const { answer } = await asleep.run('bash', { command: 'sleep 0 && : pi-roam' });
    assert.ok(answer !== undefined && 'sleep' in answer);
  }
  assert.equal(asleep.calls.size, 0);

  // A result that comes while the check of the stopped call still runs.
  const { stop, context } = stoppable();
  const call = { id: 'c', name: 'bash', arguments: { command: 'true' } } as unknown as ToolHookCall;
  const api = { taskId: 'late', conversationId: 'conversation' };
  const checking = beforeTool(call, api, context);
  stop();
  await afterTool(call, { output: [] }, api, context);
  await assert.rejects(checking, /stopped/);
  assert.equal(calls.size, 0);
});

test('a remark of a script\'s call reaches the script\'s own result', async () => {
  const remarks: StartProcess = async (_env, { onStdout }) => {
    onStdout(Buffer.from(JSON.stringify({ systemMessage: 'a remark' })));
    return { write() {}, closeStdin() {}, close() {}, exited: Promise.resolve(0) };
  };
  const { run, beforeTool, afterTool } = gate({ startProcess: remarks });
  const call = { id: 'script', name: 'codemode', arguments: {} } as unknown as ToolHookCall;
  const api = { taskId: 'script', conversationId: 'conversation' };
  await beforeTool(call, api, BACKGROUND_CONTEXT);
  assert.equal((await run('bash', { command: 'true' }, { parent: 'script' })).result, undefined);
  assert.equal((await afterTool(call, { output: [] }, api, BACKGROUND_CONTEXT))?.diagnostics?.length, 1);
});

test('the self-check names every part of the gate that is not there', () => {
  const { extension } = gate();
  assert.deepEqual(missingParts([extension], 'test.gate'), []);
  assert.deepEqual(missingParts([], 'test.gate'), ['the gate']);
  assert.deepEqual(missingParts([{ ...extension, hooks: [] }], 'test.gate'), ['the check before every call']);
  assert.deepEqual(missingParts([{ ...extension, wraps: extension.wraps!.slice(1) }], 'test.gate'), ['the lock on read']);
});

test('the gate answers the probe itself, with its version and what the agent has of it', async () => {
  const { run, extension, started, asked } = gate({ harness: () => undefined });
  const probe = async (extensions?: readonly Registered[]) => (await run('bash', { command: PROBE }, extensions === undefined ? {} : { extensions })).answer?.block;
  assert.equal(await probe(), 'pi-light-kit 1.2.3 checks every tool call of this agent. The self-check found every part of the gate.');
  assert.equal(await probe([{ ...extension, wraps: extension.wraps!.slice(2, -3) }]), probeAnswer('1.2.3', ['the lock on read', 'the lock on write', 'the lock on 3 other tools']));
  assert.match((await probe([]))!, /does NOT check every tool call of this agent\. The self-check misses: the gate\./);
  assert.equal(started() + asked.length, 0);
  const alone = gate({ plugins: async () => { throw new Error('no server part'); } });
  assert.equal((await alone.run('bash', { command: PROBE })).answer?.block, probeAnswer('1.2.3', ["the server's list of plugins"]));
  // Anything more than the probe is a command like any other.
  assert.doesNotMatch((await gate().run('bash', { command: `${PROBE}; true` })).answer?.block ?? '', /self-check/);
});
