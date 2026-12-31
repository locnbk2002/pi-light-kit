import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRoute, taskAfterRoute, type TaskRoute } from '../policy.ts';
import { fillSlots, type HostWords, noRequestText, requestText, routeResultText, workflowText } from '../texts.ts';

const CORE = fileURLToPath(new URL('../../', import.meta.url));
const files = readdirSync(CORE, { recursive: true, encoding: 'utf8' }).filter((file) => /\.(?:ts|md)$/.test(file) && !/(?:^|\/)test\//.test(file));
const read = (file: string) => readFileSync(join(CORE, file), 'utf8');

/** What core code may not name: a package, a file outside core, and what Pi Roam cannot build. */
function foreign(file: string, code: string): string[] {
  const names = [...code.matchAll(/\b(?:from|import|require)\s*\(?\s*['"`]([^'"`]*)['"`]/g)].map((found) => found[1]!);
  const inCore = (name: string) => name.startsWith('.') && !relative(CORE, resolve(dirname(join(CORE, file)), name)).startsWith('..');
  return [...names.filter((name) => !name.startsWith('node:') && !inCore(name)), ...(/\bimport\.meta\b|\b__dirname\b|\b__filename\b/.exec(code) ?? [])];
}

test('the shared core imports nothing of Pi, Pi Roam or an adapter', () => {
  const code = files.filter((file) => file.endsWith('.ts'));
  assert.ok(code.length >= 3);
  for (const file of code) assert.deepEqual(foreign(file, read(file)), [], file);
  for (const bad of [
    `import { x } from '@earendil-works/pi-roam/v1';`, `import type { X } from "@earendil-works/pi-coding-agent";`,
    `export * from '../../hosts/roam/prompt-text.ts';`, `await import('../../extensions/x.ts')`, `import 'typebox';`, 'new URL("x", import.meta.url)',
  ]) assert.equal(foreign('routing/x.ts', bad).length, 1, bad);
});

/** Every slot any text has, filled with its own name. */
const words = {
  browserRoute: '<browserRoute>',
  ...Object.fromEntries(files.flatMap((file) => [...read(file).matchAll(/\{\{(\w+)\}\}/g)].map((found) => [found[1]!, `<${found[1]}>`]))),
} as unknown as HostWords;

test('the shared texts name no tool of a host and no model: those stand in slots', () => {
  const routed = (['advice', 'brainstorm', 'plan', 'implement'] as const).map((intent) => routeResultText(intent, 'S', new Set(), () => undefined, words));
  const texts = [workflowText(read('routing/workflow.md'), words), requestText({ id: '7' }, words), noRequestText(undefined, words), noRequestText('S', words), ...routed].join('\n');
  assert.doesNotMatch(texts, /\{\{/);
  assert.doesNotMatch(texts, /ask_user|route_task|subagent_|subagents_list|herdr|\bpi__|\blocbt__/);
  assert.doesNotMatch(texts, /\b(?:opus|claude|sonnet|gpt|sol|codex)\b/i);
  assert.throws(() => fillSlots('{{other}}', words), /unknown slot: other/);
  assert.match(noRequestText('fix {{routeTool}}', words), /<approved_scope>fix \{\{routeTool\}\}<\/approved_scope>/, 'a scope is never filled in');
});

test('a route has to name the current request and quote it exactly', () => {
  const request = { id: '7', text: 'Fix it.' };
  const route: TaskRoute = { intent: 'implement', requestId: '7', requestQuote: 'Fix it.', scope: 'hello.txt' };
  checkRoute(request, route);
  for (const [given, change] of [[undefined, {}], [request, { requestId: '6' }], [request, { requestQuote: 'Fix it' }], [request, { requestQuote: ' Fix it.' }]] as const) {
    assert.throws(() => checkRoute(given, { ...route, ...change }), /stale human request, or exact request quote mismatch/);
  }
  assert.throws(() => checkRoute(request, { ...route, intent: 'work' as never }), /Invalid task intent/);
  assert.throws(() => checkRoute(request, { ...route, scope: ' ' }), /Scope must be/);
});

test('only an implementation or a message that leaves it running has an approved task after it', () => {
  assert.equal(taskAfterRoute('implement', undefined, 'old', 'new'), 'new');
  assert.equal(taskAfterRoute('implement', true, 'old', 'new'), 'new');
  assert.equal(taskAfterRoute('advice', true, 'old', 'new'), 'old');
  assert.equal(taskAfterRoute('advice', undefined, 'old', 'new'), undefined);
  assert.equal(taskAfterRoute('plan', true, undefined, 'new'), undefined);
});
