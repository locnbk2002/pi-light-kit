// The kit on Pi Roam's server: tells the gate of each session which plugins there are and what of them runs, keeps the
// questions a call can wait for, who answered them, and the list of what waits, and reads the setting of the web search.
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { serveApprovals } from './hosts/roam/approvals/server-part.ts';
import { servePluginList } from './hosts/roam/guards/plugin-list.server.ts';
import { serveWebSearchSettings } from './hosts/roam/web-search/settings.server.ts';

export default defineFacet((host, self) => {
  servePluginList(host);
  serveApprovals(host, self);
  serveWebSearchSettings(host, self);
});
