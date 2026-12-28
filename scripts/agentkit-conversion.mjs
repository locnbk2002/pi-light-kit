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

/**
 * Addresses: a name inside one belongs to someone else. Recognised by shape: a scheme, or a host (a
 * dotted name that ends in a word, an IPv4 address or localhost) at the start of the token, followed
 * by a path. A relative path has no dotted first folder; `kit-3.5.0/` ends in a number, not a word.
 * The cross-reference guard has the same pattern.
 */
const URL_TEXT = /(?:[a-z][a-z0-9+.-]*:\/\/|(?<![\w.+/$}~-])(?:\/\/)?(?:[\w.-]+@)?(?:(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::(?=[^\s]*\/)|\/))[^\s<>"'`)\]]*/gi;

const PROSE_FILE = /\.(md|mdx|txt)$/i;
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#(?!!)|<!--)/;
const FENCE_LINE = /^\s*(`{3,}|~{3,})/;

/**
 * Renames skills in one line of text. What counts as a reference depends on where the line is:
 * everywhere, forms that only a skill has (a command, a path into a skill, a skill field); in prose
 * and comments also the plain name. A plain or quoted name in code (`spawn('ak-git')`) is a program,
 * a package or a value, and stays. A kept name is not silent: the cross-reference guard lists it.
 */
function skillNameRenamer(skillNames) {
  const names = Object.entries(skillNames);
  if (!names.length) return (line) => line;
  for (const [from, to] of names) {
    if (!/^ak-[a-z0-9-]+$/.test(from) || !/^[a-z0-9][a-z0-9-]*$/.test(to)) throw new Error(`skillNames: invalid entry ${from} -> ${to}`);
  }
  const kitNames = new Map(names.map(([from, to]) => [from.slice(3), to]));
  // The name must be the whole token: `ak-git-dir`, the temp prefix `ak-test-eval-`, the file
  // `ak-git.service` and the schema id `ak-x.report/v2` are other identifiers.
  const name = `ak[-:](?:${[...kitNames.keys()].map(escapeRegExp).join('|')})(?![\\w-]|\\.\\w)`;
  const anyName = new RegExp(name, 'g');
  const rename = (text) => text.replace(anyName, (match) => kitNames.get(match.slice(3)));
  const rule = (source, replace = rename) => [new RegExp(source, 'g'), replace];

  const always = [
    // `/ak-x` as a command, not as a path segment. `/skill:x` is the command Pi registers; a bare
    // `/plan` or `/debug` would reach another command of that name.
    rule(`(?<![\\w.}\\])/-])/${name}(?!/)`, (match) => `/skill:${rename(match.slice(1))}`),
    rule(`(?<=/skill:)${name}`),
    // Paths: below a skills folder, beside another skill, or into a skill's own folders.
    rule(`(?<=(?:\\bskills|\\.\\.)/)${name}`),
    rule(`(?<![\\w.-])${name}(?=/(?:references|scripts|assets|evals|SKILL\\.md)\\b)`),
    rule(`(?<=["']skills["']\\s*[,/]\\s*["'])${name}`),
    // Fields and constants that hold a skill, the workflow lists, "the ak-x skill", the scope of a
    // commit message and the tag that opens a log message.
    rule(`(?<=(?:\\badjacent|skill(?:[_ ]?(?:name|id))?)["']?\\s*[:=]\\s*["'])${name}(?=["'])`),
    rule(`(?<=SKILL(?:_NAME|_ID)?\\s*=\\s*["'])${name}(?=["'])`),
    rule(`^\\s*(?:follows|precedes|requires|related):.*${name}.*$`),
    rule(`(?<![\\w./-])${name}(?=["'\`]?\\s+skills?\\b)`),
    rule(`(?<=\\b[Tt]he )${name}(?=\\s+[a-z])`),
    rule(`(?<=\\b[a-z]+\\()${name}(?=\\)!?:)`),
    rule(`(?<=["'\`]\\[)${name}(?=[\\]\\s])`),
  ];
  const prose = [
    rule(`(?<=(?<!\`)\`)${name}(?=[\`\\s'])`),
    rule(`(?<![\\w./"'=@:\`-])ak[-:][a-z0-9-]+(?:/ak[-:][a-z0-9-]+)*(?![\\w/"=(\`-]|\\.\\w|'(?!s\\b))`),
  ];

  // In prose a code span is code: only a span that starts with the name is a mention.
  const inSpan = (line, offset) => (line.slice(0, offset).split('`').length - 1) % 2 === 1;
  return (line, isProse) => {
    if (!line.includes('ak-') && !line.includes('ak:')) return line;
    let out = line;
    const apply = ([pattern, replace], plain) => {
      const urls = [...out.matchAll(URL_TEXT)].map((match) => [match.index, match.index + match[0].length]);
      const current = out;
      out = out.replace(pattern, (match, ...rest) => {
        const offset = rest.find((value) => typeof value === 'number');
        if (urls.some(([start, end]) => offset >= start && offset < end) || (plain && inSpan(current, offset))) return match;
        return replace(match);
      });
    };
    for (const item of always) apply(item, false);
    if (isProse) {
      apply(prose[0], false);
      apply(prose[1], true);
    }
    return out;
  };
}

