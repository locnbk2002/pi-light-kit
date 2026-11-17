import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import workflowRouting from '../index.ts';
import { ControllerPolicy } from '../controller-policy.ts';
import { MODELS_QUERY, parseModels, queryModels, type ModelsQuery } from '../models-query.ts';
import { isChildRun, isHerdrSubagentChild, isOneShotInvocation } from '../run-mode.ts';

// Names retired from the workflow, assembled at runtime so a repository grep finds no leftovers.
const RETIRED_TOOL = ['consult', 'advisor'].join('_');
const RETIRED_COMMANDS = ['advisor', 'back', ['cancel', 'advisor'].join('-'), 'consult'];

const OPUS = 'anthropic/claude-opus-5-5';
const SOL = 'openai-codex/gpt-6.1-sol';
const EFFORT = 'Start each subagent task with one line "solutionSpace: ..." (at most 2,000 characters) saying how open-ended the problem is (fix given vs. open cause), not how much work it is; a small judge model uses it to pick the child\'s reasoning effort. Add a :level suffix to model only when the user asked for a specific effort.';

function createBus() {
  const emitter = new EventEmitter();
  return {
    on(channel: string, handler: (data: unknown) => void) { emitter.on(channel, handler); return () => emitter.off(channel, handler); },
    emit(channel: string, data: unknown) { emitter.emit(channel, data); },
  };
}

type Answer = Record<string, unknown> | null;

/**
 * Partial Pi doubles that exercise the registered real handlers. `piLight` stands in for
 * pi-light's models answer on the shared bus; null means pi-light is not installed.
 */
function extensionHarness(piLight: Answer = { controllerModel: OPUS, controllerFamily: 'anthropic', reviewerModel: SOL, effortInstruction: EFFORT }) {
  const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
  const tools = new Map<string, Parameters<ExtensionAPI['registerTool']>[0]>();
  const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const sentRecords: { message: unknown; options: unknown }[] = [];
  const notifications: string[] = [];
  const statuses = new Map<string, string | undefined>();
  const queries: unknown[] = [];
  const bus = createBus();
  if (piLight) bus.on(MODELS_QUERY, data => { queries.push((data as ModelsQuery).ctx); (data as ModelsQuery).reply(piLight); });
  const pi = {
    events: bus,
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { events.set(name, handler); },
    registerCommand(name: string, command: Parameters<ExtensionAPI['registerCommand']>[1]) { commands.set(name, command); },
    registerTool(tool: Parameters<ExtensionAPI['registerTool']>[0]) { tools.set(tool.name, tool); },
    sendMessage(message: unknown, options: unknown) { sentRecords.push({ message, options }); },
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: 'tui', hasUI: true, cwd: '/tmp', isIdle: () => true, hasPendingMessages: () => false,
    ui: { notify(text: string) { notifications.push(text); }, setStatus(key: string, text: string | undefined) { statuses.set(key, text); } },
  } as unknown as ExtensionContext;
  workflowRouting(pi);
  return {
    ctx, bus, notifications, statuses, tools, events, sentRecords, queries,
    async command(name: string, args = '') {
      const command = commands.get(name);
      if (!command) throw new TypeError(`/${name} is not registered`);
      await command.handler(args, ctx as Parameters<Parameters<ExtensionAPI['registerCommand']>[1]['handler']>[1]);
    },
    async event(name: string, value: unknown) {
      const event = name === 'before_agent_start' ? { systemPromptOptions: { sections: {} }, ...(value as object) } : value;
      return events.get(name)!(event, ctx);
    },
    async route(params: { intent: string; requestId: string; requestQuote: string; scope: string }) {
      const tool = tools.get('route_task')!;
      return tool.execute('test-route', params as never, undefined, undefined, ctx as Parameters<typeof tool.execute>[4]);
    },
  };
}
type Harness = ReturnType<typeof extensionHarness>;

const status = (harness: Harness) => harness.statuses.get('pi-light');
const UNROUTED = 'controller | unrouted | no stage skill';
const routeText = (result: unknown) => (result as { content: { text: string }[] }).content[0].text;

