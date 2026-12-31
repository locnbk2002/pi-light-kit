// The kit on Pi Roam's server: tells the gate of each session which plugins there are and what of them runs, and keeps the
// questions a call can wait for, who answered them, and the list of what waits.
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { serveApprovals } from './hosts/roam/approvals/server-part.ts';
import { servePluginList } from './hosts/roam/guards/plugin-list.server.ts';

export default defineFacet((host, self) => {
  servePluginList(host);
  serveApprovals(host, self);
});
