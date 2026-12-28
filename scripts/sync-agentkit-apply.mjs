#!/usr/bin/env node
// Apply the change between two AgentKit engineer Pi builds to pi-light-kit.
//
// Usage: node scripts/sync-agentkit-apply.mjs <old-pi-dir> <new-pi-dir> [--dry-run] [--report <file>]
//   <old-pi-dir>/<new-pi-dir>: the `.pi` directory of each `ak kit init --build-only` output.
//
// Both builds are first converted to the kit's names, paths and wording
// (agentkit-conversion.mjs), so only real upstream changes are left. Only units
// the kit ships are touched: an existing kit file, or a new file inside a
// shipped skill directory or extensions/kit-runtime. Modified files get a 3-way
// merge (`git merge-file`: kit = ours, old upstream = base, new upstream =
// theirs), so kit edits survive and real overlaps become conflict markers.
// Binary files are never text-merged: an unedited kit copy is replaced, an
// edited one is a conflict. Nothing is committed.
// A line upstream changed between two spellings that convert to the same text is
// invisible to the merge, so it is listed for review instead.
// Every result is worked out before the first write: with --dry-run, or when a
// merge fails outright, the kit is left as it was.
// Exit 0: applied cleanly. Exit 3: applied, but conflicts or files need review
// (listed in the report). Exit 1 or 2: nothing applied (report lists the
// errors). Exit 4: a write failed midway; the report lists the paths that were
// written and those that were not.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createConversion, listFiles, loadNameMap, ROOT } from './agentkit-conversion.mjs';

const args = process.argv.slice(2);
const flag = (name, width) => {
  const index = args.indexOf(name);
  return index >= 0 ? args.splice(index, width).at(-1) : null;
};
const reportFile = flag('--report', 2);
const dryRun = Boolean(flag('--dry-run', 1));
if (args.length !== 2 || args.some((arg) => arg.startsWith('--'))) {
  console.error('Usage: sync-agentkit-apply.mjs <old-pi-dir> <new-pi-dir> [--dry-run] [--report <file>]');
  process.exit(2);
}
for (const dir of args) {
  if (!fs.existsSync(dir)) {
    console.error(`sync-agentkit-apply: no such build directory: ${dir}`);
    process.exit(2);
  }
}

const map = loadNameMap();
const conversion = createConversion(map);
const report = { errors: [], kitOwned: [], hidden: [], merged: [], conflicts: [], added: [], removed: [], keptRemoved: [], skipped: [], newSkills: [], droppedSkills: [] };

