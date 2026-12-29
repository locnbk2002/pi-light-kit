// What a `write` or `edit` would change in a `pi.json`. Pi Roam applies that file as soon as it changes, and it can say
// which plugins run: so the text the file would have is compared with the one it has, both read as Pi Roam reads them.
// Which plugins run changes by the plugin tools alone, whose questions name the code.

import { isDeepStrictEqual } from 'node:util';
import type { JsonObject } from '@earendil-works/pi-roam/v1';
import { namesKit } from './kit-itself.ts';

type Fields = Readonly<Record<string, unknown>>;

const PLUGIN_TOOLS = 'Use the plugin tools, which ask a person: pi__control__plugins__switch, pi__control__plugins__install or '
  + 'pi__control__plugins__remove. What this file sets already, a person changes in it';

/** What a change to the file `path`, now with the text `before`, does: the settings it changes, or why it may not be. */
export function piJsonChange(path: string, before: string, after: string | undefined, kit: string):
  { readonly what: string; readonly refused?: 'person' | string } {
  const [old, next] = [readPiJson(before), after === undefined ? undefined : readPiJson(after)];
  if (old === undefined) return { what: `writes ${path}, which Pi Roam cannot read now, so nobody can tell what would change`, refused: 'A person repairs it' };
  if (next === undefined) {
    return { what: `would leave ${path} in a form that Pi Roam cannot read, or that cannot be told beforehand`, refused: 'Give the exact old text, and leave a valid file' };
  }
  const changes = changesBetween(old, next);
  const keys = changes.map(({ names }) => names.join('.')).join(', ');
  if (namesKit(JSON.stringify(changes), kit)) {
    return { what: `changes ${keys} in ${path}, which decides on the guards of pi-light-kit`, refused: 'person' };
  }
  if (changes.some(({ names: [first, second] }) => first === 'plugins' && second !== 'updateChecks')) {
    return { what: `changes ${keys} in ${path}, which decides which plugins run`, refused: PLUGIN_TOOLS };
  }
  return { what: keys === '' ? `writes ${path} without changing a setting` : `changes ${keys} in ${path}, which Pi Roam applies at once` };
}

/** The text a call leaves in a file with the text `before`; `undefined` when only the tool itself could tell. */
export function textAfter(tool: 'write' | 'edit', args: JsonObject, before: string): string | undefined {
  if (tool === 'write') return typeof args.content === 'string' ? args.content : undefined;
  if (!Array.isArray(args.edits) || args.edits.length === 0) return undefined;
  const text = withoutReturns(before);
  const places: { readonly at: number; readonly end: number; readonly newText: string }[] = [];
  for (const edit of args.edits as readonly unknown[]) {
    const { oldText, newText } = (edit ?? {}) as Fields;
    if (typeof oldText !== 'string' || typeof newText !== 'string' || oldText === '') return undefined;
    const old = withoutReturns(oldText);
    const at = text.indexOf(old);
    // The tool also finds a text that is only similar; which one is not worth guessing here.
    if (at < 0 || text.includes(old, at + 1)) return undefined;
    places.push({ at, end: at + old.length, newText: withoutReturns(newText) });
  }
  places.sort((a, b) => a.at - b.at);
  if (places.some(({ at }, index) => index > 0 && at < places[index - 1]!.end)) return undefined;
  return places.reduceRight((all, { at, end, newText }) => all.slice(0, at) + newText + all.slice(end), text);
}

const withoutReturns = (text: string) => text.replace(/\r\n?/g, '\n');

/**
 * `text` as Pi Roam reads it: with `//` comments and commas before a closing bracket, the last of two equal keys, and an
 * empty file as one without settings. `undefined` for a text it refuses: it then goes on with what it read before.
 */
export function readPiJson(text: string): Fields | undefined {
  const bare = text.replace(/^\uFEFF/, '');
  if (bare.trim() === '') return {};
  const blank = (part: string) => (part.startsWith('"') ? part : ' ');
  let value: unknown;
  try {
    value = JSON.parse(bare.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, blank).replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, blank));
  } catch {
    return undefined;
  }
  return isWhole(value) ? value : undefined;
}

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isOptional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const isTexts = (value: unknown) => Array.isArray(value) && value.every((one) => typeof one === 'string');

/** Whether `value` has the form Pi Roam asks of the settings it knows. */
function isWhole(value: unknown): value is Fields {
  if (!isFields(value)) return false;
  const { port, host, plugins, kinds } = value;
  return isOptional(port, (one) => Number.isInteger(one) && Number(one) >= 1 && Number(one) <= 65_535)
    && isOptional(host, (one) => one === '127.0.0.1' || one === '0.0.0.0')
    && isOptional(plugins, (one) => isFields(one) && [one.sources, one.off, one.on].every((list) => isOptional(list, isTexts))
      && isOptional(one.updateChecks, (check) => typeof check === 'boolean'))
    && isOptional(kinds, (all) => isFields(all) && Object.values(all).every((one) =>
      isFields(one) && isOptional(one.value, isFields) && isOptional(one.lock, (lock) => typeof lock === 'boolean')));
}

type Change = { readonly names: readonly string[]; readonly values: readonly unknown[] };

/** The settings that differ, each by its name down to the third level. */
function changesBetween(old: Fields, next: Fields, above: readonly string[] = []): readonly Change[] {
  return [...new Set([...Object.keys(old), ...Object.keys(next)])].flatMap((name): readonly Change[] => {
    const [one, two] = [Object.hasOwn(old, name) ? old[name] : undefined, Object.hasOwn(next, name) ? next[name] : undefined];
    const names = [...above, name];
    // One that is missing says as much as an empty one.
    if (names.length < 3 && [one, two].every((value) => value === undefined || isFields(value))) return changesBetween((one ?? {}) as Fields, (two ?? {}) as Fields, names);
    return isDeepStrictEqual(one, two) ? [] : [{ names, values: [one, two] }];
  });
}
