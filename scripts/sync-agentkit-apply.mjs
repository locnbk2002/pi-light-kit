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
// conflict markers. Binary files are never text-merged: an unedited kit copy is
// replaced, an edited one is a conflict. Nothing is committed.
// Exit 0: applied cleanly. Exit 3: applied, but conflicts or files need review
// (listed in the report). Exit 1: a merge failed outright (report lists errors).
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
const isBinary = (file) => read(file).includes(0);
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

const touched = [];
const report = { errors: [], kitOwned: [], merged: [], conflicts: [], added: [], removed: [], keptRemoved: [], skipped: [], newSkills: [], droppedSkills: [] };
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
    if (!fs.statSync(kitPath(target)).isFile()) { report.errors.push(`${target}: kit path is not a regular file`); continue; }
    const base = path.join(oldDir, rel);
    const theirs = path.join(newDir, rel);
    if ([kitPath(target), base, theirs].some(isBinary)) {
      if (read(kitPath(target)).equals(read(base))) {
        fs.copyFileSync(theirs, kitPath(target));
        report.merged.push(`${target} (binary, replaced)`);
        touched.push(target);
      } else {
        report.conflicts.push(`${target} (binary file edited in kit and upstream; resolve by hand)`);
      }
      continue;
    }
    const result = spawnSync('git', ['merge-file', '-L', 'pi-light-kit', '-L', 'upstream-old', '-L', 'upstream-new',
      kitPath(target), base, theirs], { encoding: 'utf8' });
    // git merge-file exits with the conflict count (capped at 127); negative,
    // >127 (255 is a fatal error) or a spawn error means nothing was merged.
    if (result.error || result.status === null || result.status > 127) {
      report.errors.push(`${target}: git merge-file failed (${result.error ? result.error.message : `exit ${result.status}`}) ${(result.stderr || '').trim()}`);
    } else if (result.status === 0) {
      report.merged.push(target);
      touched.push(target);
    } else {
      report.conflicts.push(`${target} (${result.status} conflict${result.status > 1 ? 's' : ''})`);
      touched.push(target);
    }
  } else if (inNew) {
    if (exists) {
      if (fs.statSync(kitPath(target)).isFile() && read(kitPath(target)).equals(read(path.join(newDir, rel)))) continue;
      report.conflicts.push(`${target} (added upstream but already exists in kit; compare by hand)`);
      continue;
    }
    if (!insideShippedUnit(target)) { report.skipped.push(`${rel} (not shipped)`); continue; }
    fs.mkdirSync(path.dirname(kitPath(target)), { recursive: true });
    fs.copyFileSync(path.join(newDir, rel), kitPath(target));
    report.added.push(target);
    touched.push(target);
  } else {
    if (!exists) continue;
    if (!fs.statSync(kitPath(target)).isFile()) { report.errors.push(`${target}: kit path is not a regular file`); continue; }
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
  section('Errors (not applied)', report.errors),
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
fs.writeFileSync(path.join(process.env.SYNC_WORK_DIR || '/tmp', 'sync-touched-files.txt'), touched.join('\n') + (touched.length ? '\n' : ''));
if (report.errors.length) process.exit(1);
if (report.conflicts.length || report.keptRemoved.length || report.kitOwned.length) process.exit(3);