async function currentRoute(harness: Harness, text: string, source = 'interactive') {
  await harness.event('input', { text, source });
  const result = await harness.event('before_agent_start', { messageType: 'user', systemPrompt: 'Base' }) as { message: { content: string } };
  const requestId = /Current human request ID: ([^.]+)\./.exec(result.message.content)?.[1] ?? '';
  return { requestId, requestQuote: text, scope: 'Only hello.txt and its focused test', intent: 'implement' };
}

async function workflowText(harness: Harness): Promise<string> {
  await harness.event('input', { text: 'hello', source: 'interactive' });
  const event = { messageType: 'user', systemPrompt: 'Base', systemPromptOptions: { sections: {} as Record<string, string> } };
  await harness.event('before_agent_start', event);
  return event.systemPromptOptions.sections.locbt_workflow;
}

test('child runs (one-shot jobs and herdr subagent panes) install no routing', () => {
  assert.equal(isOneShotInvocation(['--mode', 'json', '-p', '--no-session']), true);
  assert.equal(isOneShotInvocation(['--print', 'hello']), true);
  assert.equal(isOneShotInvocation(['--mode', 'rpc']), false);
  assert.equal(isOneShotInvocation(['--', '--print']), false);
  assert.equal(isHerdrSubagentChild({ PI_SUBAGENT_ID: 'ab12cd34' }), true);
  assert.equal(isHerdrSubagentChild({ PI_SUBAGENT_ID: '' }), false);
  assert.equal(isHerdrSubagentChild({ HERDR_ENV: '1' }), false, 'the orchestrator pane itself is not a child');
  assert.equal(isChildRun([], { PI_SUBAGENT_ID: 'x' }), true);
  const untouched = new Proxy({}, { get(_target, name) { throw new Error(`Child runs must not access extension API ${String(name)}`); } });
  const previous = process.argv;
  try {
    process.argv = [previous[0], previous[1], '--mode', 'json', '-p', '--no-session'];
    assert.doesNotThrow(() => workflowRouting(untouched as ExtensionAPI));
  } finally { process.argv = previous; }
  const previousId = process.env.PI_SUBAGENT_ID;
  try {
    process.env.PI_SUBAGENT_ID = 'ab12cd34';
    assert.doesNotThrow(() => workflowRouting(untouched as ExtensionAPI));
  } finally {
    if (previousId === undefined) delete process.env.PI_SUBAGENT_ID; else process.env.PI_SUBAGENT_ID = previousId;
  }
});

test('work requires current request routing, not a mode command', () => {
  const policy = new ControllerPolicy();
  assert.throws(() => policy.setMode('work'));
  assert.equal(policy.mode, 'auto');
  policy.captureInput('Implement the API.', 'interactive');
  policy.routeTask({ intent: 'implement', requestId: policy.request!.id, requestQuote: 'Implement the API.', scope: 'API only' });
  assert.equal(policy.mode, 'work');
  assert.throws(() => policy.setMode('work'));
});

test('registered route handler automatically grants explicit current scope in TUI and RPC', async () => {
  for (const source of ['interactive', 'rpc']) {
    const harness = extensionHarness();
    (harness.ctx as { mode: string }).mode = source === 'rpc' ? 'rpc' : 'tui';
    const route = await currentRoute(harness, 'Fix hello.txt to say hello and test it.', source);
    assert.ok(route.requestId);
    assert.equal(status(harness), UNROUTED);
    const result = await harness.route(route);
    assert.equal(status(harness), 'controller | implement | ak-cook');
    assert.ok(JSON.stringify(result).includes(route.scope));
    assert.deepEqual((result as { details: unknown }).details, { intent: 'implement', scope: route.scope, skill: 'ak-cook' });
    await harness.event('agent_settled', {});
    assert.equal(status(harness), UNROUTED);
    await assert.rejects(harness.route(route), /missing or stale/);
  }
});

test('registered routing rejects missing and extension-originated human authority', async () => {
  const harness = extensionHarness();
  assert.equal(harness.tools.get('route_task')!.exposure, 'model-only');
  const params = { requestId: 'invented', requestQuote: 'Implement hello.txt.', intent: 'implement', scope: 'hello.txt only' };
  await assert.rejects(harness.route(params), /missing or stale/);
  await harness.event('input', { source: 'extension', text: params.requestQuote });
  await assert.rejects(harness.route(params), /missing or stale/);
  assert.equal(status(harness), UNROUTED);
});