/**
 * @param {object} map parsed agentkit-name-map.json
 * @returns {{ convertPath: (rel: string) => string, convertText: (text: string, kitRel: string) => string,
 *   convertContent: (content: Buffer, kitRel: string) => Buffer,
 *   traceLines: (content: Buffer, kitRel: string) => { text: string, raw: string, first: number, last: number }[] }}
 */
export function createConversion(map) {
  const skillNames = map.skillNames ?? {};
  const wording = map.wording ?? [];
  const renameSkills = skillNameRenamer(skillNames);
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

  // `ak:x` and `ak-x` are upstream's own two spellings of one skill.
  const spelling = (line) => line.replace(/\bak:(?=[a-z])/g, 'ak-');

  /** The lines of a text as parts: `raw` is what upstream wrote, `text` what the kit says. */
  function renameParts(text, kitRel) {
    const proseFile = PROSE_FILE.test(kitRel);
    let fence = null;
    return text.split('\n').map((line) => {
      let isProse = proseFile ? fence === null : COMMENT_LINE.test(line);
      const mark = proseFile ? FENCE_LINE.exec(line)?.[1] : null;
      if (mark && fence === null) {
        fence = mark;
        isProse = false;
      } else if (mark && mark.startsWith(fence)) fence = null;
      // Shell comments keep their mentions inside a fence.
      if (fence !== null && !mark && COMMENT_LINE.test(line)) isProse = true;
      if (line.includes(KEEP_NAMES)) return { raw: line, text: line };
      const renamed = renameSkills(line, isProse);
      // The other spelling counts as the same source only where both become the same kit text.
      const spelled = spelling(line);
      return { raw: spelled !== line && renameSkills(spelled, isProse) === renamed ? spelled : line, text: renamed };
    });
  }

  /** Replaces a phrase in the parts of a text. A phrase over several lines joins the parts it covers. */
  function replacePhrase(parts, from, to) {
    const whole = parts.map((part) => part.text).join('\n');
    const ends = new Map(); // start offset -> end offset
    for (let at = whole.indexOf(from); at >= 0; at = whole.indexOf(from, at + from.length)) ends.set(at, at + from.length);
    if (!ends.size) return parts;
    const groups = [];
    let start = 0;
    let coveredTo = -1;
    for (const part of parts) {
      // The line break before this part is at start - 1; a phrase that covers it joins the two.
      if (groups.length && start <= coveredTo) groups.at(-1).push(part);
      else groups.push([part]);
      const next = start + part.text.length + 1;
      for (const [at, end] of ends) if (at >= start && at < next) coveredTo = end;
      start = next;
    }
    return groups.map((group) => ({
      raw: group.map((part) => part.raw).join('\n'),
      text: group.map((part) => part.text).join('\n').split(from).join(to),
    }));
  }

  function convertParts(text, kitRel) {
    let parts = renameParts(text, kitRel);
    for (const [name, replacement] of Object.entries(map.replace ?? {})) parts = replacePhrase(parts, `\`${name}\``, replacement);
    for (const { from, to, in: roots } of wording) {
      if (!roots || roots.some((root) => kitRel.startsWith(root))) parts = replacePhrase(parts, from, to);
    }
    return parts;
  }

  const pass = (text, kitRel) => convertParts(text, kitRel).map((part) => part.text).join('\n');

  function convertText(text, kitRel) {
    const out = pass(text, kitRel);
    if (pass(out, kitRel) !== out) throw new Error(`${kitRel}: the conversion is not idempotent; a rule in agentkit-name-map.json matches its own output`);
    return out;
  }

  /** The text of a file the conversion applies to, or null: binary, other encodings and legal files. */
  function convertible(content, kitRel) {
    if (LEGAL_FILE.test(kitRel) || content.includes(0)) return null;
    const text = content.toString('utf8');
    return Buffer.from(text, 'utf8').equals(content) ? text : null;
  }

  /** Converts UTF-8 text; binary and legal files pass through untouched. */
  function convertContent(content, kitRel) {
    const text = convertible(content, kitRel);
    return text === null ? content : Buffer.from(convertText(text, kitRel), 'utf8');
  }

  /**
   * The lines of convertContent with their origin: { text, raw, first, last }, where `raw` is the
   * upstream text a line came from and `first` to `last` are its upstream line numbers.
   */
  function traceLines(content, kitRel) {
    const text = convertible(content, kitRel);
    const parts = text === null ? content.toString('utf8').split('\n').map((line) => ({ raw: line, text: line })) : convertParts(text, kitRel);
    let next = 1;
    return parts.flatMap((part) => {
      const first = next;
      next += part.raw.split('\n').length;
      return part.text.split('\n').map((line) => ({ text: line, raw: part.raw, first, last: next - 1 }));
    });
  }

  return { convertPath, convertText, convertContent, traceLines };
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
