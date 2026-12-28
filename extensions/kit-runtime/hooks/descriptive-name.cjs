#!/usr/bin/env node

// Under Grok Build, skip this Claude-compat copy when the Grok-native copy runs.
try { require('./lib/grok-compat-duplicate-guard.cjs').exitIfGrokClaudeCompatDuplicate(__filename); } catch (_) { /* guard unavailable: run the hook */ }
// Crash wrapper
try {
  const { isHookEnabled } = require('./lib/kit-config-utils.cjs');
  const { createHookTimer, logHookCrash } = require('./lib/hook-logger.cjs');

  // Early exit if hook disabled in config
  if (!isHookEnabled('descriptive-name')) {
    process.exit(0);
  }

  try {
  const timer = createHookTimer('descriptive-name', { event: 'PreToolUse', tool: 'Write' });
  // Markdown and plain text names are not covered by this guidance.
  let target = '';
  try {
    const input = JSON.parse(require('fs').readFileSync(0, 'utf-8')).tool_input || {};
    target = String(input.path || input.file_path || input.filePath || '');
  } catch (_) { /* no readable payload: still give the guidance */ }
  if (/\.(md|mdx|markdown|txt)$/i.test(target)) {
    timer.end({ status: 'skip', exit: 0 });
    process.exit(0);
  }

  let injectedPrompt = `## File naming guidance:
- Prefer kebab-case for JS/TS/Python/shell (.js, .ts, .py, .sh) with descriptive names
- Respect language conventions: C#/Java/Kotlin/Swift use PascalCase (.cs, .java, .kt, .swift), Go/Rust use snake_case (.go, .rs)
- Other languages: follow their ecosystem's standard naming convention
- Goal: self-documenting names for LLM tools (Grep, Glob, Search)`

  // Context-only hook: emit additionalContext without a permission decision.
  // Codex rejects `permissionDecision: "allow"` unless the hook also returns
  // updatedInput, and this hook never rewrites the tool call.
  console.log(JSON.stringify({
    "hookSpecificOutput": {
      "hookEventName": "PreToolUse",
      "additionalContext": injectedPrompt
    }
  }));

    timer.end({ status: 'ok', exit: 0 });
    // All paths allowed
    process.exit(0);

  } catch (error) {
    // Fail-open for unexpected errors
    console.error('WARN: Hook error, allowing operation -', error.message);
    logHookCrash('descriptive-name', error, { event: 'PreToolUse', tool: 'Write' });
    process.exit(0);
  }
} catch (e) {
  try {
    const { logHookCrash } = require('./lib/hook-logger.cjs');
    logHookCrash('descriptive-name', e, { event: 'PreToolUse', tool: 'Write' });
  } catch (_) {}
  process.exit(0); // fail-open
}
