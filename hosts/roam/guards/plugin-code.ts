// Which plugin code a call of a plugin tool would run, so that the question can name it, and a digest of that code, so
// that a yes holds for nothing else. Files are told apart by their size and their times, not by their content: also a
// folder with thousands of packages is looked through in a moment.
//
// Two rules follow from how Pi Roam brings code to run. An apply or a restart looks for plugins anew, so the digest holds
// everything in the folders where it looks, also plugins that are off and folders that are none yet. And any change of a
// plugin also finishes what earlier ones left undone, even removing or switching off another one. So while something is
// left, only an apply may run, whose question names it.

import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context, JsonObject, SessionId } from '@earendil-works/pi-roam/v1';
import { chord } from '@earendil-works/pi-roam/v1/worker';
import { FileTrees } from './file-trees.ts';
import { type PluginList, PluginLists } from './plugin-list.ts';

/** A plugin or source in a question. */
export type NamedPlugin = {
  readonly name: string;
  /** Its folder or source. */
  readonly where: string;
  /** Which files changed, which revision runs, or what else there is to know. */
  readonly says: string;
  /** Whether Pi Roam chooses only while it runs which version that is, so that a yes holds for none in particular. */
  readonly unfixed: boolean;
};

/** The plugin code a call would run. */
export type CodeToRun = {
  /** In words for a person: each plugin with its folder or source. `undefined`: it runs none, as long as this holds. */
  readonly what: string | undefined;
  /** The same, one by one. */
  readonly plugins: readonly NamedPlugin[];
  /** Changes with every plugin, file and revision that counts. */
  readonly digest: string;
};

/** Reads which plugins there are, and what the source `source` stands for. */
export type ReadPluginList = (source: string | undefined, context: Context) => Promise<PluginList>;

/** Asks Pi Roam's server, for the agents of `session`. */
export const readPluginList = (session: string): ReadPluginList => (source, context) =>
  chord(async (ctx) => (await ctx.get(PluginLists, { session: session as SessionId })).read(source === undefined ? {} : { source }, ctx), context);

/** Asks Pi Roam's server when it started. */
export const readServerStart = (session: string) => (context: Context): Promise<number> =>
  chord(async (ctx) => (await ctx.get(PluginLists, { session: session as SessionId })).started({}, ctx), context);

const TOOLS = 'pi__control__plugins__';
/** The tools that change plugins, and so also finish what earlier changes left undone. */
const CHANGES: ReadonlySet<string> = new Set(['apply', 'restart', 'switch', 'install', 'retry', 'update', 'new', 'remove']);
/** How many files one digest is made of at most, all folders together, and how many changed ones of a plugin a question names. */
const MAX_FILES = 200_000;
const MAX_NAMED = 8;
/** How much of a plugin is searched for what it reads while it runs. */
const MAX_SEARCHED = 2_000;

/** One plugin or source whose code would run. */
type Part = { readonly name: string; readonly where: string; readonly stamp: string; readonly says?: string; readonly unfixed?: boolean };

/**
 * What a call of `tool` with `args` would run; `undefined` when it changes no plugin, `refused` when it may not run now.
 * `folders`: the folders in which each folder is a plugin. Rejects when a folder cannot be read or there is too much.
 */
export async function codeToRun(
  tool: string, args: JsonObject, folders: readonly string[], home: string, read: ReadPluginList, context: Context, maxFiles = MAX_FILES,
): Promise<CodeToRun | { readonly refused: string } | undefined> {
  const verb = tool.startsWith(TOOLS) ? tool.slice(TOOLS.length) : '';
  if (!CHANGES.has(verb)) return undefined;
  const source = typeof args.source === 'string' ? args.source : undefined;
  const list = await read(source, context);
  if (verb !== 'apply' && list.owed.length > 0) {
    const names = list.owed.map(({ name }) => name).join(', ');
    return { refused: `Pi Roam has not finished an earlier change of ${names}, and this call would finish it too. Run apply first, which asks a person about that code` };
  }
  const trees = new FileTrees(context, maxFiles);
  switch (verb) {
    case 'apply':
    case 'restart':
      return codeOf([...(await everything(list, folders, trees)), ...(verb === 'restart' ? waiting(list) : [])], 'nothing that Pi Roam or the files\' times show as changed');
    case 'switch':
      return args.on === true ? codeOf(await named(args.plugins, list, trees)) : NOTHING;
    case 'install':
      return codeOf([await fromSource(list.asked, source, trees), ...(await named(args.turnOn ?? [], list, trees))]);
    case 'retry':
      return codeOf([await fromSource(list.sources.find((one) => one.source === source) ?? null, source, trees)]);
    case 'update': {
      // Folders are not updated. Pi Roam chooses the revision only while it updates, whatever it said before.
      const listed = list.sources.filter((one) => one.folder === null && (source === undefined || one.source === source));
      return codeOf(await Promise.all(listed.map((one) => fromSource({ ...one, revision: null }, source, trees))), 'no source that can be updated');
    }
    case 'new': {
      const folder = String(args.folder).replace(/^~(?=\/|$)/, () => home);
      return codeOf([{ name: String(args.name), where: folder, stamp: (await trees.tree(folder)).stamp, says: "new, from Pi Roam's own template" }]);
    }
    default:
      return NOTHING;
  }
}

