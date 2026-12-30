// What the gate asks Pi Roam's server: which plugins there are, where their code is, and what a source stands for. Only
// the server knows. It is read again for every question about plugin code and before every such run, and for `write`,
// `edit` and `bash`, which may change a plugin that is running. `read` needs no list and works without one.

import { arr, bool, int, method, nul, obj, opt, Server, SessionId, type Static, str, union } from '@earendil-works/pi-roam/v1';
import { kitPlugin } from '../../../plugin.ts';

const textOrNone = union([nul(), str()]);

/** A plugin source: a folder, or a package or repository Pi Roam copies from. */
const Source = obj({
  source: str(),
  label: str(),
  /** The folder it is, if it is one. */
  folder: textOrNone,
  /** The one version or commit it stands for, if it is fixed. */
  revision: textOrNone,
});

/** A source Pi Roam lists. */
const Listed = obj({
  source: str(),
  label: str(),
  folder: textOrNone,
  revision: textOrNone,
  /** Whether it is not installed as it is listed, so that Pi Roam tries again when it starts. */
  waits: bool(),
  /** Whether a `pi.json` lists it. Pi Roam also tries such a source again when that file changes. */
  inFile: bool(),
});

export const PluginList = obj({
  plugins: arr(obj({
    name: str(),
    /** Its repository's folder, which its code may come from; of Pi Roam's own plugins their own. */
    folder: str(),
    /** The plugin's own folder in there, links followed. */
    dir: str(),
    /** Whether Pi Roam came with it. */
    shipped: bool(),
    /** Whether it runs, or would at the next apply. */
    on: bool(),
    /** Whether it is off only because its manifest says so, or said so when Pi Roam last read it. */
    offByDefault: bool(),
    /** Whether Pi Roam sees code of it that does not run yet. */
    changed: bool(),
  })),
  /** Pi Roam's own changed files. */
  base: arr(str()),
  /** Pi Roam's own folder. */
  own: str(),
  /** When code was last loaded: the last apply, or the server's start. */
  since: int(),
  /** The sources Pi Roam lists. */
  sources: arr(Listed),
  /** The folders in which Pi Roam looks for plugins, as far as the server tells; one of them has a link to each source. */
  roots: arr(str()),
  /** What earlier changes should have brought to run, or ended, and did not yet: the next change of any plugin does it too. */
  owed: arr(obj({
    /** A plugin's name, or a source's label. */
    name: str(),
    /** The source's folder among the `roots`; `null` for a plugin. */
    folder: textOrNone,
    /** Whether it is to run: not for a plugin that is to be switched off. */
    on: bool(),
  })),
  /** What the text `source` of the request stands for; `null` without one, or when it is no source. */
  asked: union([nul(), Source]),
});
export type PluginList = Static<typeof PluginList>;

export const PluginLists = kitPlugin.remote('plugin-list', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    read: method(obj({ source: opt(str({ max: 4096 })) }), PluginList),
    /** When the server started. It answers at once, also while Pi Roam is still finding its plugins. */
    started: method(obj({}), int()),
  },
});
