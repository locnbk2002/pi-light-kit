// What a person reads of a call: everything that would run, with nothing hidden, and high-risk calls told apart.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { ids } from '@earendil-works/pi-roam/v1/testing';
import { ASKS } from '../../guards/tool-rules.ts';
import { RISKS, toolRisks } from '../../guards/rules/risks.ts';
import { headline, TEXT_MAX } from '../contract.ts';
import { shownCall } from '../shown-call.ts';

const base = { location: { folder: ids.folder('/work'), machine: 'm-1' as Location['machine'] }, reasons: ['it asks'], risks: [] };
const shown = (tool: string, args: Record<string, unknown>, more: { path?: string } = {}) => {
  const call = shownCall({ ...base, tool, arguments: args, ...more });
  assert.ok(!('tooLong' in call), 'too long');
  return call;
};

test('a command is shown whole, with its other arguments', () => {
  assert.equal(shown('bash', { command: 'a\nb', timeout: 5 }).text, 'a\nb\n# {"timeout":5}');
  assert.equal(shown('read', { path: 'x', offset: 3 }, { path: '/work/x' }).text, '{"offset":3}');
  assert.deepEqual([shown('bash', { command: 'x' }).folder, shown('bash', { command: 'x' }).machine], ['/work', 'm-1']);
});

test('characters that hide or turn text are written out, everywhere', () => {
  const hidden = ['\u202E', '\u200B', '\u0007', '\r', '\u{E0041}', '\u2066', '\uFEFF', '\u2028'];
  for (const character of hidden) {
    const written = `\\u{${character.codePointAt(0)!.toString(16)}}`;
    assert.equal(shown('bash', { command: `a${character}b` }).text, `a${written}b`);
    assert.equal(shown('write', { path: 'x', content: '' }, { path: `/work/${character}` }).path, `/work/${written}`);
    // JSON writes some of them out by itself, in its own way.
    assert.ok(!shown('some_tool', { value: character }).text.includes(character), written);
  }
  assert.equal(shown('bash', { command: 'xin chào 👋 日本' }).text, 'xin chào 👋 日本');
});

test("only a file's content may lose its middle, and says how much; any other long call is not asked about", () => {
  const long = `start${'x'.repeat(TEXT_MAX)}end`;
  const file = shown('write', { path: 'x', content: long }, { path: '/work/x' });
  assert.equal(file.characters, long.length);
  assert.equal(file.omitted, long.length - TEXT_MAX);
  assert.ok(file.text.startsWith('start') && file.text.endsWith('end') && file.text.includes(`${file.omitted} characters left out`));
  for (const [tool, args] of [['bash', { command: long }], ['some_tool', { value: long }], ['read', { path: 'x', limit: long }]] as const) {
    assert.ok('tooLong' in shownCall({ ...base, tool, arguments: args }), tool);
  }
  // Hidden characters count as they are shown.
  assert.ok('tooLong' in shownCall({ ...base, tool: 'bash', arguments: { command: '\u200B'.repeat(TEXT_MAX / 2) } }));
});

test('an edit shows what goes and what comes', () => {
  const edits = [{ oldText: 'a\nb', newText: 'c' }, { oldText: 'd', newText: '' }];
  assert.equal(shown('edit', { path: 'x', edits }, { path: '/work/x' }).text, '- a\n- b\n+ c\n\n- d\n+ ');
});

test('a change of Pi Roam shows the tool and exactly what was submitted, ids too', () => {
  const args = { session: '01a2c244-9a53-7003-8860-b3047494ed52', role: 'admin', nested: { list: [1, null, 'x'] } };
  const call = shown('pi__things__workspace__set_role', args);
  assert.deepEqual([call.kind, call.tool], ['tool', 'pi__things__workspace__set_role']);
  assert.deepEqual(JSON.parse(call.text), args);
  assert.equal(headline(call), 'Use: pi__things__workspace__set_role');
});

test('the heading names the start of the call and says when there is more', () => {
  assert.equal(headline(shown('bash', { command: '\n  git push' })), 'Run: git push');
  assert.equal(headline(shown('bash', { command: 'git push\nrm x' })), 'Run: git push …');
  assert.equal(headline(shown('write', { path: 'x', content: 'y' }, { path: '/work/x' })), 'Write: /work/x');
  assert.ok(headline(shown('bash', { command: 'y'.repeat(500) })).endsWith(' …'));
});

test('whatever changes Pi Roam itself is only the owner\'s to allow; so is a tool nobody reviewed', () => {
  const ordinary = Object.keys(ASKS).filter((name) => toolRisks(name).length === 0);
  assert.deepEqual(ordinary.sort(), [
    'pi__canvas__board__change', 'pi__canvas__board__erase', 'pi__html_widgets__widget__change_state', 'pi__html_widgets__widget__edit',
    'pi__html_widgets__widget__make', 'pi__html_widgets__widget__run', 'pi__html_widgets__widget__write',
    'pi__markdown_documents__document__write', 'pi__model_tools__tools__classify', 'pi__model_tools__tools__generate_images',
    'pi__ports__forwards__close', 'pi__things__workspace__request',
  ]);
  const risk = (name: string) => toolRisks(name)[0];
  assert.equal(risk('pi__control__plugins__switch'), RISKS.plugins);
  assert.equal(risk('pi__mcp__server__make'), RISKS.plugins);
  assert.equal(risk('pi__prompt__instructions__write'), RISKS.settings);
  assert.equal(risk('pi__sessions__session__archive'), RISKS.sessions);
  assert.equal(risk('pi__things__workspace__remove'), RISKS.sessions);
  assert.equal(risk('pi__things__workspace__invite'), RISKS.access);
  assert.equal(risk('pi__providers__model_provider__config'), RISKS.credentials);
  for (const name of ['acme__tool', 'pi__new__tool', 'toString']) assert.equal(risk(name), RISKS.unknown);
});
