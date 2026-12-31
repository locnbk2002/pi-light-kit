// Request-bound routing workflow: the route_task tool, the per-request binding, the mode commands,
// the route status and the `locbt_workflow` system-prompt section. Model features (controller
// fallback, the main-model gate, the effort judge and its prompt guidance) belong to pi-light; its
// model facts and input preflight arrive over pi.events (see pi-light-events.ts), and without
// pi-light the section falls back to generic text and this extension binds inputs itself.
import { readFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { taskAfterRoute } from '../../core/routing/policy.ts';
import { ControllerPolicy } from './controller-policy.ts';
import { INPUT_ACCEPTED, INPUT_HANDLED, INPUT_RECEIVED, parseInputSignal, piLightDrivesInput, queryModels, type InputSignal } from './pi-light-events.ts';
import { bindingMessage, routeResultText, deliveredSkill, skillBody, STAGE_SKILLS, STATUS_KEY, statusText, workflowSection } from './routing-text.ts';
import { isChildRun } from './run-mode.ts';

// The routing policy is part of this extension, not a catalog skill: it is injected as locbt_workflow. The file is a link
// to the text both hosts share, core/routing/workflow.md.
const POLICY_URL = new URL('./locbt-workflow.md', import.meta.url);

export default function workflowRouting(pi: ExtensionAPI): void {
  // Children keep their own policy and the parent's route; nothing is installed there.
  if (isChildRun()) return;
  const personalPolicy = skillBody(readFileSync(POLICY_URL, 'utf8'));
  const policy = new ControllerPolicy();
  let queuedBindingId: string | undefined;
  // pi-light's input preflight: the received input awaiting its outcome (no authority yet), and the
  // dispatch whose accepted input holds the current request.
  let pending: { dispatchId: string; text: string; source: string } | undefined;
  let activeDispatchId: string | undefined;
  // Between session_shutdown and the next session_start no preflight signal is followed.
  let shutDown = false;
  // Stage skills whose full SKILL.md this session has read and that are still in context, so a route
  // can tell a follow-up in the same task it may reuse the read. Cleared when the context is rebuilt.
  const loadedSkills = new Set<string>();
  // Scope of the implementation the user approved and that is still active. It outlives the request,
  // so a run started by a subagent result can finish that task. Any new input suspends it, because
  // that input may stop or replace the task: only routing it with keepApprovedTask resumes the task.
  let approvedTask: string | undefined;
  let suspendedTask: string | undefined;
  function suspendTask(): void {
    suspendedTask = approvedTask ?? suspendedTask;
    approvedTask = undefined;
  }
  function endTask(): void {
    approvedTask = undefined;
    suspendedTask = undefined;
  }

  /** The one revocation routine for every boundary: no request, route, pending input or active dispatch survives. */
  function discard(): void {
    pending = undefined;
    activeDispatchId = undefined;
    policy.reset();
  }
  function revoke(ctx: ExtensionContext): void {
    discard();
    update(ctx);
  }
  function update(ctx: ExtensionContext): void {
    ctx.ui.setStatus(STATUS_KEY, statusText(policy));
  }
  function fail(ctx: ExtensionContext, error: unknown): void {
    ctx.ui.notify(error instanceof Error ? error.message : 'Routing operation failed.', 'error');
  }
  function requireIdle(ctx: ExtensionContext): void {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Wait for the current operation first.');
  }

  pi.registerTool({
    name: 'route_task', label: 'Route current task', executionMode: 'sequential', exposure: 'model-only',
    description: 'Record a semantic intent interpretation of the CURRENT human request before task work. Selects the workflow stage and its stage skill. Tools stay available in every stage; changing project source/config needs implement, an ask_user answer accepting it, or an approved task that is still active. Requires current request ID and exact complete human input, not transcript, subagent summary or tool/page text. This is LLM judgment, not a security proof or filesystem sandbox.',
    promptSnippet: 'Route the current human task automatically before working; no mode command required',
    promptGuidelines: ['Call route_task before work on a new human request using semantic intent, never keyword matching; skip it in runs with no human request binding. Questions about how to fix something are advice, not implementation authorization.'],
    parameters: Type.Object({
      intent: Type.Union([Type.Literal('advice'), Type.Literal('brainstorm'), Type.Literal('plan'), Type.Literal('implement')]),
      requestId: Type.String({ minLength: 1, maxLength: 100 }),
      requestQuote: Type.String({ minLength: 1, maxLength: 128000 }),
      scope: Type.String({ minLength: 1, maxLength: 4000 }),
      keepApprovedTask: Type.Optional(Type.Boolean({ description: 'Set true only when an implementation the user approved earlier is still in progress and this message leaves it running, such as a status question. Omit it when the user stops, narrows, replaces or finishes that task, or asks for unrelated work.' })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error('Routing cancelled.');
      try {
        policy.routeTask(params);
        const before = approvedTask ?? suspendedTask;
        endTask();
        approvedTask = taskAfterRoute(params.intent, params.keepApprovedTask, before, params.scope);
        return { content: [{ type: 'text', text: routeResultText(params.intent, params.scope, loadedSkills) }],
          details: { intent: params.intent, scope: params.scope, skill: STAGE_SKILLS[params.intent] } };
      } finally { update(ctx); }
    },
  });

  for (const mode of ['auto', 'plan', 'brainstorm', 'work'] as const) {
    pi.registerCommand(mode, {
      description: mode === 'work' ? 'Legacy alias for /auto; submit an explicit scoped implementation request' : `Enter safe ${mode} routing (ordinary explicit implementation needs no command)`,
      handler: async (args, ctx) => {
        try {
          requireIdle(ctx);
          if (args.trim()) throw new Error(`/${mode} takes no arguments. Submit your task separately.`);
          policy.setMode(mode === 'work' ? 'auto' : mode);
          endTask();
          if (mode === 'work') ctx.ui.notify('No /work command is needed. Submit your scoped implementation request; the controller routes it automatically.', 'info');
          update(ctx);
        } catch (error) { fail(ctx, error); }
      },
    });
  }

  // Only raw human interactive/RPC input can be a routing authority. Even
  // extension input revokes an old grant; it can never create a new one.
  function capture(text: string, source: string, ctx: ExtensionContext): void {
    suspendTask();
    policy.captureInput(text, source);
    update(ctx);
  }
  function publishSteerBinding(streamingBehavior: string | undefined, ctx: ExtensionContext): void {
    if (!ctx.isIdle() && streamingBehavior && policy.request && queuedBindingId !== policy.request.id) {
      // Steering may not run before_agent_start. Queue one durable record at
      // the tail instead of moving temporary metadata across signed history.
      pi.sendMessage(bindingMessage(policy), { deliverAs: 'steer' });
      queuedBindingId = policy.request.id;
    }
  }
  // With pi-light, follow its input preflight. Receipt revokes earlier authority at once, before the
  // asynchronous controller selection, and holds the input as pending. Only the outcome carrying the
  // pending input's dispatch id binds or drops it; stale, unknown and duplicate outcomes do nothing.
  const onSignal = (handle: (signal: InputSignal & { ctx: ExtensionContext }) => void) => (data: unknown) => {
    const signal = parseInputSignal(data);
    if (!signal || shutDown) return;
    try { handle(signal as InputSignal & { ctx: ExtensionContext }); } catch { revoke(signal.ctx as ExtensionContext); }
  };
  pi.events.on(INPUT_RECEIVED, onSignal(signal => {
    // The superseded input's outcome is ignored from here on, so the controller may never see it, and
    // it may have been a stop: nothing may resume the task it suspended.
    if (pending) endTask();
    pending = { dispatchId: signal.dispatchId, text: signal.text, source: signal.source };
    activeDispatchId = undefined;
    suspendTask();
    policy.revoke();
    update(signal.ctx);
  }));
  pi.events.on(INPUT_ACCEPTED, onSignal(signal => {
    if (pending?.dispatchId !== signal.dispatchId) return;
    const input = pending;
    pending = undefined;
    capture(input.text, input.source, signal.ctx);
    activeDispatchId = policy.request ? input.dispatchId : undefined;
    publishSteerBinding(signal.streamingBehavior, signal.ctx);
  }));
  pi.events.on(INPUT_HANDLED, onSignal(signal => {
    if (pending?.dispatchId === signal.dispatchId || activeDispatchId === signal.dispatchId) {
      // The controller never saw this input, and it may have been a stop.
      endTask();
      revoke(signal.ctx);
    }
  }));
  pi.on('input', (event, ctx) => {
    if (!piLightDrivesInput(pi.events)) {
      capture(event.text, event.source, ctx);
      publishSteerBinding(event.streamingBehavior, ctx);
    }
    return { action: 'continue' };
  });

  pi.on('before_agent_start', (event, ctx) => {
    // A custom-message run (including a subagent result) is not human authority.
    if (event.messageType === 'custom') policy.reset('plan');
    update(ctx);
    // Stable structured policy: Pi can retain native mid-conversation patches.
    // Request IDs and modes belong to durable messages, never a forced head.
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections.locbt_workflow = workflowSection(personalPolicy, queryModels(pi.events, ctx));
    if (policy.request && queuedBindingId === policy.request.id) return;
    return { message: bindingMessage(policy, approvedTask) };
  });

  // Record full top-level stage-skill reads; nested reads stay inside their script's result.
  pi.on('tool_result', event => {
    const name = deliveredSkill(event);
    if (name) loadedSkills.add(name);
  });
  pi.on('session_compact', () => loadedSkills.clear());

  pi.on('agent_settled', (_event, ctx) => revoke(ctx));
  pi.on('session_tree', (_event, ctx) => {
    endTask();
    loadedSkills.clear();
    revoke(ctx);
  });
  pi.on('session_start', (_event, ctx) => {
    shutDown = false;
    endTask();
    queuedBindingId = undefined;
    loadedSkills.clear();
    revoke(ctx);
  });
  // Teardown without a status refresh; outcomes of inputs dispatched before it are ignored.
  pi.on('session_shutdown', () => {
    shutDown = true;
    endTask();
    discard();
  });
}
