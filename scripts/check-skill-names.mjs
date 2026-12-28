#!/usr/bin/env node
// Report skill names that more than one skill uses across skill folders.
//
// Usage: node scripts/check-skill-names.mjs <skills-folder>...
//   e.g. node scripts/check-skill-names.mjs ~/repo/.pi/skills ~/.config/pi/skills ~/.agents/skills skills
//
// Pi and Pi Roam list only the first skill of a name and say nothing about the
// rest in the prompt. Give the folders in the order they are searched (project
// folders first): the first path printed for a name is the one that is used.
// Only `SKILL.md` skills are looked at, not loose `.md` files. One file reached
// through two links is one skill, not a clash.
// Exit 0: no clash. Exit 1: clashes. Exit 2: wrong usage or a missing folder.
import fs from 'node:fs';
import path from 'node:path';

const roots = process.argv.slice(2);
if (!roots.length || roots.some((root) => root.startsWith('-'))) {
  console.error('Usage: node scripts/check-skill-names.mjs <skills-folder>...');
  process.exit(2);
}

/** SKILL.md files as Pi discovers them: a folder that has one is a skill and is not searched further. */
function* skillFiles(dir, trail = new Set()) {
  const real = fs.realpathSync(dir);
  if (trail.has(real)) return; // a link back to a parent folder
  const file = path.join(dir, 'SKILL.md');
  if (fs.existsSync(file)) { yield file; return; }
  for (const name of fs.readdirSync(dir).sort()) {
    const child = path.join(dir, name);
    if (name.startsWith('.') || name === 'node_modules' || !fs.statSync(child, { throwIfNoEntry: false })?.isDirectory()) continue;
    yield* skillFiles(child, new Set([...trail, real]));
  }
}

function skillName(file) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? '';
  return /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(frontmatter)?.[1] ?? path.basename(path.dirname(file));
}

const byName = new Map(); // name -> files, first one wins
const seen = new Set();
for (const root of roots) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`check-skill-names: not a folder: ${root}`);
    process.exit(2);
  }
  for (const file of skillFiles(root)) {
    const real = fs.realpathSync(file);
    if (seen.has(real)) continue;
    seen.add(real);
    const name = skillName(file);
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
}

const clashes = [...byName].filter(([, files]) => files.length > 1);
for (const [name, [used, ...hidden]] of clashes) {
  console.log(`${name}: ${used} is used`);
  for (const file of hidden) console.log(`  hidden: ${file}`);
}
console.log(`${seen.size} skills, ${clashes.length} name clash${clashes.length === 1 ? '' : 'es'}`);
process.exit(clashes.length ? 1 : 0);