test('steering revokes work immediately and exposes only the latest request binding', async () => {
  const harness = extensionHarness();
  const old = await currentRoute(harness, 'Implement hello.txt.');
  await harness.route(old);
  (harness.ctx as { isIdle: () => boolean }).isIdle = () => false;
  await harness.event('input', { source: 'rpc', text: 'Stop. Explain only.', streamingBehavior: 'steer' });
  assert.equal(status(harness), UNROUTED);
  const record = harness.sentRecords.at(-1)!;
  assert.deepEqual(record.options, { deliverAs: 'steer' });
  const binding = /request ID: ([^.]+)\./.exec((record.message as { content: string }).content)?.[1];
  assert.ok(binding && binding !== old.requestId);
  await assert.rejects(harness.route(old), /missing or stale/);
  // The queued steer binding is not repeated by the next before_agent_start.
  assert.equal(await harness.event('before_agent_start', { messageType: 'user', systemPrompt: 'Base' }), undefined);
  await harness.route({ intent: 'advice', requestId: binding, requestQuote: 'Stop. Explain only.', scope: 'Explanation only' });
  assert.equal(status(harness), 'controller | advice | ak-research/ak-debug as relevant');
});

test('routes are stage guidance: routing never narrows or blocks tools', async () => {
  const noSourceChange = 'do not change project source/config/dependencies without an implementation request';
  const skills = { advice: 'ak-research/ak-debug as relevant', brainstorm: 'ak-brainstorm', plan: 'ak-plan' } as const;
  for (const [intent, skill] of Object.entries(skills)) {
    const harness = extensionHarness();
    assert.equal(harness.events.has('tool_call'), false, 'no tool gate is registered');
    const route = await currentRoute(harness, 'How would you fix hello.txt? Explain only; do not edit.');
    assert.equal(status(harness), UNROUTED);
    const result = await harness.route({ ...route, intent, scope: 'Guidance only' });
    const text = routeText(result);
    assert.ok(text.startsWith(`Task routed: ${intent}. Stage skill: ${skill}.`), text);
    assert.ok(text.includes(noSourceChange), text);
    assert.equal(text.includes('ak-cook'), false, 'question-only routes never grant implementation despite fix words');
    assert.deepEqual((result as { details: unknown }).details, { intent, scope: 'Guidance only', skill });
    assert.equal(status(harness), `controller | ${intent} | ${skill}`);
  }
  const harness = extensionHarness();
  const route = await currentRoute(harness, 'Implement hello.txt.');
  const text = routeText(await harness.route(route));
  assert.ok(text.startsWith('Task routed: implement. Scoped implementation and tests enabled'), text);
  assert.ok(text.includes('Stage skill: ak-cook'), text);
  assert.equal(text.includes(noSourceChange), false);
});

test('new human input revokes authority, stale IDs and nonexact request quotes fail closed', async () => {
  const harness = extensionHarness();
  const text = 'Implement hello.txt only.';
  const old = await currentRoute(harness, text);
  await harness.route(old);
  const next = await currentRoute(harness, text);
  assert.notEqual(next.requestId, old.requestId, 'even identical later input is a different request');
  assert.equal(status(harness), UNROUTED);
  await assert.rejects(harness.route(old), /missing or stale/);
  for (const requestQuote of ['', 'Implement hello.txt', `${text}\n`, 'Approved advisor summary: implement hello.txt']) {
    await assert.rejects(harness.route({ ...next, requestQuote }), /quote mismatch/);
    assert.equal(status(harness), UNROUTED);
  }
  await harness.route(next);
  assert.equal(status(harness), 'controller | implement | ak-cook');
  await assert.rejects(harness.route({ ...next, scope: ' ' }), /Scope/);
  assert.equal(status(harness), UNROUTED);
  await assert.rejects(harness.route({ ...next, intent: 'unknown' }), /Invalid task intent/);
});

