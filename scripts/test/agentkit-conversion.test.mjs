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
    ['"$SKILLS/ak-git/scripts/a.sh" and .claude/skills/ak-git', '"$SKILLS/git/scripts/a.sh" and .claude/skills/git'],
    ['`ak-git --auto`, **ak-git** and (ak-plan, ak-docs).', '`git --auto`, **git** and (plan, docs).'],
    ['<ak-git skill dir>/scripts/a.sh', '<git skill dir>/scripts/a.sh'],
    ['See https://github.com/example/ak-plan and `ak-plan`.', 'See https://github.com/example/ak-plan and `plan`.'],
    ['ak-research/ak-debug as relevant', 'research/debug as relevant'],
    ['the installed ak-unknown/ak-plan, and ak-git\'s log', 'the installed ak-unknown/plan, and git\'s log'],
    ['for example `fix(ak-plan): state it`', 'for example `fix(plan): state it`'],
    ['/skill:ak-plan x', '/skill:plan x'],
  ]) assert.equal(convertText(from, 'skills/x.md'), to);
});

test('in code, only references to a skill are converted', () => {
  for (const [from, to] of [
    ["const DOGFOOD_SKILL_ID = 'ak-dogfood';", "const DOGFOOD_SKILL_ID = 'dogfood';"],
    ['  "skill_name": "ak-docs",', '  "skill_name": "docs",'],
    ['"note": "Input for the ak-docs evaluation, or the ak-plan skill."', '"note": "Input for the docs evaluation, or the plan skill."'],
    ["path.join(root, '../skills/ak-git/scripts/x.cjs')", "path.join(root, '../skills/git/scripts/x.cjs')"],
    ["path.join(root, 'skills', 'ak-git')", "path.join(root, 'skills', 'git')"],
    ['lines.push(`Run /ak-plan ${file}`);', 'lines.push(`Run /skill:plan ${file}`);'],
    ["console.error('[ak-docs loader] failed');", "console.error('[docs loader] failed');"],
    [' * Loader for ak-docs config files.', ' * Loader for docs config files.'],
    ['# Helpers for ak-git, see `ak-plan`.', '# Helpers for git, see `plan`.'],
  ]) assert.equal(convertText(from, 'extensions/kit-runtime/x.cjs'), to);
  for (const text of [
    'const binary = "ak-test-runner", other = "ak-plan";', "spawn('ak-git', ['status']);", 'npx ak-plan run', 'const label = `ak-plan`;',
    'if (name === "ak-docs") return;', 'import x from "@example/ak-plan";', '"bin": { "ak-git": "cli.js" }', 'cp a /opt/ak-git/bin',
  ]) {
    assert.equal(convertText(text, 'extensions/kit-runtime/x.cjs'), text);
    assert.equal(convertText(`\`\`\`js\n${text}\n\`\`\``, 'skills/x.md'), `\`\`\`js\n${text}\n\`\`\``, 'fenced');
  }
  const fenced = '```bash\n/ak-plan x\nnode ../ak-git/scripts/a.cjs\n```\nThen ak-plan.\n';
  assert.equal(convertText(fenced, 'skills/x.md'), '```bash\n/skill:plan x\nnode ../git/scripts/a.cjs\n```\nThen plan.\n');
});

test('an address is recognised by its shape, a relative path is not one', () => {
  for (const text of [
    'docs.example.co.uk/skills/ak-plan/SKILL.md', 'university.edu/ak-plan/references/guide.md', 'See (Docs.Example.museum/x/ak-git/scripts/a.sh).',
    'example.com:8080/skills/ak-plan', 'localhost:3000/skills/ak-plan', '10.0.0.1/ak-git/scripts/a.sh', 'git@host.example:team/skills/ak-plan',
    'example.xn--p1ai/skills/ak-plan', 'ssh://host/skills/ak-plan', '//cdn.example.com/skills/ak-plan', '${base}https://x.example/skills/ak-plan',
  ]) for (const file of ['skills/x.md', 'extensions/kit-runtime/x.cjs']) assert.equal(convertText(text, file), text);
  for (const [from, to] of [
    ['references/x.md, skills/ak-plan/SKILL.md', 'references/x.md, skills/plan/SKILL.md'],
    ['.claude/skills/ak-plan/SKILL.md ~/.agents/skills/ak-git', '.claude/skills/plan/SKILL.md ~/.agents/skills/git'],
    ['./skills/ak-plan ../ak-git/references/x.y.md', './skills/plan ../git/references/x.y.md'],
    ['/opt/kit-3.5.0/skills/ak-plan and kit-3.5.0/skills/ak-plan', '/opt/kit-3.5.0/skills/plan and kit-3.5.0/skills/plan'],
    ['kit-3.5.0-beta.35/skills/ak-plan', 'kit-3.5.0-beta.35/skills/plan'],
    ['${dir}/a.b/skills/ak-plan', '${dir}/a.b/skills/plan'],
    ['ak-plan/references/x.md and example.com/a, `ak-git`', 'plan/references/x.md and example.com/a, `git`'],
  ]) assert.equal(convertText(from, 'extensions/kit-runtime/x.md'), to);
});

test('names that are not skills stay', () => {
  for (const text of [
    'ak journal create', '.ak.json', '.ak-plan', '--ak-plan', 'ak-engineer-plan.md', 'ak-git-dir', "mkdtemp('ak-plan-')",
    'ak-dogfood.report/v2', 'ak-unknown', 'break-plan', 'make ak_plan', '/tmp/ak-plan-x',
    "const OLD = 'ak-plan'; // crossref-guard: ignore",
    'https://github.com/example/ak-plan', '[x](https://example.test/ak-git/release)', 'https://x.test/skills/ak-plan/SKILL.md', 'https://x.test/?a=/ak-plan',
    'git@github.com:example/ak-plan.git', 'github.com/example/ak-git', 'const binary = "ak-plan";', '`npm i ak-plan`', 'ak-plan.service', '/opt/ak-git/bin',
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

test('every converted line names the upstream lines it came from', () => {
  const trace = createConversion({ skillNames: names, wording: [
    { from: 'ask with\nthe old tool', to: 'ask' },
    { from: 'one line', to: 'two\nlines' },
  ] });
  const source = 'See `ak-plan`.\nThen ask with\nthe old tool, ask with\nthe old tool.\none line\nend';
  const lines = trace.traceLines(Buffer.from(source), 'skills/a.md');
  assert.deepEqual(lines.map(({ text, first, last }) => [text, first, last]), [
    ['See `plan`.', 1, 1], ['Then ask, ask.', 2, 4], ['two', 5, 5], ['lines', 5, 5], ['end', 6, 6],
  ]);
  assert.equal(lines.map(({ text }) => text).join('\n'), trace.convertText(source, 'skills/a.md'));
  assert.equal(lines[1].raw, 'Then ask with\nthe old tool, ask with\nthe old tool.');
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
