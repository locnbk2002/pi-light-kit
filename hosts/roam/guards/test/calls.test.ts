// One call through the gate's own hook and wrapper, with stand-ins for Pi Roam around them: what happens when a part
// hangs, answers something unknown, changes what it was given or belongs to another machine, and what stays behind.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { type ExecutionEnv, NodeExecutionEnv, type TaskId, type ToolHookCall } from '@earendil-works/pi-roam/v1/worker';
import type { Approvals, Decision, Question } from '../approvals.ts';
import { gateExtension, type GateOptions, type OpenCall } from '../gate.ts';
import type { StartProcess } from '../guard-process.ts';
import { missingParts } from '../self-check.ts';
import { KIT, newFolder } from './world.ts';

let folder: string;
before(async () => {
  folder = await newFolder('calls');
});
after(() => rm(folder, { recursive: true, force: true }));

const HERE = 'this-machine';

/** A gate whose guards allow everything at once, with what the test changes. */
function gate(changes: Partial<GateOptions> = {}) {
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
  const location = { machine: HERE, folder } as unknown as Location;
  const { startProcess = allows, approvals = refuses, ...rest } = changes;
  const extension = gateExtension({
    name: 'test.gate',
    session: 'session',
    harness: () => ({ location: async () => location, env: async () => env }),
    startProcess: (...args) => startProcess(...args),
    own: { node: process.execPath, kit: KIT },
    piFolders: [],
    thingKind: async () => undefined,
    approvals,
    calls,
    ...rest,
  });
  // The hook's and the tools' types ask for a whole Pi Roam; the gate uses only this much of them.
  const { beforeTool, afterTool } = extension.hooks![0]!.handlers as {
    beforeTool: (call: ToolHookCall, api: object, context: Context) => Promise<{ block?: string; sleep?: object; arguments?: object } | undefined>;
    afterTool: (call: ToolHookCall, result: object, api: object, context: Context) => { diagnostics?: unknown[] } | undefined;
  };
  let id = 0;
  /** One call, up to its result; answers with what the hook said and what the tool ran with. */
  const run = async (tool: string, args: object, { context = BACKGROUND_CONTEXT, later = () => {}, parent }: {
    readonly context?: Context;
    /** What a later plugin's hook does with the call. */
    readonly later?: (call: ToolHookCall) => void;
    readonly parent?: string;
  } = {}) => {
    const taskId = `task-${id++}`;
    const call = { id: taskId, name: tool, arguments: args, ...(parent === undefined ? {} : { parent: { taskId: parent } }) } as unknown as ToolHookCall;
    const api = { taskId, conversationId: 'conversation', env };
    let ran: unknown;
    let error: Error | undefined;
    const answer = await beforeTool(call, api, context).catch((thrown: Error) => ({ block: `threw: ${thrown.message}` }));
    if (answer?.block === undefined && !(answer !== undefined && 'sleep' in answer)) {
      later(call);
      const wrap = extension.wraps!.find((one) => one.kind === 'tool' && one.tool === tool);
      const real = { name: tool, execute: async (given: unknown) => { ran = given; return { output: [] }; } };
      const wrapped = wrap === undefined ? real : (wrap.wrap(real as never) as unknown as typeof real);
      const given = (answer as { arguments?: object } | undefined)?.arguments ?? call.arguments;
      await (wrapped.execute as (...all: unknown[]) => Promise<unknown>)(given, api, context).catch((thrown: Error) => { error = thrown; });
    }
    const result = answer !== undefined && 'sleep' in answer ? undefined : afterTool(call, { output: [] }, api, context);
    return { answer, ran, error: error?.message, result, taskId };
  };
  return { run, calls, asked, extension, started: () => started, beforeTool, afterTool };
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
  assert.deepEqual((await run('bash', { command: 'sleep 0 # pi-roam' })).ran, { command: 'sleep 0 # pi-roam' });
  assert.deepEqual((await run('some_tool', { a: 1 })).ran, { a: 1 });
  for (const { location } of seen) assert.deepEqual(location, { machine: HERE, folder });
  assert.equal(seen.length, 2);
});

