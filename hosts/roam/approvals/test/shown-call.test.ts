// What a person reads of a call: everything that would run, with nothing hidden, and high-risk calls told apart.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { ids } from '@earendil-works/pi-roam/v1/testing';
import { ASKS } from '../../guards/tool-rules.ts';
import { RISKS, toolRisks } from '../../guards/rules/risks.ts';
import { headline, TEXT_MAX } from '../contract.ts';
import { cardDigest } from '../digest.ts';
import { shownCall, visible } from '../shown-call.ts';

const base = { location: { folder: ids.folder('/work'), machine: 'm-1' as Location['machine'] }, reasons: ['it asks'], risks: [] };
const shown = (tool: string, args: Record<string, unknown>, more: { path?: string; target?: string } = {}) => {
  const call = shownCall({ ...base, tool, arguments: args, ...more });
  assert.ok(!('tooLong' in call), 'too long');
  return call;
};

test('a command is shown whole, and its other arguments apart from it', () => {
  const call = shown('bash', { command: 'a\nb # {"timeout":1}', timeout: 5 });
  assert.equal(call.text, 'a\nb # {"timeout":1}');
  assert.deepEqual(call.options, [{ name: 'timeout', value: '5' }]);
  const read = shown('read', { path: 'x', offset: 3 }, { path: '/work/x' });
  assert.deepEqual([read.text, read.options], ['', [{ name: 'offset', value: '3' }]]);
  assert.deepEqual([shown('bash', { command: 'x' }).folder, shown('bash', { command: 'x' }).machine], ['/work', 'm-1']);
});

test('a file shows where its path leads, when that is another place', () => {
  assert.equal(shown('write', { path: 'x', content: '' }, { path: '/work/x', target: '/etc/x' }).target, '/etc/x');
  assert.equal(shown('write', { path: 'x', content: '' }, { path: '/work/x', target: '/work/x' }).target, undefined);
});

test('plugins and the names behind ids are shown whole, or nobody is asked', () => {
  const plugins = [
    { name: 'acme.a', where: '/plugins/a\u202E', says: 'changed: server.ts', unfixed: false },
    { name: 'npm:@acme/b', where: '@acme/b', says: 'its revision is not fixed', unfixed: true },
  ];
  const things = [{ id: 'id-1', kind: 'pi.canvas.board', name: 'Plan\nB' }];
  const call = shownCall({ ...base, tool: 'some_tool', arguments: {}, plugins, things });
  assert.ok(!('tooLong' in call));
  assert.deepEqual(call.plugins, [{ ...plugins[0], where: '/plugins/a\\u{202e}' }, plugins[1]]);
  assert.deepEqual(call.things, [{ ...things[0], name: 'Plan\\u{a}B' }]);
  const other = shownCall({ ...base, tool: 'some_tool', arguments: {}, plugins: [plugins[1]!], things });
  assert.notEqual(call.digest, 'tooLong' in other ? '' : other.digest);
  const many = (count: number, says = '') => shownCall({ ...base, tool: 'some_tool', arguments: {}, plugins: Array.from({ length: count }, () => ({ ...plugins[0]!, says })) });
  assert.match((many(101) as { tooLong: string }).tooLong, /the code of 101 plugins/);
  assert.match((many(2, 'x'.repeat(TEXT_MAX)) as { tooLong: string }).tooLong, /characters long/);
});

