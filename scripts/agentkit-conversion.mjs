// How AgentKit's upstream text and paths become pi-light-kit's.
//
// The sync converts BOTH upstream builds (the old one, the merge base, and the
// new one) before the three-way merge, so a kit-wide rename or rewording is on
// both sides and never shows up as an upstream change or a conflict.
// scripts/convert-kit.mjs runs the same text conversion over the kit's own
// files, and a test keeps the kit equal to its own conversion.
//
// Everything is data in scripts/agentkit-name-map.json. Order for text:
//   1. skillNames: upstream skill name -> kit skill name
//   2. replace: backticked skills the kit does not ship -> what covers them
//   3. wording: literal phrases, applied top to bottom
// The conversion is deterministic and idempotent; a rule that would change its
// own output on a second pass is refused.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const loadNameMap = (root = ROOT) =>
  JSON.parse(fs.readFileSync(path.join(root, 'scripts/agentkit-name-map.json'), 'utf8'));

/** Licence and attribution files are legal text: never reworded. */
const LEGAL_FILE = /(^|\/)(LICENSE|NOTICE)(\.[^/]*)?$/i;

/** A line that names an old skill on purpose, for example to read old sessions. Shared with the cross-reference guard. */
const KEEP_NAMES = 'crossref-guard: ignore';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function skillNameRules(skillNames) {
  const names = Object.entries(skillNames);
  if (!names.length) return [];
  for (const [from, to] of names) {
    if (!/^ak-[a-z0-9-]+$/.test(from) || !/^[a-z0-9][a-z0-9-]*$/.test(to)) throw new Error(`skillNames: invalid entry ${from} -> ${to}`);
  }
  const kitNames = new Map(names.map(([from, to]) => [from.slice(3), to]));
  // The name must be the whole token: `ak-git-dir` or the temp prefix `ak-test-eval-` are other
  // identifiers. So are `.ak-x` files and classes, `--ak-x` flags and schema ids (`ak-x.report/v2`).
  const name = `ak[-:](${[...kitNames.keys()].map(escapeRegExp).join('|')})(?![\\w-]|\\.[a-z-]+/v\\d)`;
  const kitName = (match, slug) => kitNames.get(slug);
  return [
    // `/ak-x` as a command, not as a path segment. `/skill:x` is the command Pi registers; a bare
    // `/plan` or `/debug` would reach another command of that name.
    [new RegExp(`(?<![\\w.}\\])/-])/${name}(?!/)`, 'g'), (match, slug) => `/skill:${kitName(match, slug)}`],
    [new RegExp(`(?<![\\w.-])${name}`, 'g'), kitName],
  ];
}

/**
 * @param {object} map parsed agentkit-name-map.json
 * @returns {{ convertPath: (rel: string) => string, convertText: (text: string, kitRel: string) => string,
 *   convertContent: (content: Buffer, kitRel: string) => Buffer }}
 */
export function createConversion(map) {
  const skillNames = map.skillNames ?? {};
  const wording = map.wording ?? [];
  const nameRules = skillNameRules(skillNames);
  for (const rule of wording) {
    if (!rule.from || typeof rule.to !== 'string' || (rule.in && !Array.isArray(rule.in))) throw new Error(`wording: invalid rule ${JSON.stringify(rule)}`);
  }

  function convertPath(rel) {
    let mapped = rel;
    for (const [from, to] of map.pathMap ?? []) {
      if (mapped.startsWith(from)) {
        mapped = to + mapped.slice(from.length);
        break;
      }
    }
    for (const [from, to] of map.pathRename ?? []) mapped = mapped.split(from).join(to);
    const skill = /^skills\/([^/]+)(?=\/|$)/.exec(mapped)?.[1];
    return skill && Object.hasOwn(skillNames, skill) ? `skills/${skillNames[skill]}${mapped.slice(7 + skill.length)}` : mapped;
  }

  function pass(text, kitRel) {
    let out = nameRules.length === 0 ? text : text.split('\n').map((line) => line.includes(KEEP_NAMES) ? line
      : nameRules.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), line)).join('\n');
    for (const [name, replacement] of Object.entries(map.replace ?? {})) out = out.split(`\`${name}\``).join(replacement);
    for (const { from, to, in: roots } of wording) {
      if (!roots || roots.some((root) => kitRel.startsWith(root))) out = out.split(from).join(to);
    }
    return out;
  }

  function convertText(text, kitRel) {
    const out = pass(text, kitRel);
    if (pass(out, kitRel) !== out) throw new Error(`${kitRel}: the conversion is not idempotent; a rule in agentkit-name-map.json matches its own output`);
    return out;
  }

  /** Converts UTF-8 text; binary and legal files pass through untouched. */
  function convertContent(content, kitRel) {
    if (LEGAL_FILE.test(kitRel) || content.includes(0)) return content;
    const text = content.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(content)) return content;
    return Buffer.from(convertText(text, kitRel), 'utf8');
  }

  return { convertPath, convertText, convertContent };
}

/** Regular files below `dir`, as sorted `/`-separated relative paths. */
export function listFiles(dir, skip = () => false) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (skip(rel)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(rel);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}
