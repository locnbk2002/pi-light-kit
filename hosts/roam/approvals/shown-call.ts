// A call as a person is shown it. Pure.
//
// The text comes from the agent and may be made to deceive: characters that a page draws as nothing or that reorder the
// text around them are written out, and what is written out cannot be mistaken for text that says the same. A card
// shows a call whole or not at all: nobody is asked about one that is too long to check.

import type { Location } from '@earendil-works/pi-roam/v1/harness';
import type { Identified } from '../guards/identify.ts';
import type { NamedPlugin } from '../guards/plugin-code.ts';
import { type Cover, offersSession, PLUGINS_MAX, REASON_MAX, REASONS_MAX, type ShownCall, TEXT_MAX } from './contract.ts';
import { cardDigest } from './digest.ts';

type Given = {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Where the four tools' file is, in full. */
  readonly path?: string;
  /** Where that leads, links followed. */
  readonly target?: string;
  readonly location: Location | undefined;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
  readonly things?: readonly Identified[];
  readonly plugins?: readonly NamedPlugin[];
  readonly cover?: Cover | undefined;
};

/** The call for the card, or why nobody can be asked about it. */
export function shownCall({ tool, arguments: args, path, target, location, reasons, risks, things = [], plugins = [], cover }: Given): ShownCall | { readonly tooLong: string } {
  const { kind, text, options } = partsOf(tool, args);
  const shown = {
    tool: visibleLine(tool),
    kind,
    ...(path === undefined ? {} : { path: visibleLine(path) }),
    ...(target === undefined || target === path ? {} : { target: visibleLine(target) }),
    options: options.map(([name, value]) => ({ name: visibleLine(name), value: visibleLine(value) })),
    text: visible(text),
    things: things.map(({ id, kind, name }) => ({ id: visibleLine(id), kind: visibleLine(kind), name: visibleLine(name) })),
    plugins: plugins.map(({ name, where, says, unfixed }) => ({ name: visibleLine(name), where: visibleLine(where), says: visibleLine(says), unfixed })),
    ...(location === undefined ? {} : { folder: visibleLine(location.folder), machine: String(location.machine) }),
  };
  const lengths = [shown.path, shown.target, shown.folder, shown.text, ...shown.options.flatMap(({ name, value }) => [name, value]),
    ...shown.things.map(({ name }) => name), ...shown.plugins.flatMap(({ name, where, says }) => [name, where, says])];
  const length = lengths.reduce((sum, each) => sum + (each?.length ?? 0), 0);
  if (plugins.length > PLUGINS_MAX) return { tooLong: `it would run the code of ${plugins.length} plugins, more than the ${PLUGINS_MAX} a person can check` };
  if (length > TEXT_MAX || options.length > 100) {
    return { tooLong: `it is ${length.toLocaleString('en')} characters long, more than the ${TEXT_MAX.toLocaleString('en')} a person can check` };
  }
  const why = reasons.slice(0, REASONS_MAX).map((reason) => cut(visibleLine(reason), REASON_MAX));
  // Only what the person can read in full may count for later calls.
  const whole = why.length === reasons.length && why.every((reason, index) => reason === reasons[index]);
  const offered = cover !== undefined && offersSession({ cover, risks, kind }) && whole && visibleLine(cover.files?.folder ?? '') === (cover.files?.folder ?? '');
  const card = {
    ...shown,
    characters: text.length,
    lines: text === '' ? 0 : text.split('\n').length,
    reasons: why,
    risks: risks.slice(0, 20).map((risk) => cut(risk, 100)),
    ...(offered ? { cover } : {}),
  };
  return { ...card, digest: cardDigest(card) };
}

type Parts = { readonly kind: ShownCall['kind']; readonly text: string; readonly options: readonly (readonly [string, string])[] };

function partsOf(tool: string, args: Readonly<Record<string, unknown>>): Parts {
  const { path: _path, ...rest } = args;
  const others = (given: Readonly<Record<string, unknown>>) =>
    Object.entries(given).filter(([, value]) => value !== undefined).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)] as const);
  switch (tool) {
    case 'bash': {
      const { command, ...options } = args;
      return { kind: 'command', text: String(command), options: others(options) };
    }
    case 'read': return { kind: 'file', text: '', options: others(rest) };
    case 'write': {
      const { content = '', ...options } = rest;
      const text = String(content);
      // Line ends of Windows are no trick in a text that only goes into a file: said once instead of in every line.
      const plain = text.replaceAll('\r\n', '\n');
      const windows = plain !== text && plain.replaceAll('\n', '\r\n') === text;
      return { kind: 'file', text: windows ? plain : text, options: [...others(options), ...(windows ? [['line ends', 'Windows (CR LF)'] as const] : [])] };
    }
    case 'edit': {
      const { edits, ...options } = rest;
      return { kind: 'file', text: editsText(edits), options: others(options) };
    }
    default: return { kind: 'tool', text: JSON.stringify(args, null, 2), options: [] };
  }
}

/** Each edit's old lines with `-` in front and its new ones with `+`. Anything that is no plain list of edits as JSON. */
function editsText(edits: unknown): string {
  const plain = (edit: unknown): edit is { oldText: string; newText: string } => {
    const { oldText, newText, ...more } = (edit ?? {}) as Record<string, unknown>;
    return typeof oldText === 'string' && typeof newText === 'string' && Object.keys(more).length === 0;
  };
  if (!Array.isArray(edits) || !edits.every(plain)) return JSON.stringify(edits, null, 2) ?? '';
  const marked = (sign: string, text: string) => text.split('\n').map((line) => `${sign} ${line}`).join('\n');
  return edits.map(({ oldText, newText }) => `${marked('-', oldText)}\n${marked('+', newText)}`).join('\n\n');
}

/** Control characters but tab and line end, and every character that shows nothing or turns the direction of text. */
const HIDDEN = String.raw`[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202F\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{E0000}-\u{E0FFF}\u{1D173}-\u{1D17A}\p{Cs}]`;
const writer = (hidden: string) => {
  const found = new RegExp(String.raw`(\\*)(${hidden}|(?<=\\)(?=u\{))`, 'gu');
  return (text: string): string => text.replace(found, (_all, slashes: string, character: string) =>
    slashes + slashes + (character === '' ? '' : `\\u{${character.codePointAt(0)!.toString(16)}}`));
};

/**
 * `text` with characters that hide written out, for example `\u{202e}`. Where the text itself has backslashes before
 * such a place, they are doubled: an odd number of them stands before a character that was written out, an even number
 * before text that only looks like one.
 */
export const visible = writer(HIDDEN);

/** The same for what is shown on one line, such as a path: line ends and tabs too. */
export const visibleLine = writer(String.raw`(?:${HIDDEN}|[\n\t])`);

export const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 2)} …`);
