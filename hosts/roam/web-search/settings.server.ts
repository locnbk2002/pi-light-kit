// Reads `locbt.kit.json` on Pi Roam's server, for the workers of its sessions. Pi Roam finds, checks and watches the file.

import {
  allow, constant, contribute, deny, type FacetHost, type FacetSelf, forbidden, obj, opt, type PiRoamPrincipal, type Static, str,
} from '@earendil-works/pi-roam/v1';
import { ConfigFiles, configFile, defineConfigFile, type LayerRead } from '@earendil-works/pi-roam/v1/server';
import { kitPlugin } from '../../../plugin.ts';
import { WebSearchSettings } from './settings.ts';

const Settings = obj({ webSearch: opt(obj({ codex: opt(str({ pattern: '^/', max: 4096 })) })) });
const REPORTER = kitPlugin.id('settings');

const SettingsFile = defineConfigFile({
  name: 'locbt.kit.json',
  format: 'jsonc',
  schema: Settings,
  display: { '/webSearch/codex': 'value' },
  reporters: [REPORTER],
});

export function serveWebSearchSettings(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
  self.contribute(ConfigFiles, [SettingsFile]);

  // `pi-roam config check` waits for this. Pi Roam itself names what is wrong with the file.
  contribute(host, REPORTER, (own) => {
    const file = configFile(own, SettingsFile);
    own.on(own.follow(file.attach), ({ value: { generation } }) => void file.report({ generation, reporter: REPORTER, entries: [] }));
  });

  host.serve(WebSearchSettings, (_params, _principal, _admitted, own) => {
    const state = own.follow(configFile(own, SettingsFile).attach);
    return {
      codex: async () => {
        const { admin, pi } = state.value.layers;
        return codexIn(admin) ?? codexIn(pi) ?? null;
      },
    };
  }, {
    admit: ({ session }, principal) =>
      constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny("the session's own worker only")),
  });
}

/** What a layer sets. Without a readable value nothing is guessed: another program than the one that was named could start. */
function codexIn(layer: LayerRead<Static<typeof Settings>>): string | undefined {
  if (layer.kind === 'absent') return undefined;
  if (layer.kind === 'read') return layer.value.webSearch?.codex;
  if (layer.held === undefined) throw forbidden('locbt.kit: locbt.kit.json cannot be read; `pi-roam config check` says why');
  return layer.held.value.webSearch?.codex;
}
