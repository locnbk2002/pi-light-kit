#!/usr/bin/env node
// Apply the change between two AgentKit engineer Pi builds to pi-light-kit.
//
// Usage: node scripts/sync-agentkit-apply.mjs <old-pi-dir> <new-pi-dir> [--report <file>]
//   <old-pi-dir>/<new-pi-dir>: the `.pi` directory of each `ak kit init --build-only` output.
//
// Each upstream path is mapped onto the kit (scripts/agentkit-name-map.json
// pathMap + pathRename). Only units the kit ships are touched: an existing kit
// file, or a new file inside a shipped skill directory or extensions/kit-runtime.
// Modified files get a 3-way merge (`git merge-file`: kit = ours, old upstream =
// base, new upstream = theirs), so kit edits survive and real overlaps become
// conflict markers. Nothing is committed. Exit 0 always; read the report.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const map = JSON.parse(fs.readFileSync(path.join(root, 'scripts/agentkit-name-map.json'), 'utf8'));
const args = process.argv.slice(2);
const reportIndex = args.indexOf('--report');
const reportFile = reportIndex >= 0 ? args.splice(reportIndex, 2)[1] : null;
const [oldDir, newDir] = args.map((dir) => path.resolve(dir));
if (!oldDir || !newDir) {
  console.error('Usage: sync-agentkit-apply.mjs <old-pi-dir> <new-pi-dir> [--report <file>]');
  process.exit(2);
}

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

function mapPath(rel) {
  let mapped = rel;
  for (const [from, to] of map.pathMap) {
    if (mapped === from || mapped.startsWith(from)) {
      mapped = to + mapped.slice(from.length);
      break;
    }
  }
  for (const [from, to] of map.pathRename) mapped = mapped.split(from).join(to);
  return mapped;
}

const read = (file) => fs.readFileSync(file);
const kitPath = (rel) => path.join(root, rel);
const dropped = new Set(map.droppedPaths);
const kitOwned = new Set(map.kitOwnedPaths || []);
const shippedSkills = new Set(fs.readdirSync(path.join(root, 'skills')));
const oldSkills = new Set(fs.existsSync(path.join(oldDir, 'skills')) ? fs.readdirSync(path.join(oldDir, 'skills')) : []);

// A new upstream file is adopted only inside a unit the kit already ships.
function insideShippedUnit(rel) {
  const skill = rel.match(/^skills\/([^/]+)\//);
  if (skill) return shippedSkills.has(skill[1]);
  return rel.startsWith('extensions/kit-runtime/');
}

const report = { kitOwned: [], merged: [], conflicts: [], added: [], removed: [], keptRemoved: [], skipped: [], newSkills: [], droppedSkills: [] };
const oldFiles = new Set(listFiles(oldDir));
const newFiles = new Set(listFiles(newDir));

for (const rel of [...new Set([...oldFiles, ...newFiles])].sort()) {
  const inOld = oldFiles.has(rel);
  const inNew = newFiles.has(rel);
  if (inOld && inNew && read(path.join(oldDir, rel)).equals(read(path.join(newDir, rel)))) continue;

  const target = mapPath(rel);
  const exists = fs.existsSync(kitPath(target));
  if (dropped.has(target)) { report.skipped.push(`${rel} (dropped by kit)`); continue; }
  if (kitOwned.has(target)) { report.kitOwned.push(`${target} (upstream ${inNew ? (inOld ? 'changed' : 'added') : 'removed'} ${rel}; review by hand)`); continue; }

  if (inOld && inNew) {
    if (!exists) { report.skipped.push(`${rel} (not shipped)`); continue; }
    const result = spawnSync('git', ['merge-file', '-L', 'pi-light-kit', '-L', 'upstream-old', '-L', 'upstream-new',
      kitPath(target), path.join(oldDir, rel), path.join(newDir, rel)], { encoding: 'utf8' });
    if (result.status === 0) report.merged.push(target);
    else if (result.status > 0) report.conflicts.push(`${target} (${result.status} conflict${result.status > 1 ? 's' : ''})`);
    else throw new Error(`git merge-file failed for ${target}: ${result.stderr}`);
  } else if (inNew) {
    if (exists) { report.conflicts.push(`${target} (added upstream but already exists in kit; compare by hand)`); continue; }
    if (!insideShippedUnit(target)) { report.skipped.push(`${rel} (not shipped)`); continue; }
    fs.mkdirSync(path.dirname(kitPath(target)), { recursive: true });
    fs.copyFileSync(path.join(newDir, rel), kitPath(target));
    report.added.push(target);
  } else {
    if (!exists) continue;
    if (read(kitPath(target)).equals(read(path.join(oldDir, rel)))) {
      fs.rmSync(kitPath(target));
      report.removed.push(target);
    } else {
      report.keptRemoved.push(`${target} (removed upstream, edited in kit; decide by hand)`);
    }
  }
}

const newSkillDirs = fs.existsSync(path.join(newDir, 'skills')) ? fs.readdirSync(path.join(newDir, 'skills')) : [];
for (const skill of newSkillDirs) if (!oldSkills.has(skill)) report.newSkills.push(skill);
for (const skill of oldSkills) if (!newSkillDirs.includes(skill) && shippedSkills.has(skill)) report.droppedSkills.push(skill);

const section = (title, items) => `## ${title} (${items.length})\n\n${items.length ? items.map((item) => `- ${item}`).join('\n') : '- none'}\n`;
const text = [
  '# AgentKit sync: file changes\n',
  section('Conflicts to resolve', report.conflicts),
  section('Kit-owned files changed upstream (review)', report.kitOwned),
  section('Merged cleanly', report.merged),
  section('Added', report.added),
  section('Removed', report.removed),
  section('Removed upstream but edited in kit', report.keptRemoved),
  section('New upstream skills (not shipped; decide whether to port)', report.newSkills),
  section('Shipped skills removed upstream', report.droppedSkills),
  section('Skipped', report.skipped),
].join('\n');
if (reportFile) fs.writeFileSync(reportFile, text);
console.log(text);
const touched = [...report.merged, ...report.added, ...report.conflicts.map((item) => item.split(' (')[0])];
fs.writeFileSync(path.join(process.env.SYNC_WORK_DIR || '/tmp', 'sync-touched-files.txt'), touched.join('\n') + (touched.length ? '\n' : ''));
