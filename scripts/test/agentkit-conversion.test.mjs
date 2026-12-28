// The AgentKit conversion: which text is a skill name, and which only looks like one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConversion, loadNameMap, ROOT } from '../agentkit-conversion.mjs';

const names = { 'ak-plan': 'plan', 'ak-docs': 'docs', 'ak-docs-seeker': 'docs-seeker', 'ak-git': 'git', 'ak-dogfood': 'dogfood', 'ak-debug': 'debug', 'ak-research': 'research' };
const { convertPath, convertText, convertContent } = createConversion({ skillNames: names });

test('skill names are converted in every form upstream uses', () => {
  for (const [from, to] of [
    ['name: ak-plan', 'name: plan'],
    ['follows: [ak-plan, ak-git]', 'follows: [plan, git]'],
    ['`ak-docs-seeker` and `ak-docs`.', '`docs-seeker` and `docs`.'],
    ['Run `/ak-plan --hard`, or /ak:plan.', 'Run `/skill:plan --hard`, or /skill:plan.'],
    ['/ak-plan validate', '/skill:plan validate'],
    ['`../../ak-git/references/x.md`', '`../../git/references/x.md`'],
    ['"$SKILLS/ak-git/scripts/a.sh" {dir}/ak-git/b', '"$SKILLS/git/scripts/a.sh" {dir}/git/b'],
    ['ak-research/ak-debug as relevant', 'research/debug as relevant'],
    ['/skill:ak-plan x', '/skill:plan x'],
    ["const ID = 'ak-dogfood';", "const ID = 'dogfood';"],
  ]) assert.equal(convertText(from, 'skills/x.md'), to);
});

test('names that are not skills stay', () => {
  for (const text of [
    'ak journal create', '.ak.json', '.ak-plan', '--ak-plan', 'ak-engineer-plan.md', 'ak-git-dir', "mkdtemp('ak-plan-')",
    'ak-dogfood.report/v2', 'ak-unknown', 'break-plan', 'make ak_plan', '/tmp/ak-plan-x',
    "const OLD = 'ak-plan'; // crossref-guard: ignore",
  ]) assert.equal(convertText(text, 'skills/x.md'), text);
});

test('only the skill folder of a path is renamed', () => {
  assert.equal(convertPath('skills/ak-docs-seeker/SKILL.md'), 'skills/docs-seeker/SKILL.md');
  assert.equal(convertPath('skills/ak-docs/ak-plan/x.md'), 'skills/docs/ak-plan/x.md');
  assert.equal(convertPath('skills/ak-docsx/SKILL.md'), 'skills/ak-docsx/SKILL.md');
  assert.equal(convertPath('rules/ak-plan.md'), 'rules/ak-plan.md');
});

test('licence files and binary content pass through', () => {
  const text = Buffer.from('ak-plan\n');
  assert.equal(convertContent(text, 'skills/plan/NOTICE.txt'), text);
  assert.equal(convertContent(text, 'skills/plan/LICENSE'), text);
  const binary = Buffer.from('ak-plan\0');
  assert.equal(convertContent(binary, 'skills/plan/x.bin'), binary);
  const latin1 = Buffer.from([0x61, 0x6b, 0x2d, 0x70, 0x6c, 0x61, 0x6e, 0x20, 0xe9]);
  assert.equal(convertContent(latin1, 'skills/plan/x.txt'), latin1);
});

test('wording rules run in order, after names, inside their paths', () => {
  const wording = createConversion({ skillNames: names, wording: [
    { from: 'use `plan`', to: 'read `plan`', in: ['skills/'] },
    { from: 'read `plan`', to: 'open `plan`' },
  ] });
  assert.equal(wording.convertText('use `ak-plan`', 'skills/a.md'), 'open `plan`');
  assert.equal(wording.convertText('use `ak-plan`', 'agents/a.md'), 'use `plan`');
});

test('a rule that matches its own output is refused', () => {
  const looping = createConversion({ wording: [{ from: 'ask', to: 'ask again' }] });
  assert.throws(() => looping.convertText('ask', 'skills/a.md'), /skills\/a\.md: the conversion is not idempotent/);
  assert.throws(() => createConversion({ wording: [{ from: '', to: 'x' }] }), /invalid rule/);
  assert.throws(() => createConversion({ skillNames: { plan: 'plan' } }), /invalid entry/);
});

test('the kit is equal to its own conversion', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts/convert-kit.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('every name in the map leads to a shipped skill, and no two to the same one', () => {
  const { skillNames } = loadNameMap();
  const targets = Object.values(skillNames);
  assert.equal(new Set(targets).size, targets.length);
  for (const name of targets) assert.ok(fs.existsSync(path.join(ROOT, 'skills', name, 'SKILL.md')), name);
});