test('characters that hide or turn text are written out, everywhere', () => {
  const hidden = ['\u202E', '\u200B', '\u0007', '\r', '\u{E0041}', '\u2066', '\uFEFF', '\u2028'];
  for (const character of hidden) {
    const written = `\\u{${character.codePointAt(0)!.toString(16)}}`;
    assert.equal(shown('bash', { command: `a${character}b` }).text, `a${written}b`);
    const file = shown('write', { path: 'x', content: '', [`n${character}`]: character }, { path: `/work/${character}`, target: `/etc/${character}` });
    assert.deepEqual([file.path, file.target, file.options], [`/work/${written}`, `/etc/${written}`, [{ name: `n${written}`, value: written }]]);
    // JSON writes some of them out by itself, in its own way.
    assert.ok(!shown('some_tool', { value: character }).text.includes(character), written);
  }
  assert.equal(shown('bash', { command: 'xin chào 👋 日本' }).text, 'xin chào 👋 日本');
  // On one line, a line end or a tab hides as well.
  assert.equal(shown('read', { path: 'x' }, { path: '/work/a\n\tb' }).path, '/work/a\\u{a}\\u{9}b');
  assert.equal(shownCallReasons(['writes to /a\nb']), 'writes to /a\\u{a}b');
});
const shownCallReasons = (reasons: readonly string[]) => {
  const call = shownCall({ ...base, reasons, tool: 'bash', arguments: { command: 'x' } });
  return 'tooLong' in call ? undefined : call.reasons[0];
};

test('text that only looks written out is told apart from what was, whatever stands before it', () => {
  const seen = new Map<string, string>();
  for (let slashes = 0; slashes < 6; slashes++) {
    for (const end of ['\u202E', 'u{202e}', '\u202Eu{202e}', 'u{202e}\u202E']) {
      const text = `x${'\\'.repeat(slashes)}${end}`;
      const out = visible(text);
      assert.equal(seen.get(out), undefined, JSON.stringify([out, text, seen.get(out)]));
      seen.set(out, text);
    }
  }
  assert.equal(visible('\\u{202e}'), '\\\\u{202e}');
  // Backslashes elsewhere stay as they are.
  assert.equal(visible('a\\nb \\\\x \\users u{1}'), 'a\\nb \\\\x \\users u{1}');
});

test('nobody is asked about a call too long to show whole, a file\'s content neither', () => {
  const long = 'x'.repeat(TEXT_MAX + 1);
  const calls = [
    ['bash', { command: long }], ['some_tool', { value: long }], ['read', { path: 'x', limit: long }], ['write', { path: 'x', content: long }],
    ['edit', { path: 'x', edits: [{ oldText: 'a', newText: long }] }], ['bash', { command: long.slice(0, TEXT_MAX / 2), note: long.slice(0, TEXT_MAX / 2) }],
    // Hidden characters count as they are shown.
    ['bash', { command: '\u200B'.repeat(TEXT_MAX / 2) }],
  ] as const;
  for (const [tool, args] of calls) assert.ok('tooLong' in shownCall({ ...base, tool, arguments: args }), tool);
  assert.equal(shown('write', { path: 'x', content: 'x'.repeat(TEXT_MAX - 100) }, { path: '/work/x' }).text.length, TEXT_MAX - 100);
});

test('line ends of Windows are said once, and a file that mixes them shows each', () => {
  const windows = shown('write', { path: 'x', content: 'a\r\nb\r\n' });
  assert.deepEqual([windows.text, windows.options], ['a\nb\n', [{ name: 'line ends', value: 'Windows (CR LF)' }]]);
  const mixed = shown('write', { path: 'x', content: 'a\r\nb\n' });
  assert.deepEqual([mixed.text, mixed.options], ['a\\u{d}\nb\n', []]);
});

test('the digest stands for everything on the card', () => {
  const call = shown('bash', { command: 'x' });
  assert.equal(call.digest, cardDigest(call));
  const others = [
    { ...call, text: 'y' }, { ...call, options: [{ name: 'timeout', value: '5' }] }, { ...call, reasons: [] }, { ...call, folder: '/other' }, { ...call, risks: ['x'] },
  ];
  for (const other of others) assert.notEqual(cardDigest(other), call.digest);
});

test('an edit shows what goes and what comes', () => {
  const edits = [{ oldText: 'a\nb', newText: 'c' }, { oldText: 'd', newText: '' }];
  assert.equal(shown('edit', { path: 'x', edits }, { path: '/work/x' }).text, '- a\n- b\n+ c\n\n- d\n+ ');
  // Whatever else an edit says is shown too.
  assert.ok(shown('edit', { path: 'x', edits: [{ ...edits[0], all: true }] }, { path: '/work/x' }).text.includes('"all": true'));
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
