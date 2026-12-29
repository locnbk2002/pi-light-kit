// Which plugin code a call of a plugin tool would run, so that the question can name it, and a digest of that code, so
// that a yes holds for nothing else. Files are told apart by their size and their times, not by their content: also a
// folder with thousands of packages is looked through in a moment.

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import type { Context, JsonObject, SessionId } from '@earendil-works/pi-roam/v1';
import { chord } from '@earendil-works/pi-roam/v1/worker';
import { type PluginList, PluginLists } from './plugin-list.ts';

/** The plugin code a call would run. */
export type CodeToRun = {
  /** In words for a person: each plugin with its folder or source. */
  readonly what: string;
  /** Changes with every plugin, file and revision that counts. */
  readonly digest: string;
};

/** Reads which plugins there are, and what the source `source` stands for. */
export type ReadPluginList = (source: string | undefined, context: Context) => Promise<PluginList>;

/** Asks Pi Roam's server, for the agents of `session`. */
export const readPluginList = (session: string): ReadPluginList => (source, context) =>
  chord(async (ctx) => (await ctx.get(PluginLists, { session: session as SessionId })).read(source === undefined ? {} : { source }, ctx), context);

const TOOLS = 'pi__control__plugins__';
/** How many files a digest is made of at most, and how many changed ones of a plugin a question names. */
const MAX_FILES = 200_000;
const MAX_NAMED = 8;
/** How much of a plugin is searched for what it reads while it runs. */
const MAX_SEARCHED = 2_000;

/** One plugin or source whose code would run. */
type Part = { readonly name: string; readonly where: string; readonly stamp: string; readonly says?: string };

/**
 * What a call of `tool` with `args` would run; `undefined` when it runs no code. `folders`: the folders in which each
 * folder is a plugin.
 */
export async function codeToRun(tool: string, args: JsonObject, folders: readonly string[], home: string, read: ReadPluginList, context: Context): Promise<CodeToRun | undefined> {
  const verb = tool.startsWith(TOOLS) ? tool.slice(TOOLS.length) : '';
  const source = typeof args.source === 'string' ? args.source : undefined;
  const list = async () => read(source, context);
  switch (verb) {
    case 'apply':
    case 'restart':
      return codeOf(await everything(await list(), folders, context), 'nothing that Pi Roam or the files\' times show as changed');
    case 'switch':
      return args.on === true ? codeOf(await named(args.plugins, await list(), context)) : undefined;
    case 'install': {
      const now = await list();
      return codeOf([await fromSource(now.asked, source, now.since, context), ...(await named(args.turnOn ?? [], now, context))]);
    }
    case 'retry': {
      const now = await list();
      return codeOf([await fromSource(now.sources.find((one) => one.source === source) ?? null, source, now.since, context)]);
    }
    case 'update': {
      // Folders are not updated. Pi Roam chooses the revision only while it updates, whatever it said before.
      const listed = (await list()).sources.filter((one) => one.folder === null && (source === undefined || one.source === source));
      return codeOf(await Promise.all(listed.map((one) => fromSource({ ...one, revision: null }, source, 0, context))), 'no source that can be updated');
    }
    case 'new': {
      const folder = String(args.folder).replace(/^~(?=\/|$)/, () => home);
      return codeOf([{ name: String(args.name), where: folder, stamp: (await tree(folder, 0, context)).stamp, says: "new, from Pi Roam's own template" }]);
    }
    default:
      return undefined;
  }
}

function codeOf(parts: readonly Part[], otherwise = 'nothing'): CodeToRun {
  const said = parts.filter(({ says }) => says !== undefined).map(({ name, where, says }) => `${name} (${where}; ${says})`);
  const digest = createHash('sha256').update(JSON.stringify(parts.map(({ name, where, stamp }) => [name, where, stamp]).sort())).digest('hex');
  return { what: said.length === 0 ? otherwise : said.join(' and '), digest };
}

/** All code an apply or a restart may load; only what changed is named. */
async function everything(list: PluginList, folders: readonly string[], context: Context): Promise<readonly Part[]> {
  const { plugins, base, own, since } = list;
  const known = new Set(await Promise.all(plugins.map(({ folder }) => realFolder(folder))));
  const running = plugins.filter(({ shipped, on }) => on && !shipped).map((plugin) => partOf(plugin, since, context));
  const added = folders.map(async (root) => {
    const names = (await readdir(root).catch(() => [])).filter((name) => !name.startsWith('.'));
    return (await Promise.all(names.map(async (name): Promise<readonly Part[]> => {
      const where = `${root}/${name}`;
      if (known.has(await realFolder(where))) return [];
      const { stamp, fresh } = await tree(where, since, context);
      const manifest = await nameIn(where);
      return [{ name: manifest ?? name, where, stamp, ...(manifest !== undefined || fresh.length > 0 ? { says: 'new' } : {}) }];
    }))).flat();
  });
  const itself = async (): Promise<Part> => {
    const { stamp, fresh } = await tree(own, since, context, ['node_modules']);
    const files = [...new Set([...base, ...fresh])];
    return { name: "Pi Roam's own code", where: own, stamp, ...(files.length === 0 && !plugins.some(({ shipped, changed }) => shipped && changed) ? {} : { says: changedFiles(files) }) };
  };
  return [...(await Promise.all(running)), ...(await Promise.all(added)).flat(), await itself()];
}