/**
 * Removing a source or switching a plugin off runs nothing by itself. It is still looked at again directly before it runs:
 * an earlier change may have been left undone by then.
 */
const NOTHING: CodeToRun = { what: undefined, plugins: [], digest: createHash('sha256').digest('hex') };

function codeOf(parts: readonly Part[], otherwise = 'nothing'): CodeToRun {
  const plugins = parts.flatMap(({ name, where, says, unfixed = false }) => (says === undefined ? [] : [{ name, where, says, unfixed }]));
  const said = plugins.map(({ name, where, says }) => `${name} (${where}; ${says})`);
  const digest = createHash('sha256').update(JSON.stringify(parts.map(({ name, where, stamp }) => [name, where, stamp]).sort())).digest('hex');
  return { what: said.length === 0 ? otherwise : said.join(' and '), plugins, digest };
}

const UNFINISHED = 'left over from an earlier change that did not finish';

/** All code an apply or a restart may load; only what changed, is new or was left undone is named. */
async function everything(list: PluginList, folders: readonly string[], trees: FileTrees): Promise<readonly Part[]> {
  const { base, own, since } = list;
  const plugins = list.plugins.filter(({ shipped }) => !shipped);
  const real = (paths: readonly string[]) => Promise.all(paths.map((path) => trees.real(path)));
  const sources = new Set(await real(list.sources.flatMap(({ folder }) => folder ?? [])));
  const roots = [...new Set([...sources, ...(await real([...folders, ...list.roots]))])];
  const names = new Set(plugins.map(({ name }) => name));
  const places = new Set(await real(plugins.map(({ folder }) => folder)));
  const dirs = new Set(await real(plugins.map(({ dir }) => dir)));
  const runningIn = new Set(await real(plugins.filter(({ on }) => on).map(({ folder }) => folder)));
  const left = await Promise.all(list.owed.map(async (one) => ({ ...one, at: one.folder === null ? undefined : await trees.real(one.folder) })));
  const repositories = await Promise.all(roots.map(async (root) => (sources.has(root) ? [root] : trees.repositories(root))));
  const found = new Set((await Promise.all(repositories.flat().map((folder) => trees.pluginsIn(folder)))).flat());

  const listed = async ({ name, folder, dir, on, offByDefault, changed }: PluginList['plugins'][number]): Promise<Part> => {
    const where = await trees.real(folder);
    const { stamp, fresh } = await trees.tree(folder, since);
    const isLeft = left.some((one) => one.name === name || one.at === where);
    const isChanged = changed || fresh.length > 0;
    // The list has the names and switches of Pi Roam's last look; its next one reads the manifests as they are now.
    const manifest = await manifestIn(dir);
    const nowNamed = manifest?.name ?? name;
    const isRenamed = nowNamed !== name;
    const starts = !on && manifest !== undefined && (isRenamed || (offByDefault && manifest.default !== 'off'));
    const says = [...(isLeft ? [UNFINISHED] : []), ...(isRenamed ? [`until now ${name}`] : []), ...(on ? [] : [starts ? 'switched off until now' : 'switched off']), ...(isChanged ? [changedFiles(fresh)] : [])].join(', ');
    // The plugins of one repository share its folder: one that is off is named only where none of them runs.
    const counts = isLeft || isRenamed || starts || (isChanged && (on || !runningIn.has(where)));
    return { name: nowNamed, where, stamp: `${stamp} ${on} ${isLeft}`, ...(counts ? { says } : {}) };
  };
  /** Left undone, and with no plugin on the list yet, or none any more. */
  const unlisted = left.filter(({ name, at }) => !names.has(name) && !(at !== undefined && places.has(at)));
  const leftOver = async ({ name, at, on }: (typeof left)[number]): Promise<Part> =>
    ({ name, where: at ?? 'not on the list of plugins', stamp: `${at === undefined ? '' : (await trees.tree(at)).stamp} ${on}`, says: UNFINISHED });
  const added = async (dir: string): Promise<Part> => {
    const { stamp, fresh } = await trees.tree(dir, since);
    const manifest = (await manifestIn(dir))?.name;
    return { name: manifest ?? dir.replace(/^.*\//, ''), where: dir, stamp, ...(manifest !== undefined || fresh.length > 0 ? { says: 'new' } : {}) };
  };
  /** Everything where Pi Roam looks for plugins, whether it is one or not. */
  const whole = async (root: string): Promise<Part> => ({ name: '', where: root, stamp: (await trees.tree(root)).stamp });
  const itself = async (): Promise<Part> => {
    const { stamp, fresh } = await trees.tree(own, since, ['node_modules']);
    const files = [...new Set([...base, ...fresh])];
    const isChanged = files.length > 0 || list.plugins.some(({ shipped, changed }) => shipped && changed);
    return { name: "Pi Roam's own code", where: own, stamp, ...(isChanged ? { says: changedFiles(files) } : {}) };
  };
  return Promise.all([
    ...plugins.map(listed), ...unlisted.map(leftOver), ...[...found].filter((dir) => !dirs.has(dir)).map(added), ...roots.map(whole), itself(),
  ]);
}

/** The packages and repositories that are not installed as they are listed: Pi Roam tries again when it starts. */
const waiting = ({ sources }: PluginList): readonly Part[] =>
  sources.filter(({ folder, waits }) => waits && folder === null).map(({ source, label, revision }) =>
    ({ name: source, where: label, stamp: revision ?? 'not fixed', says: `not installed yet, which Pi Roam tries again; ${revisionWords(revision)}`, unfixed: revision === null }));

const changedFiles = (files: readonly string[]) =>
  files.length === 0 ? 'changed' : `changed: ${files.slice(0, MAX_NAMED).join(', ')}${files.length > MAX_NAMED ? ` and ${files.length - MAX_NAMED} more` : ''}`;

/** The plugins with these names, as they are on the disk now. */
const named = (names: unknown, { plugins, since }: PluginList, trees: FileTrees): Promise<readonly Part[]> =>
  Promise.all((Array.isArray(names) ? names.map(String) : []).flatMap((name) => {
    const found = plugins.filter((plugin) => plugin.name === name);
    if (found.length === 0) return [Promise.resolve({ name, where: 'not known to Pi Roam', stamp: '', says: 'nothing to run' })];
    return found.map(async ({ folder, changed }): Promise<Part> => {
      const { stamp, fresh } = await trees.tree(folder, since);
      return { name, where: await trees.real(folder), stamp, says: changed || fresh.length > 0 ? changedFiles(fresh) : 'as it is on the disk now' };
    });
  }));

async function fromSource(source: PluginList['asked'], text: string | undefined, trees: FileTrees): Promise<Part> {
  if (source === null) return { name: text ?? 'no source', where: 'not a source Pi Roam knows', stamp: '', says: 'nothing to run' };
  const { label, folder, revision } = source;
  if (folder === null) return { name: source.source, where: label, stamp: revision ?? 'not fixed', says: revisionWords(revision), unfixed: revision === null };
  const names = (await Promise.all((await trees.pluginsIn(folder)).map(manifestIn))).flatMap((manifest) => manifest?.name ?? []);
  return { name: names.length === 0 ? label : names.join(', '), where: folder, stamp: (await trees.tree(folder)).stamp, says: 'as it is on the disk now' };
}

const revisionWords = (revision: string | null) => (revision === null
  ? 'its revision is not fixed: Pi Roam takes what is there when it runs'
  : `exactly ${revision}; the packages it depends on are fetched when it runs`);

/** What the manifest of the plugin in `folder` says now; `undefined` when it has none with a name. */
async function manifestIn(folder: string): Promise<{ readonly name: string; readonly default: unknown } | undefined> {
  try {
    const { name, default: byDefault } = JSON.parse(await readFile(join(folder, 'plugin.json'), 'utf8')) as { name?: unknown; default?: unknown };
    return typeof name === 'string' ? { name, default: byDefault } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the plugin in `folder` reads from the disk while it runs, instead of having it in its built code: any of its
 * files, only installed packages it does not bundle, or nothing. Which file is up to its code, so this is all that can
 * be told. In doubt it is any.
 */
export async function readsWhileRunning(folder: string, context: Context): Promise<'any file' | 'packages' | undefined> {
  let packages = false;
  let searched = 0;
  const search = async (at: string): Promise<boolean> => {
    context.abortSignal?.throwIfAborted();
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const path = `${at}/${entry.name}`;
      if (entry.isDirectory()) {
        if (await search(path)) return true;
      } else if (entry.name === 'package.json' || /\.[cm]?[jt]sx?$/.test(entry.name)) {
        if (++searched > MAX_SEARCHED) return true;
        const text = await readFile(path, 'utf8').catch(() => '');
        if (entry.name === 'package.json') packages ||= /"external"\s*:\s*\[\s*"/.test(text);
        else if (text.includes('pluginFile')) return true;
      }
    }
    return false;
  };
  try {
    return (await search(await realpath(folder).catch(() => folder))) ? 'any file' : packages ? 'packages' : undefined;
  } catch {
    context.abortSignal?.throwIfAborted();
    return 'any file';
  }
}
