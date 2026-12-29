'use strict';
/**
 * Parent-thread delivery of the plan reminder on Codex.
 *
 * Codex shows a SubagentStop `systemMessage` only in the finished subagent's
 * thread. The reminder is therefore also queued in the session state (parent and
 * subagent share the session id) and the parent's next Stop shows it once.
 * A Stop `systemMessage` neither blocks the turn nor enters model context.
 */

const { updateSessionState, readSessionState } = require('./kit-config-utils.cjs');

function queuePlanReminder(context, message) {
  if (context?.runtime !== 'codex') return;
  updateSessionState(context, state => ({ ...state, pendingPlanReminder: message }));
}

function takePlanReminder(context) {
  if (context?.runtime !== 'codex') return null;
  if (!readSessionState(context)?.pendingPlanReminder) return null;
  let message = null;
  const saved = updateSessionState(context, state => {
    const { pendingPlanReminder, ...rest } = state;
    message = typeof pendingPlanReminder === 'string' ? pendingPlanReminder : null;
    return rest;
  });
  // Unsaved removal would repeat the reminder on every turn; stay silent.
  return saved ? message : null;
}

module.exports = { queuePlanReminder, takePlanReminder };
