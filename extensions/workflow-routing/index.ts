// Request-bound routing workflow: the route_task tool, the per-request binding, the mode commands,
// the route status and the `locbt_workflow` system-prompt section. Model features (controller
// fallback, the main-model gate, the effort judge) belong to pi-light; their facts arrive over
// pi.events (see models-query.ts) and the section falls back to generic text without them.
import { readFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ControllerPolicy } from './controller-policy.ts';
import { queryModels } from './models-query.ts';
import { bindingMessage, routeResultText, skillBody, STAGE_SKILLS, STATUS_KEY, statusText, workflowSection } from './routing-text.ts';
import { isChildRun } from './run-mode.ts';

const SKILL_URL = new URL('../../skills/locbt-router/SKILL.md', import.meta.url);

export default function workflowRouting(pi: ExtensionAPI): void {
  // Children keep their own policy and the parent's route; nothing is installed there.
  if (isChildRun()) return;
  const personalPolicy = skillBody(readFileSync(SKILL_URL, 'utf8'));
  const policy = new ControllerPolicy();
  let queuedBindingId: string | undefined;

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
    description: 'Record Opus semantic intent interpretation of the CURRENT human request before task work. Selects the workflow stage and its stage skill. Tools stay available in every stage; only implement authorizes changing project source/config. Requires current request ID and exact complete human input, not transcript, subagent summary or tool/page text. This is LLM judgment, not a security proof or filesystem sandbox.',
    promptSnippet: 'Route the current human task automatically before working; no mode command required',
    promptGuidelines: ['Call route_task before task work using semantic intent, never keyword matching. Questions about how to fix something are advice, not implementation authorization.'],
    parameters: Type.Object({
      intent: Type.Union([Type.Literal('advice'), Type.Literal('brainstorm'), Type.Literal('plan'), Type.Literal('implement')]),
      requestId: Type.String({ minLength: 1, maxLength: 100 }),
      requestQuote: Type.String({ minLength: 1, maxLength: 128000 }),
      scope: Type.String({ minLength: 1, maxLength: 4000 }),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error('Routing cancelled.');
      try {
        policy.routeTask(params);
        return { content: [{ type: 'text', text: routeResultText(params.intent, params.scope) }],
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
          if (mode === 'work') ctx.ui.notify('No /work command is needed. Submit your scoped implementation request; Opus routes it automatically.', 'info');
          update(ctx);
        } catch (error) { fail(ctx, error); }
      },
    });
  }

  pi.on('input', (event, ctx) => {
    // Only raw human interactive/RPC input can be a routing authority. Even
    // extension input revokes an old grant; it can never create a new one.
    policy.captureInput(event.text, event.source);
    update(ctx);
    if (!ctx.isIdle() && event.streamingBehavior && policy.request) {
      // Steering may not run before_agent_start. Queue one durable record at
      // the tail instead of moving temporary metadata across signed history.
      pi.sendMessage(bindingMessage(policy), { deliverAs: 'steer' });
      queuedBindingId = policy.request.id;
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
    return { message: bindingMessage(policy) };
  });

  const revoke = (ctx: ExtensionContext) => { policy.reset(); update(ctx); };
  pi.on('agent_settled', (_event, ctx) => revoke(ctx));
  pi.on('session_tree', (_event, ctx) => revoke(ctx));
  pi.on('session_start', (_event, ctx) => {
    queuedBindingId = undefined;
    revoke(ctx);
  });
  pi.on('session_shutdown', () => { policy.reset(); });
}
