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
 * Line diff: { pairs, removed, added }, where pairs holds [old index, new index] of every line the
 * diff keeps. The options pin what `git merge-file` uses, whatever the user's Git settings are.
 */
function diffLines(oldLines, newLines) {
  const files = Object.entries({ old: oldLines, new: newLines }).map(([name, lines]) => {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
  });
  const result = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--diff-algorithm=myers', '--no-indent-heuristic', '-U0', '--inter-hunk-context=0', ...files],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error(`git diff failed: ${result.error?.message ?? result.stderr}`);
  const [pairs, removed, added] = [[], [], []];
  let [oldAt, newAt] = [0, 0];
  const keepUntil = (end) => { while (oldAt < end) pairs.push([oldAt++, newAt++]); };
  for (const [, start, oldCount = '1', newCount = '1'] of result.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)) {
    // A hunk that only adds names the line before it.
    keepUntil(Number(start) - (oldCount === '0' ? 0 : 1));
    for (let i = 0; i < Number(oldCount); i += 1) removed.push(oldAt++);
    for (let i = 0; i < Number(newCount); i += 1) added.push(newAt++);
  }
  keepUntil(oldLines.length);
  return { pairs, removed, added };
}

/**
 * Upstream line numbers of changes the merge cannot see, because both texts convert to the same
 * words. A line the merge takes as unchanged hides a change when it came from different upstream
 * text; so does a line that moved and changed on the way. Unclear cases are reported.
 */
function hiddenChanges(target, ours) {
  const [oldLines, newLines] = [oldBuild, newBuild].map((build) => conversion.traceLines(build.raw(target), target));
  const texts = (lines) => lines.map(({ text }) => text);
  const { pairs, removed, added } = diffLines(texts(oldLines), texts(newLines));
  const hidden = pairs.filter(([before, after]) => oldLines[before].raw !== newLines[after].raw);

  const found = [];
  if (hidden.length) {
    // Upstream adopting the kit's exact words needs no review where the kit still has that very line.
    const inKit = new Set(diffLines(texts(oldLines), ours.toString('utf8').split('\n')).pairs.map(([before]) => before));
    found.push(...hidden.filter(([before, after]) => newLines[after].raw !== newLines[after].text || !inKit.has(before)).map(([, after]) => after));
  }
  for (const text of new Set(added.map((index) => newLines[index].text))) {
    const [from, to] = [removed.map((index) => oldLines[index]), added.map((index) => newLines[index])]
      .map((lines) => lines.filter((line) => line.text === text).map((line) => line.raw));
    const sameSource = new Set([...from, ...to]).size === 1;
    if (from.length && !sameSource && JSON.stringify(from) !== JSON.stringify(to)) found.push(...added.filter((index) => newLines[index].text === text));
  }
  const numbers = new Set(found.flatMap((index) => {
    const { first, last } = newLines[index];
    return Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  }));
  return [...numbers].sort((a, b) => a - b);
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
  const hidden = base && theirs ? hiddenChanges(target, ours) : [];
  if (hidden.length) report.hidden.push(`${target} (upstream line${hidden.length > 1 ? 's' : ''} ${hidden.join(', ')})`);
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
      failure = error;
      break;
    }
    applied.push(write);
  }
}

const section = (title, items) => `## ${title} (${items.length})\n\n${items.length ? items.map((item) => `- ${item}`).join('\n') : '- none'}\n`;

/** What was written and how to undo it, for a run that did not finish. */
function stoppedText(reason) {
  const created = new Set(writes.filter(({ mode }) => mode !== undefined).map(({ target }) => target));
  const quote = (target) => `'${target.replaceAll("'", "'\\''")}'`;
  const pending = writes.slice(applied.length).map(({ target }) => target);
  // The file whose write failed may be cut short, so it is restored as well.
  const touched = [...applied.map(({ target }) => target), ...pending.slice(0, 1)];
  const [added, edited] = [touched.filter((target) => created.has(target)), touched.filter((target) => !created.has(target))];
  return [
    `# AgentKit sync: stopped, ${reason}\n`,
    section('Applied', applied.map(({ target }) => target)),
    section('Not applied', pending.map((target, index) => index === 0 ? `${target} (${failure.message}; check this file, it may be incomplete)` : target)),
    'To go back to the committed state (this also drops your own uncommitted edits in these files):\n',
    ...(edited.length ? [`    git restore -- ${edited.map(quote).join(' ')}\n`] : []),
    ...(added.length ? [`    rm -f -- ${added.map(quote).join(' ')}\n`] : []),
    'The lists below are the plan for the whole sync, not what was applied.\n',
  ].join('\n');
}

const changes = [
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
let text = failure ? `${stoppedText('a file could not be written')}\n${changes}` : changes;
let reportError = null;
if (reportFile) {
  try { fs.writeFileSync(reportFile, text); } catch (error) { reportError = error; }
}
if (reportError) {
  // The caller reads the report file, so without it the whole report goes to stderr.
  if (!failure && applied.length) text = `${stoppedText('the report could not be written')}\n${changes}`;
  console.error(`sync-agentkit-apply: cannot write the report: ${reportError.message}\n\n${text}`);
}
console.log(text);
if (failure || (reportError && applied.length)) process.exitCode = 4;
else if (report.errors.length || reportError) process.exitCode = 1;
else if (report.conflicts.length || report.keptRemoved.length || report.kitOwned.length || report.hidden.length) process.exitCode = 3;