async function partOf({ name, folder, changed }: PluginList['plugins'][number], since: number, context: Context): Promise<Part> {
  const { stamp, fresh } = await tree(folder, since, context);
  return { name, where: await realFolder(folder), stamp, ...(changed || fresh.length > 0 ? { says: changedFiles(fresh) } : {}) };
}

const changedFiles = (files: readonly string[]) =>
  files.length === 0 ? 'changed' : `changed: ${files.slice(0, MAX_NAMED).join(', ')}${files.length > MAX_NAMED ? ` and ${files.length - MAX_NAMED} more` : ''}`;

/** The plugins with these names, as they are on the disk now. */
const named = (names: unknown, { plugins, since }: PluginList, context: Context): Promise<readonly Part[]> =>
  Promise.all((Array.isArray(names) ? names.map(String) : []).flatMap((name) => {
    const found = plugins.filter((plugin) => plugin.name === name);
    if (found.length === 0) return [Promise.resolve({ name, where: 'not known to Pi Roam', stamp: '', says: 'nothing to run' })];
    return found.map(async (plugin) => ({ says: 'as it is on the disk now', ...(await partOf(plugin, since, context)) }));
  }));

async function fromSource(source: PluginList['asked'], text: string | undefined, since: number, context: Context): Promise<Part> {
  if (source === null) return { name: text ?? 'no source', where: 'not a source Pi Roam knows', stamp: '', says: 'nothing to run' };
  const { label, folder, revision } = source;
  if (folder !== null) return { name: (await nameIn(folder)) ?? label, where: folder, stamp: (await tree(folder, since, context)).stamp, says: 'as it is on the disk now' };
  const says = revision === null
    ? 'its revision is not fixed: Pi Roam takes what is there when it runs'
    : `exactly ${revision}; the packages it depends on are fetched when it runs`;
  return { name: source.source, where: label, stamp: revision ?? 'not fixed', says };
}

const realFolder = (folder: string) => realpath(folder).catch(() => folder);

/** The name in the manifest of the plugin in `folder`; `undefined` when it has none. */
async function nameIn(folder: string): Promise<string | undefined> {
  try {
    const { name } = JSON.parse(await readFile(`${folder}/plugin.json`, 'utf8')) as { name?: unknown };
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A digest of everything in `path`, links followed, but for `.git` and the folders named `without`; and the files
 * changed after `since`, those of installed packages left out. Rejects when there is too much to look at.
 */
async function tree(path: string, since: number, context: Context, without: readonly string[] = []): Promise<{ readonly stamp: string; readonly fresh: readonly string[] }> {
  const root = await realFolder(path);
  const lines: string[] = [];
  const fresh: string[] = [];
  const seen = new Set<string>();
  // `at` is a real path up to its last name, so it names each file once, whichever link was followed first.
  const visit = async (at: string): Promise<void> => {
    if (seen.has(at)) return;
    seen.add(at);
    context.abortSignal?.throwIfAborted();
    if (seen.size > MAX_FILES) throw new Error(`${path} holds too many files to tell which code would run`);
    const found = await lstat(at, { bigint: true }).catch(() => undefined);
    if (found === undefined) lines.push(`${at}\0gone`);
    else if (found.isSymbolicLink()) {
      const real = await realpath(at).catch(() => undefined);
      lines.push(`${at}\0${await readlink(at).catch(() => '')}\0${real}`);
      if (real !== undefined) await visit(real);
    } else if (found.isDirectory()) {
      const names = (await readdir(at)).filter((name) => name !== '.git' && !without.includes(name));
      lines.push(`${at}\0folder`);
      await Promise.all(names.map((name) => visit(`${at}/${name}`)));
    } else {
      lines.push(`${at}\0${found.size}\0${found.mtimeNs}\0${found.ctimeNs}\0${found.ino}`);
      if (Number(found.mtimeMs) > since && !at.includes('/node_modules/', root.length)) fresh.push(at.startsWith(`${root}/`) ? at.slice(root.length + 1) : at);
    }
  };
  await visit(root);
  return { stamp: createHash('sha256').update(lines.sort().join('\n')).digest('hex'), fresh: fresh.sort() };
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
    return (await search(await realFolder(folder))) ? 'any file' : packages ? 'packages' : undefined;
  } catch {
    context.abortSignal?.throwIfAborted();
    return 'any file';
  }
}
