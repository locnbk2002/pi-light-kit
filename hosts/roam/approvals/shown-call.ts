// A call as a person is shown it. Pure.
//
// The text comes from the agent and may be made to deceive: characters that a page draws as nothing or that reorder
// the text around them are written out, so what is shown is what would run. A text too long for the card loses its
// middle only where that hides no action: in the content of a file. Everything else is shown whole or not asked at all.

import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { REASON_MAX, REASONS_MAX, type ShownCall, TEXT_MAX } from './contract.ts';

/** Longer than any system allows. */
const PATH_MAX = 4_096;

type Given = {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Where the four tools' file is, in full. */
  readonly path?: string;
  readonly location: Location | undefined;
  readonly reasons: readonly string[];
  readonly risks: readonly string[];
};

/** The call for the card, or why nobody can be asked about it. */
export function shownCall({ tool, arguments: args, path, location, reasons, risks }: Given): ShownCall | { readonly tooLong: string } {
  const { kind, text, mayCut } = textOf(tool, args);
  if (path !== undefined && visible(path).length > PATH_MAX) return { tooLong: 'the name of its file is too long to show' };
  const shown = visible(text);
  if (shown.length > TEXT_MAX && !mayCut) {
    return { tooLong: `it is ${text.length.toLocaleString('en')} characters long, more than a person can check` };
  }
  const omitted = Math.max(0, shown.length - TEXT_MAX);
  const half = TEXT_MAX / 2;
  return {
    tool, kind,
    ...(path === undefined ? {} : { path: visible(path) }),
    text: omitted === 0 ? shown : `${shown.slice(0, half)}\n[… ${omitted.toLocaleString('en')} characters left out …]\n${shown.slice(-half)}`,
    characters: text.length,
    lines: text === '' ? 0 : text.split('\n').length,
    omitted,
    ...(location === undefined ? {} : { folder: cut(visible(location.folder), 5_000), machine: String(location.machine) }),
    reasons: reasons.slice(0, REASONS_MAX).map((reason) => cut(visible(reason), REASON_MAX)),
    risks: risks.slice(0, 20).map((risk) => cut(risk, 100)),
  };
}

function textOf(tool: string, args: Readonly<Record<string, unknown>>): { kind: ShownCall['kind']; text: string; mayCut: boolean } {
  switch (tool) {
    case 'bash': {
      const { command, ...rest } = args;
      const more = Object.keys(rest).length === 0 ? '' : `\n# ${JSON.stringify(rest)}`;
      return { kind: 'command', text: `${String(command)}${more}`, mayCut: false };
    }
    case 'read': {
      const { path: _path, ...rest } = args;
      return { kind: 'file', text: Object.keys(rest).length === 0 ? '' : JSON.stringify(rest), mayCut: false };
    }
    // Line ends of Windows files are no trick in a text that only goes into a file.
    case 'write': return { kind: 'file', text: String(args.content ?? '').replaceAll('\r\n', '\n'), mayCut: true };
    case 'edit': return { kind: 'file', text: editsText(args.edits), mayCut: true };
    default: return { kind: 'tool', text: JSON.stringify(args, null, 2), mayCut: false };
  }
}

function editsText(edits: unknown): string {
  if (!Array.isArray(edits)) return JSON.stringify(edits, null, 2) ?? '';
  const marked = (sign: string, text: unknown) => String(text).split('\n').map((line) => `${sign} ${line}`).join('\n');
  return edits.map((edit: { oldText?: unknown; newText?: unknown }) => `${marked('-', edit?.oldText)}\n${marked('+', edit?.newText)}`).join('\n\n');
}

/** Control characters but tab and line end, and every character that shows nothing or turns the direction of text. */
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202F\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB]|[\u{E0000}-\u{E0FFF}]|[\u{1D173}-\u{1D17A}]|\p{Cs}/gu;

/** `text` with characters that hide written out, for example `\u{202e}`. */
export const visible = (text: string): string =>
  text.replace(HIDDEN, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);

export const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 2)} …`);