/** An upstream build under kit names: files() lists kit paths, read() returns converted content. */
function openBuild(dir) {
  const sources = new Map();
  for (const rel of listFiles(dir)) {
    const target = conversion.convertPath(rel);
    if (sources.has(target)) report.errors.push(`${target}: both ${sources.get(target)} and ${rel} convert to this path`);
    else sources.set(target, rel);
  }
  return {
    has: (target) => sources.has(target),
    files: () => [...sources.keys()],
    source: (target) => sources.get(target),
    raw: (target) => fs.readFileSync(path.join(dir, sources.get(target))),
    read: (target) => conversion.convertContent(fs.readFileSync(path.join(dir, sources.get(target))), target),
    mode: (target) => fs.statSync(path.join(dir, sources.get(target))).mode & 0o777,
    skills: () => new Set([...sources.keys()].map((target) => /^skills\/([^/]+)\//.exec(target)?.[1]).filter(Boolean)),
  };
}

const kitPath = (rel) => path.join(ROOT, rel);
const isBinary = (content) => content.includes(0);
const dropped = new Set(map.droppedPaths);
const kitOwned = new Set(map.kitOwnedPaths || []);
const shippedSkills = new Set(fs.existsSync(kitPath('skills')) ? fs.readdirSync(kitPath('skills')) : []);
const oldBuild = openBuild(path.resolve(args[0]));
const newBuild = openBuild(path.resolve(args[1]));

// A new upstream file is adopted only inside a unit the kit already ships.
function insideShippedUnit(rel) {
  const skill = rel.match(/^skills\/([^/]+)\//);
  if (skill) return shippedSkills.has(skill[1]);
  return rel.startsWith('extensions/kit-runtime/');
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-light-kit-sync-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

/** `git merge-file` on copies: { content, conflicts } or { error }. */
function mergeText(ours, base, theirs) {
  const files = Object.entries({ ours, base, theirs }).map(([name, content]) => {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, content);
    return file;
  });
  const result = spawnSync('git', ['merge-file', '-p', '-L', 'pi-light-kit', '-L', 'upstream-old', '-L', 'upstream-new', ...files], { maxBuffer: 64 * 1024 * 1024 });
  // git merge-file exits with the conflict count (capped at 127); negative,
  // >127 (255 is a fatal error) or a spawn error means nothing was merged.
  if (result.error || result.status === null || result.status > 127) {
    return { error: `git merge-file failed (${result.error ? result.error.message : `exit ${result.status}`}) ${String(result.stderr || '').trim()}` };
  }
  return { content: result.stdout, conflicts: result.status };
}

/**
 * What upstream changed in `target` that the conversion makes look unchanged, or null. A change the
 * kit already has word for word (upstream adopting the kit's own text) needs no review.
 */
function hiddenChange(target, base, theirs, ours) {
  const [oldRaw, newRaw] = [oldBuild.raw(target), newBuild.raw(target)];
  if (oldRaw.equals(newRaw) || isBinary(newRaw)) return null;
  const [oldText, newText, kitText, oldKit, newKit] = [oldRaw, newRaw, ours, base, theirs].map((content) => content.toString('utf8'));
  // `ak:x` and `ak-x` are upstream's own two spellings of one skill; moving between them says nothing new.
  const spelling = (line) => line.replace(/\bak:(?=[a-z])/g, 'ak-');
  const oldLines = new Set(oldText.split('\n').map(spelling));
  const oldConverted = new Set([...conversion.convertLines(oldText, target), ...oldKit.split('\n')]);
  const newConverted = conversion.convertLines(newText, target);
  const newKitLines = new Set(newKit.split('\n'));
  const kitLines = new Set(kitText.split('\n'));
  const lines = [];
  let changed = false;
  newText.split('\n').forEach((line, index) => {
    if (oldLines.has(spelling(line))) return;
    changed = true;
    const result = newConverted[index];
    if (line === result && kitLines.has(line)) return;
    // Hidden when the old text already converts to this line, or when a phrase over several lines took it in.
    if (oldConverted.has(result) || !newKitLines.has(result)) lines.push(index + 1);
  });
  if (lines.length) return `${target} (upstream line${lines.length > 1 ? 's' : ''} ${lines.join(', ')})`;
  // Lines only removed or moved: nothing to point at, but the whole file converts to the same text.
  return !changed && base.equals(theirs) && spelling(oldText) !== spelling(newText) ? `${target} (whole file)` : null;
}

const writes = []; // { target, content: Buffer | null (remove), mode? }

for (const target of [...new Set([...oldBuild.files(), ...newBuild.files()])].sort()) {
  const inOld = oldBuild.has(target);
  const inNew = newBuild.has(target);
  const rel = (inNew ? newBuild : oldBuild).source(target);
  const exists = fs.existsSync(kitPath(target));
  if (!exists && !dropped.has(target) && !kitOwned.has(target) && !(inNew && !inOld && insideShippedUnit(target))) {
    // Not in the kit: only worth a line when upstream changed it.
    if (inNew && !(inOld && oldBuild.read(target).equals(newBuild.read(target)))) report.skipped.push(`${rel} (not shipped)`);
    continue;
  }
  const base = inOld ? oldBuild.read(target) : null;
  const theirs = inNew ? newBuild.read(target) : null;
  const unchanged = Boolean(base && theirs && base.equals(theirs));
  if (unchanged && (dropped.has(target) || oldBuild.raw(target).equals(newBuild.raw(target)))) continue;
  if (dropped.has(target)) { report.skipped.push(`${rel} (dropped by kit)`); continue; }
  if (kitOwned.has(target)) { report.kitOwned.push(`${target} (upstream ${inNew ? (inOld ? 'changed' : 'added') : 'removed'} ${rel}; review by hand)`); continue; }
  if (exists && !fs.statSync(kitPath(target)).isFile()) { report.errors.push(`${target}: kit path is not a regular file`); continue; }
  const ours = exists ? fs.readFileSync(kitPath(target)) : null;
  const hidden = base && theirs ? hiddenChange(target, base, theirs, ours) : null;
  if (hidden) report.hidden.push(hidden);
  if (unchanged) continue;
  if (ours && theirs && ours.equals(theirs)) continue; // the kit already has it

  if (base && theirs) {
    if ([ours, base, theirs].some(isBinary)) {
      if (ours.equals(base)) {
        writes.push({ target, content: theirs });
        report.merged.push(`${target} (binary, replaced)`);
      } else {
        report.conflicts.push(`${target} (binary file edited in kit and upstream; resolve by hand)`);
      }
      continue;
    }
    if (/^<<<<<<< pi-light-kit$/m.test(ours.toString('utf8'))) {
      report.conflicts.push(`${target} (still has conflict markers from an earlier sync; not merged again)`);
      continue;
    }
    const result = mergeText(ours, base, theirs);
    if (result.error) { report.errors.push(`${target}: ${result.error}`); continue; }
    if (result.conflicts) report.conflicts.push(`${target} (${result.conflicts} conflict${result.conflicts > 1 ? 's' : ''})`);
    else if (!result.content.equals(ours)) report.merged.push(target);
    if (!result.content.equals(ours)) writes.push({ target, content: result.content });
  } else if (theirs) {
    if (exists) {
      report.conflicts.push(`${target} (added upstream but already exists in kit; compare by hand)`);
      continue;
    }
    writes.push({ target, content: theirs, mode: newBuild.mode(target) });
    report.added.push(target);
  } else if (ours.equals(base)) {
    writes.push({ target, content: null });
    report.removed.push(target);
  } else {
    report.keptRemoved.push(`${target} (removed upstream, edited in kit; decide by hand)`);
  }
}

const oldSkills = oldBuild.skills();
const newSkills = newBuild.skills();
for (const skill of newSkills) if (!oldSkills.has(skill)) report.newSkills.push(skill);
for (const skill of oldSkills) if (!newSkills.has(skill) && shippedSkills.has(skill)) report.droppedSkills.push(skill);

const applied = [];
let failure = null; // the first write that failed; nothing after it is tried
if (!dryRun && !report.errors.length) {
  for (const write of writes) {
    const { target, content, mode } = write;
    try {
      if (content === null) fs.rmSync(kitPath(target));
      else {
        fs.mkdirSync(path.dirname(kitPath(target)), { recursive: true });
        fs.writeFileSync(kitPath(target), content, mode === undefined ? undefined : { mode });
      }
    } catch (error) {
      failure = { error, target };
      break;
    }
    applied.push(write);
  }
}

const section = (title, items) => `## ${title} (${items.length})\n\n${items.length ? items.map((item) => `- ${item}`).join('\n') : '- none'}\n`;

function failureText() {
  const created = new Set(writes.filter(({ mode }) => mode !== undefined).map(({ target }) => target));
  const quote = (target) => `'${target.replaceAll("'", "'\\''")}'`;
  // The file whose write failed may be cut short, so it is restored as well.
  const touched = [...applied.map(({ target }) => target), failure.target];
  const [added, edited] = [touched.filter((target) => created.has(target)), touched.filter((target) => !created.has(target))];
  const pending = writes.slice(applied.length).map(({ target }) => target === failure.target ? `${target} (${failure.error.message}; check this file, it may be incomplete)` : target);
  return [
    '# AgentKit sync: stopped, a file could not be written\n',
    section('Applied before the failure', applied.map(({ target }) => target)),
    section('Not applied', pending),
    'To go back to the committed state (this also drops your own uncommitted edits in these files):\n',
    ...(edited.length ? [`    git restore -- ${edited.map(quote).join(' ')}\n`] : []),
    ...(added.length ? [`    rm -f -- ${added.map(quote).join(' ')}\n`] : []),
    'The lists below are the plan for the whole sync, not what was applied.\n',
  ];
}

const text = [
  ...(failure ? failureText() : []),
  '# AgentKit sync: file changes\n',
  ...(failure ? [] : [section('Errors (nothing was applied)', report.errors)]),
  section('Conflicts to resolve', report.conflicts),
  section('Upstream changes hidden by the conversion (review)', report.hidden),
  section('Kit-owned files changed upstream (review)', report.kitOwned),
  section('Merged cleanly', report.merged),
  section('Added', report.added),
  section('Removed', report.removed),
  section('Removed upstream but edited in kit', report.keptRemoved),
  section('New upstream skills (not shipped; decide whether to port)', report.newSkills),
  section('Shipped skills removed upstream', report.droppedSkills),
  section('Skipped', report.skipped),
].join('\n');
let reportError = null;
if (reportFile) {
  try { fs.writeFileSync(reportFile, text); } catch (error) { reportError = error; }
}
console.log(text);
if (reportError) {
  // Without its file the report may be lost to the caller, so what was applied goes to stderr too.
  console.error(`sync-agentkit-apply: cannot write the report: ${reportError.message}\n${section('Applied', applied.map(({ target }) => target))}`);
}
if (failure || (reportError && applied.length)) process.exitCode = 4;
else if (report.errors.length || reportError) process.exitCode = 1;
else if (report.conflicts.length || report.keptRemoved.length || report.kitOwned.length || report.hidden.length) process.exitCode = 3;
