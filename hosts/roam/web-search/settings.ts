// The one setting of the web search: which Codex program it starts. It stands in `locbt.kit.json`, beside Pi Roam's own
// `pi.json` or in the folder of the device policy, so the owner or an administrator sets it. For an agent that file is
// one of Pi Roam's settings: the gate asks the owner before a change there.

import { method, nul, obj, Server, SessionId, str, union } from '@earendil-works/pi-roam/v1';
import { kitPlugin } from '../../../plugin.ts';

export const WebSearchSettings = kitPlugin.remote('web-search-settings', {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    /** The full path of the Codex program; `null` when nobody set one. Rejects when the file cannot be read. */
    codex: method(obj({}), union([nul(), str()])),
  },
});
