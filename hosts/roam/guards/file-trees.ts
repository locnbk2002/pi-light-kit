// What is in the folders plugin code comes from: a digest of each folder, its changed files, and the plugins in it. One
// `FileTrees` serves one digest: each file is looked at once, whichever folders lead to it, only so many at the same time,
// and all folders together may hold only so many. A name that is not there is a fact; one that cannot be read is an error,
// because nobody could tell then which code would run.

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@earendil-works/pi-roam/v1';

export type Tree = {
  /** Changes with every file, folder and link in it. */
  readonly stamp: string;
  /** The files changed after the given time, those of installed packages left out. */
  readonly fresh: readonly string[];
  /** The folders in it with a plugin's manifest and code, those of installed packages left out. */
  readonly plugins: readonly string[];
};

/** One name on the disk: its line in a digest, and the paths it leads to. */
type Entry = { readonly line: string; readonly next: readonly string[]; readonly changed?: number; readonly isPlugin?: boolean };

/** How many files are looked at at the same time. */
const AT_ONCE = 32;

/** A plugin's code beside its manifest. */
const CODE = /^(?:(?:server|worker|web)\.(?:tsx?|m?js)|src)$/;
/** A plugin that is a few files next to each other. */
const SINGLE_FILE = /\.(?:server|worker|web)\.(?:tsx?|m?js)$/;

const NOT_THERE: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);
/** Also a link that leads round in a circle leads nowhere. */
const LEADS_NOWHERE: ReadonlySet<unknown> = new Set([...NOT_THERE, 'ELOOP']);

export class FileTrees {
  readonly #context: Context;
  readonly #maxFiles: number;
  readonly #entries = new Map<string, Promise<Entry>>();
  readonly #waiting: (() => void)[] = [];
  #running = 0;

  constructor(context: Context, maxFiles: number) {
    this.#context = context;
    this.#maxFiles = maxFiles;
  }

  /** `path` with its links followed; itself when it is not there. */
  async real(path: string): Promise<string> {
    return (await this.#read(path, () => realpath(path), LEADS_NOWHERE)) ?? path;
  }

  /** Everything in `path`, links followed, but for `.git` and the folders named `without`. */
  async tree(path: string, since = Infinity, without: readonly string[] = []): Promise<Tree> {
    const root = await this.real(path);
    const lines: string[] = [];
    const fresh: string[] = [];
    const plugins: string[] = [];
    const seen = new Set<string>();
    // `at` is a real path up to its last name, so it names each file once, whichever link was followed first.
    const visit = async (at: string): Promise<void> => {
      if (seen.has(at)) return;
      seen.add(at);
      const { line, next, changed = 0, isPlugin = false } = await this.#entry(at);
      lines.push(line);
      if (changed > since && !at.includes('/node_modules/', root.length)) fresh.push(at.startsWith(`${root}/`) ? at.slice(root.length + 1) : at);
      if (isPlugin && !/\/(?:node_modules|\.[^/]*)(?:\/|$)/.test(at.startsWith(root) ? at.slice(root.length) : at)) plugins.push(at);
      await Promise.all(next.filter((one) => !without.some((name) => one === `${at}/${name}`)).map(visit));
    };
    await visit(root);
    return { stamp: createHash('sha256').update(lines.sort().join('\n')).digest('hex'), fresh: fresh.sort(), plugins: plugins.sort() };
  }

  /** The repositories Pi Roam sees in the plugin folder `root`; the folder itself when it says which plugins it has. */
  async repositories(root: string): Promise<readonly string[]> {
    if (await this.#listsPlugins(root)) return [root];
    const inside = async (folder: string) =>
      (await this.#names(folder)).filter((name) => !name.startsWith('.') && name !== 'node_modules').map((name) => join(folder, name));
    // A folder `@scope` holds repositories itself.
    const top = await Promise.all((await inside(root)).map(async (path) => (path.startsWith(join(root, '@')) ? inside(path) : [path])));
    const found = await Promise.all(top.flat().map(async (path) => {
      const real = await this.real(path);
      const isFolder = await this.#read(real, async () => (await lstat(real)).isDirectory());
      return isFolder === true || (isFolder === false && SINGLE_FILE.test(path)) ? [real] : [];
    }));
    return found.flat();
  }

  /** The folders of the plugins in the repository `folder`: itself, or if it says which ones it has, all that could be one. */
  async pluginsIn(folder: string): Promise<readonly string[]> {
    const root = await this.real(folder);
    return (await this.#listsPlugins(root)) ? (await this.tree(root)).plugins : [root];
  }

  /** Whether the `package.json` in `folder` says which plugins it has. In doubt it does. */
  async #listsPlugins(folder: string): Promise<boolean> {
    const file = join(folder, 'package.json');
    const text = await this.#read(file, () => readFile(file, 'utf8'));
    if (text === undefined) return false;
    try {
      return (JSON.parse(text) as { chord?: { plugins?: unknown } } | null)?.chord?.plugins !== undefined;
    } catch {
      return true;
    }
  }

  async #names(folder: string): Promise<readonly string[]> {
    return (await this.#read(folder, () => readdir(folder))) ?? [];
  }

  #entry(at: string): Promise<Entry> {
    const known = this.#entries.get(at);
    if (known !== undefined) return known;
    if (this.#entries.size >= this.#maxFiles) {
      throw new Error(`the plugin folders hold more than ${this.#maxFiles} files together, too many to tell which code would run; the last one looked at was ${at}. `
        + 'Move what no plugin needs out of them, or ask a person to do this step');
    }
    const entry = this.#look(at);
    this.#entries.set(at, entry);
    return entry;
  }

  async #look(at: string): Promise<Entry> {
    const found = await this.#read(at, () => lstat(at, { bigint: true }));
    if (found === undefined) return { line: `${at}\0gone`, next: [] };
    if (found.isSymbolicLink()) {
      const [to, real] = await Promise.all([this.#read(at, () => readlink(at)), this.#read(at, () => realpath(at), LEADS_NOWHERE)]);
      return { line: `${at}\0${to}\0${real}`, next: real === undefined ? [] : [real] };
    }
    if (found.isDirectory()) {
      const names = (await this.#names(at)).filter((name) => name !== '.git');
      return { line: `${at}\0folder`, next: names.map((name) => `${at}/${name}`), isPlugin: names.includes('plugin.json') && names.some((name) => CODE.test(name)) };
    }
    return { line: `${at}\0${found.size}\0${found.mtimeNs}\0${found.ctimeNs}\0${found.ino}`, next: [], changed: Number(found.mtimeMs) };
  }

  /** What `work` answers when it is its turn; `undefined` when `path` is not there. */
  async #read<T>(path: string, work: () => Promise<T>, missing = NOT_THERE): Promise<T | undefined> {
    if (this.#running >= AT_ONCE) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#running++;
    try {
      this.#context.abortSignal?.throwIfAborted();
      return await work();
    } catch (error) {
      this.#context.abortSignal?.throwIfAborted();
      const { code, message } = error as NodeJS.ErrnoException;
      if (missing.has(code)) return undefined;
      throw new Error(`${path} cannot be read, so nobody can tell which code would run (${code ?? message})`, { cause: error });
    } finally {
      // The turn goes to the last one that came, which is quick however many wait, or is free again.
      const next = this.#waiting.pop();
      if (next === undefined) this.#running--;
      else next();
    }
  }
}
