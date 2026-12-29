// What the gate asks Pi Roam's server: which plugins there are, where their code is, and what a source stands for. Only
// the server knows; it is read again for every question and every run.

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

export const PluginList = obj({
  plugins: arr(obj({
    name: str(),
    /** Its repository's folder, which its code may come from; of Pi Roam's own plugins their own. */
    folder: str(),
    /** Whether Pi Roam came with it. */
    shipped: bool(),
    /** Whether it runs, or would at the next apply. */
    on: bool(),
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
  sources: arr(Source),
  /** What the text `source` of the request stands for; `null` without one, or when it is no source. */
  asked: union([nul(), Source]),
});
export type PluginList = Static<typeof PluginList>;

export const PluginLists = kitPlugin.remote('plugin-list', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: { read: method(obj({ source: opt(str({ max: 4096 })) }), PluginList) },
});