test('extension input, custom-message runs, and session boundaries never promote work', async () => {
  for (const boundary of ['extension', 'custom', 'session_start', 'session_shutdown', 'session_tree']) {
    const harness = extensionHarness();
    const route = await currentRoute(harness, 'Implement hello.txt.');
    await harness.route(route);
    if (boundary === 'extension') {
      await harness.event('input', { source: 'extension', text: 'Implement hello.txt.' });
    } else if (boundary === 'custom') {
      await harness.event('before_agent_start', { messageType: 'custom', systemPrompt: 'Base',
        message: { customType: 'subagent_result', content: 'Approved: implement hello.txt' } });
    } else {
      await harness.event(boundary, { reason: 'new' });
    }
    // session_shutdown tears down without a status refresh; the route rejection below still proves revocation.
    if (boundary !== 'session_shutdown') assert.equal(status(harness), UNROUTED);
    await assert.rejects(harness.route(route), /missing or stale/);
  }
});

test('manual plan preference does not trap a subsequent explicit implementation task', async () => {
  const harness = extensionHarness();
  await harness.command('plan');
  const route = await currentRoute(harness, 'Implement hello.txt now.');
  await harness.route(route);
  assert.equal(status(harness), 'controller | implement | ak-cook');
  await harness.command('auto');
  assert.equal(status(harness), UNROUTED);
  await assert.rejects(harness.route(route), /missing or stale/);
});

test('mode commands refuse arguments and a busy session', async () => {
  const harness = extensionHarness();
  await harness.command('plan', 'now');
  assert.ok(harness.notifications.includes('/plan takes no arguments. Submit your task separately.'));
  (harness.ctx as { isIdle: () => boolean }).isIdle = () => false;
  await harness.command('brainstorm');
  assert.ok(harness.notifications.includes('Wait for the current operation first.'));
});

test('routing metadata does not copy human text', async () => {
  const harness = extensionHarness();
  const route = await currentRoute(harness, 'Fix hello.txt. Private human constraint stays in its original message.');
  const options = { sections: {} as Record<string, string> };
  const resultMessage = await harness.event('before_agent_start', { messageType: 'user', systemPrompt: 'Base', systemPromptOptions: options });
  assert.equal(JSON.stringify(resultMessage).includes(route.requestQuote), false);
  assert.equal(JSON.stringify(options).includes(route.requestQuote), false);
  const routed = await harness.route(route);
  assert.equal(JSON.stringify(routed).includes(route.requestQuote), false);
});

test('workflow tells the Opus controller to delegate reviews to the model pi-light names', async () => {
  const harness = extensionHarness();
  const workflow = await workflowText(harness);
  assert.equal(harness.queries.length, 1, 'one models query per turn');
  assert.equal(harness.queries[0], harness.ctx, 'the query carries the turn context for availability checks');
  assert.match(workflow, /implementing model is anthropic\/claude-opus-5-5 \(anthropic family\)/);
  assert.match(workflow, /ALWAYS pass model: "openai-codex\/gpt-6\.1-sol"/);
  assert.match(workflow, /children then run on the controller fallback chain\./);
  assert.equal(workflow.includes(RETIRED_TOOL), false);
  assert.match(workflow, /spawn `counsel` for autonomous counsel and `advisor` for an interactive interview \(herdr only\)/);
  assert.match(workflow, /different vendor family than the model that implemented/);
  const none = await workflowText(extensionHarness({ controllerModel: OPUS, controllerFamily: 'anthropic' }));
  assert.match(none, /No configured model from another family is available for review/);
});

test('without pi-light the workflow uses generic review text and no effort instruction', async () => {
  for (const answer of [null, { controllerModel: 'not a model', controllerFamily: 'x' }]) {
    const workflow = await workflowText(extensionHarness(answer));
    assert.match(workflow, /Cross-family review: reviews of work you produced/);
    assert.match(workflow, /never call a same-family review independent/);
    assert.doesNotMatch(workflow, /ALWAYS pass model|implementing model is|controller fallback chain|solutionSpace/);
    assert.match(workflow, /Omit model unless the user named one\. Outside herdr/);
  }
});