test('only a decision the gate knows lets a call run', async () => {
  for (const decision of [{ kind: 'later' }, { kind: 'allow' }, { kind: '' }, {}]) {
    const { run, calls } = gate({ approvals: async () => decision as unknown as Decision });
    for (const [tool, args] of [['bash', { command: 'sleep 0 # pi-roam' }], ['some_tool', {}]] as const) {
      const { answer, ran } = await run(tool, args);
      assert.match(answer!.block!, /needs a person's approval because .* the answer was not understood/);
      assert.equal(ran, undefined);
    }
    assert.equal(calls.size, 0);
  }
});

test('on another machine nothing runs, not even a guard', async () => {
  const other = new Proxy(new NodeExecutionEnv({ cwd: folder }), {
    get: (target, key) => {
      if (key === 'id') return 'pi-env:other';
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ExecutionEnv;
  const { run, started } = gate({ harness: () => ({ location: async () => ({ machine: 'other', folder }) as unknown as Location, env: async () => other }) });
  for (const [tool, args] of Object.entries({ read: { path: 'a' }, write: { path: 'a', content: '' }, edit: { path: 'a', edits: [] }, bash: { command: 'true' } })) {
    const { answer, ran } = await run(tool, args);
    assert.match(answer!.block!, new RegExp(`${tool} did not run: agents work only on the machine Pi Roam runs on`));
    assert.equal(ran, undefined);
  }
  assert.equal(started(), 0);
});

test('a subagent may start on this machine, and only a person sends one to another', async () => {
  const { run, asked } = gate();
  for (const tool of ['pi__subagents__tools__spawn', 'pi__subagents__tools__update']) {
    for (const location of [undefined, null, { folder: '/a' }, { folder: '/a', machine: HERE }]) {
      assert.equal((await run(tool, { name: 'x', location })).answer, undefined, JSON.stringify(location));
    }
    assert.equal(asked.length, 0);
    assert.match((await run(tool, { name: 'x', location: { folder: '/a', machine: 'other' } })).answer!.block!, /nobody is there/);
    assert.match(asked.pop()!.reasons.join(), /to another machine|on another machine/);
  }
});

test('a page opens by itself only for a kind of thing that was looked at', async () => {
  const kinds: Record<string, string | undefined> = { text: 'pi.markdown-documents.document', drawing: 'pi.canvas.board', page: 'pi.html-widgets.widget', other: 'some.new.kind' };
  const { run, asked } = gate({ thingKind: async (thing) => kinds[String(thing)] });
  for (const thing of ['text', 'drawing']) assert.equal((await run('pi__things__workspace__open', { thing })).answer, undefined, thing);
  for (const thing of ['page', 'other', 'unknown', undefined]) assert.ok((await run('pi__things__workspace__open', { thing })).answer?.block, thing);
  assert.equal(asked.length, 4);
});

test('one time limit holds for the whole check, whichever part hangs', async () => {
  const never = () => new Promise<never>(() => {});
  const env = new NodeExecutionEnv({ cwd: folder });
  const slowEnv = new Proxy(env, {
    get: (target, key) => {
      if (key === 'exists') return never;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ExecutionEnv;
  const location = async () => ({ machine: HERE, folder }) as unknown as Location;
  const limits = { guardMs: 5_000, callMs: 150 };
  for (const [part, changes, tool, args] of [
    ['the place', { harness: () => ({ location: never, env: async () => env }) }, 'bash', { command: 'true' }],
    ['the environment', { harness: () => ({ location, env: never }) }, 'bash', { command: 'true' }],
    ['a file', { harness: () => ({ location, env: async () => slowEnv }) }, 'read', { path: "it's" }],
    ['the start of a guard', { startProcess: never }, 'bash', { command: 'true' }],
    ['the kind of a thing', { thingKind: never }, 'pi__things__workspace__open', { thing: 'x' }],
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
    await run('bash', { command: 'sleep 0 # pi-roam' });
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
    const { answer } = await asleep.run('bash', { command: 'sleep 0 # pi-roam' });
    assert.ok(answer !== undefined && 'sleep' in answer);
  }
  assert.equal(asleep.calls.size, 0);

  // A result that comes while the check of the stopped call still runs.
  const { stop, context } = stoppable();
  const call = { id: 'c', name: 'bash', arguments: { command: 'true' } } as unknown as ToolHookCall;
  const api = { taskId: 'late', conversationId: 'conversation' };
  const checking = beforeTool(call, api, context);
  stop();
  afterTool(call, { output: [] }, api, context);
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
  assert.equal(afterTool(call, { output: [] }, api, BACKGROUND_CONTEXT)?.diagnostics?.length, 1);
});

test('the self-check names every part of the gate that is not there', () => {
  const { extension } = gate();
  assert.deepEqual(missingParts([extension], 'test.gate'), []);
  assert.deepEqual(missingParts([], 'test.gate'), ['the gate']);
  assert.deepEqual(missingParts([{ ...extension, hooks: [] }], 'test.gate'), ['the check before every call']);
  assert.deepEqual(missingParts([{ ...extension, wraps: extension.wraps!.slice(1) }], 'test.gate'), ['the lock on read']);
});
