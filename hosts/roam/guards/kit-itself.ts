// Which calls would switch off, remove or replace the kit as a plugin. Nobody's approval lets an agent do that: a person
// does it. The kit's folder, its settings and the device policy are in roam-settings.ts.

import { readFile } from 'node:fs/promises';
import type { JsonObject } from '@earendil-works/pi-roam/v1';

/** What to do instead of a call about the guards. */
export const ONLY_A_PERSON = 'Nobody can allow an agent to do that: a person does it. Say what you would change and why, and do not try another way';

const NAME = 'locbt.kit';
/** The kit's name in Pi Roam, or a source it comes from: a folder, a repository or a package of that name. */
const KIT = /(?<![\w.-])locbt\.kit(?![\w-])|(?:^|[\s/:@"'])pi-light-kit(?:\.git)?(?=$|[\s/@#"',])/i;

/** Whether `text` names the kit, whose folder is `kit`. */
export const namesKit = (text: string, kit: string): boolean => KIT.test(text) || text.includes(kit);

/** The tools that switch, install, replace or remove plugins. */
const TOOLS: ReadonlySet<string> = new Set(['install', 'new', 'update', 'retry', 'remove', 'switch'].map((verb) => `pi__control__plugins__${verb}`));
/** The same for the `pi-roam` command. */
const VERBS: ReadonlySet<string> = new Set(['install', 'new', 'update', 'retry', 'remove', 'off']);

/** What the check has to know of the kit: its folder, the plugins it needs, and whether Pi Roam itself updates it. */
export type Kit = { readonly folder: string; readonly requires: readonly string[]; readonly updatedByPi: boolean };

/** Whether a call of `tool` with `args` would switch off, remove or replace the kit. */
export async function toolChangesKit(tool: string, args: JsonObject, kit: Kit): Promise<boolean> {
  if (!TOOLS.has(tool)) return false;
  if (textsIn(args).some((text) => namesKit(text, kit.folder))) return true;
  // Without a source it updates every one.
  if (tool.endsWith('__update')) return args.source === undefined && kit.updatedByPi;
  if (tool.endsWith('__switch')) return args.on === false && Array.isArray(args.plugins) && args.plugins.some((name) => kit.requires.includes(String(name)));
  return tool.endsWith('__install') && typeof args.source === 'string' && (await nameOfPluginIn(args.source)) === NAME;
}

/**
 * Whether `words`, which name the `pi-roam` command, would run plugin code. A command says too little of it for a person
 * to decide on; the plugin tools' questions name the code.
 */
export const commandRunsPlugins = (words: readonly string[]): boolean =>
  words.some((word) => (words.includes('plugin') ? RUNS_PLUGIN : RUNS_ALL).has(word));
const RUNS_PLUGIN: ReadonlySet<string> = new Set(['install', 'new', 'update', 'retry', 'on']);
const RUNS_ALL: ReadonlySet<string> = new Set(['apply', 'restart', 'start', 'server']);

/** Whether they would switch off, remove or replace the kit, or may, because the shell puts in the verb. */
export const commandChangesKit = (words: readonly string[], { folder, requires }: Pick<Kit, 'folder' | 'requires'>): boolean =>
  words.some((word) => VERBS.has(word) || /[$\uFFFF]/.test(word)) && words.some((word) => namesKit(word, folder) || (requires.includes(word) && words.includes('off')));

/** The name in the manifest of a plugin that is a folder of this machine; `undefined` for any other source. */
async function nameOfPluginIn(source: string): Promise<unknown> {
  try {
    return (JSON.parse(await readFile(`${source.replace(/^dir:/, '')}/plugin.json`, 'utf8')) as { name?: unknown }).name;
  } catch {
    return undefined;
  }
}

/** Every text in `value`, the names of its fields left out. */
export function textsIn(value: unknown): readonly string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsIn) : [];
}
