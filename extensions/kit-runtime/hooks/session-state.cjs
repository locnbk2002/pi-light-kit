#!/usr/bin/env node
'use strict';
// Under Grok Build, skip this Claude-compat copy when the Grok-native copy runs.
try { require('./lib/grok-compat-duplicate-guard.cjs').exitIfGrokClaudeCompatDuplicate(__filename); } catch (_) { /* guard unavailable: run the hook */ }

try {
  const fs = require('fs');
  const {
    createSessionStateContext,
    isHookEnabled,
    readSessionState
  } = require('./lib/kit-config-utils.cjs');
  const {
    persistProjectCheckpoint,
    refreshStatuslineSnapshot
  } = require('./lib/session-state-manager.cjs');
  const { takePlanReminder } = require('./lib/plan-reminder-delivery.cjs');
  const { recordTaskEvent, writeProgressSnapshot } = require('./lib/plan-progress-snapshot.cjs');

  if (!isHookEnabled('session-state')) process.exit(0);

  const TRACKED_POST_TOOL_EVENTS = new Set(['Agent', 'Task', 'TaskCreate', 'TaskUpdate', 'TodoWrite']);

  // An interrupt or a killed process gets no Stop, so a change of task status is
  // the one mid-turn moment that writes the plan.
  const PROGRESS_POST_TOOL_EVENTS = new Set(['TaskUpdate', 'TodoWrite']);

  async function main() {
    const stdin = fs.readFileSync(0, 'utf8').trim();
    const data = stdin ? JSON.parse(stdin) : {};
    const eventType = data.hook_event_name || null;
    const context = createSessionStateContext({
      sessionId: data.session_id,
      cwd: process['env'].PI_KIT_PROJECT_ROOT || data.cwd || process.cwd(),
      requireBinding: true
    });
    if (!context) process.exit(0);

    // Keeps the progress section of the active plan current, so a run that is
    // interrupted later can be resumed from the file.
    const recordPlanProgress = () => {
      if (!isHookEnabled('plan-progress')) return;
      writeProgressSnapshot(context, readSessionState(context) || {}, { event: eventType });
    };

    if (eventType === 'PostToolUse' && TRACKED_POST_TOOL_EVENTS.has(data.tool_name || '')) {
      await refreshStatuslineSnapshot(context, data);
      if (isHookEnabled('plan-progress')) recordTaskEvent(context, data);
      if (PROGRESS_POST_TOOL_EVENTS.has(data.tool_name)) recordPlanProgress();
    } else if (eventType === 'SubagentStop') {
      await refreshStatuslineSnapshot(context, data);
    } else if (eventType === 'SessionEnd') {
      await refreshStatuslineSnapshot(context, data);
      recordPlanProgress();
    } else if (eventType === 'Stop') {
      await persistProjectCheckpoint(context, data);
      recordPlanProgress();
      const planReminder = takePlanReminder(context);
      if (planReminder) process.stdout.write(JSON.stringify({ continue: true, systemMessage: planReminder }));
    }

    if (eventType === 'PostToolUse') {
      process.stdout.write(JSON.stringify({ continue: true }));
    }
    process.exit(0);
  }

  main().catch(() => process.exit(0));
} catch {
  process.exit(0);
}