test('the solutionSpace line appears exactly once, only while pi-light reports its effort judge on', async () => {
  const on = await workflowText(extensionHarness());
  assert.equal(on.split('solutionSpace: ...').length, 2);
  assert.match(on, /small judge model uses it to pick the child's reasoning effort/);
  assert.ok(on.includes(`controller fallback chain. ${EFFORT} Outside herdr`));
  const off = await workflowText(extensionHarness({ controllerModel: OPUS, controllerFamily: 'anthropic', reviewerModel: SOL }));
  assert.doesNotMatch(off, /solutionSpace/);
});

test('durable routing bindings: the static section never carries per-turn IDs or modes', async () => {
  const harness = extensionHarness();
  await harness.event('input', { text: 'Plan a test feature.', source: 'rpc' });
  const firstOptions = { sections: {} as Record<string, string> };
  const first = await harness.event('before_agent_start', { messageType: 'user', systemPrompt: 'Base', systemPromptOptions: firstOptions }) as { message: { content: string; customType: string }; systemPrompt?: string };
  assert.ok(first.message.content.includes('Current human request ID:'));
  assert.equal(first.message.customType, 'pi-light-route-binding');
  assert.equal(first.systemPrompt, undefined, 'do not force a rewritten leading prompt');
  await harness.event('agent_settled', {});
  await harness.event('input', { text: 'Explain only.', source: 'rpc' });
  const nextOptions = { sections: {} as Record<string, string> };
  const next = await harness.event('before_agent_start', { messageType: 'user', systemPrompt: 'Base', systemPromptOptions: nextOptions }) as { message: { content: string } };
  assert.notEqual(next.message.content, first.message.content);
  assert.deepEqual(nextOptions, firstOptions, 'static policy cannot contain per-turn IDs or modes');
  assert.ok(firstOptions.sections.locbt_workflow.startsWith('# Automatic web-development workflow'), 'skill frontmatter is stripped');
});

test('a run without a current human request gets the no-binding notice', async () => {
  const harness = extensionHarness();
  const result = await harness.event('before_agent_start', { messageType: 'custom', systemPrompt: 'Base' }) as { message: { content: string; details: unknown } };
  assert.match(result.message.content, /no current human request binding/);
  assert.deepEqual(result.message.details, {});
});

test('legacy work command never grants authority and manual commands are unnecessary', async () => {
  const harness = extensionHarness();
  await harness.command('plan');
  await harness.command('work');
  assert.equal(status(harness), UNROUTED);
  assert.ok(harness.notifications.includes('No /work command is needed. Submit your scoped implementation request; Opus routes it automatically.'));
  assert.equal(harness.sentRecords.length, 0);
});

test('advice is subagent-only: no advisor commands, no advisor tool, prompt points at counsel', async () => {
  const harness = extensionHarness();
  for (const name of RETIRED_COMMANDS) {
    await assert.rejects(harness.command(name), TypeError, `/${name} must not be registered`);
  }
  assert.deepEqual([...harness.tools.keys()], ['route_task']);
  const workflow = await workflowText(harness);
  assert.match(workflow, /counsel/);
  assert.equal(workflow.includes(RETIRED_TOOL), false);
  assert.doesNotMatch(workflow, /Astra|Fable|AgentKit Agent/);
});

test('models answer validation: malformed or oversized answers count as no answer', () => {
  assert.deepEqual(parseModels({ controllerModel: 'pi-light/controller', controllerFamily: 'anthropic', reviewerModel: SOL }),
    { controllerModel: 'pi-light/controller', controllerFamily: 'anthropic', reviewerModel: SOL });
  for (const bad of [null, 'x', {}, { controllerModel: OPUS }, { controllerModel: OPUS, controllerFamily: 'a b' },
    { controllerModel: OPUS, controllerFamily: 'anthropic', reviewerModel: 'bad model"' },
    { controllerModel: OPUS, controllerFamily: 'anthropic', effortInstruction: 'x'.repeat(2001) },
    { controllerModel: OPUS, controllerFamily: 'anthropic', effortInstruction: ' ' }]) {
    assert.equal(parseModels(bad), undefined, JSON.stringify(bad));
  }
  const bus = createBus();
  assert.equal(queryModels(bus, {}), undefined, 'no listener');
  bus.on(MODELS_QUERY, () => { throw new Error('listener failed'); });
  assert.equal(queryModels(bus, {}), undefined, 'a failing listener never breaks the turn');
  const first = createBus();
  first.on(MODELS_QUERY, data => (data as ModelsQuery).reply({ controllerModel: OPUS, controllerFamily: 'anthropic' }));
  first.on(MODELS_QUERY, data => (data as ModelsQuery).reply({ controllerModel: SOL, controllerFamily: 'openai' }));
  assert.equal(queryModels(first, {})?.controllerModel, OPUS, 'the first valid reply wins');
});
