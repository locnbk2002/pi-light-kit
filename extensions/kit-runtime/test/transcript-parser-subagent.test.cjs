'use strict';
// Regression: the Pi delegation tool `subagent` must count as a subagent spawn
// (it used to recognise only Claude Code's Agent/Task).
const test = require('node:test');
const assert = require('node:assert');
const { processEntry } = require('../hooks/lib/transcript-parser.cjs');

function spawnEntry(name, input) {
  return {
    timestamp: '2026-11-16T00:00:00Z',
    message: { content: [{ type: 'tool_use', id: 'tu-1', name, input }] },
  };
}

test('a subagent tool call is tracked as an agent spawn with its agent and name', () => {
  const agentMap = new Map();
  const result = { statuslineActivityCount: 0 };
  processEntry(spawnEntry('subagent', { agent: 'debugger', name: 'Fix login', task: 'x' }), new Map(), agentMap, [], result);
  const spawned = agentMap.get('tu-1');
  assert.ok(spawned, 'subagent call was not tracked');
  assert.strictEqual(spawned.type, 'debugger');
  assert.strictEqual(spawned.description, 'Fix login');
  assert.strictEqual(spawned.status, 'running');
});

test('Agent and Task calls are still tracked', () => {
  for (const name of ['Agent', 'Task']) {
    const agentMap = new Map();
    processEntry(spawnEntry(name, { subagent_type: 'Explore', description: 'd' }), new Map(), agentMap, [], { statuslineActivityCount: 0 });
    assert.strictEqual(agentMap.get('tu-1')?.type, 'Explore');
  }
});
