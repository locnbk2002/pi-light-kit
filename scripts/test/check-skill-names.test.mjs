// scripts/check-skill-names.mjs: which skill of a name is used, and which are hidden.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../agentkit-conversion.mjs';

const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-skill-names.mjs'), ...args], { encoding: 'utf8' });

function folders(t, skills) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plk-skill-names-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, name] of Object.entries(skills)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), name ? `---\nname: ${name}\ndescription: x\n---\nname: body\n` : 'no frontmatter\n');
  }
  return dir;
}

test('a name used twice is reported with the first folder as the one used', (t) => {
  const dir = folders(t, { 'project/plan/SKILL.md': 'plan', 'user/group/my-plan/SKILL.md': '"plan"', 'user/git/SKILL.md': 'git' });
  const result = run(path.join(dir, 'project'), path.join(dir, 'user'));
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, `plan: ${dir}/project/plan/SKILL.md is used\n  hidden: ${dir}/user/group/my-plan/SKILL.md\n3 skills, 1 name clash\n`);
});

test('different names, nested skill files, hidden folders and links to the same file are no clash', (t) => {
  const dir = folders(t, { 'kit/plan/SKILL.md': 'plan', 'kit/plan/assets/SKILL.md': 'plan', 'kit/.old/plan/SKILL.md': 'plan', 'kit/test/SKILL.md': '' });
  fs.mkdirSync(path.join(dir, 'user'));
  fs.symlinkSync(path.join(dir, 'kit'), path.join(dir, 'user', 'kit'));
  fs.symlinkSync(path.join(dir, 'user'), path.join(dir, 'user', 'loop'));
  fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, 'user', 'broken'));
  const result = run(path.join(dir, 'kit'), path.join(dir, 'user'));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '2 skills, 0 name clashes\n');
});

test('a folder that does not exist is an error, not a clean result', (t) => {
  const dir = folders(t, {});
  assert.equal(run(path.join(dir, 'absent')).status, 2);
  assert.equal(run().status, 2);
});

test('the kit uses every name once, equal to its folder', () => {
  assert.equal(run(path.join(ROOT, 'skills')).status, 0);
  for (const name of fs.readdirSync(path.join(ROOT, 'skills'))) {
    assert.match(fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8'), new RegExp(`^---\nname: ${name}\n`), name);
  }
});
