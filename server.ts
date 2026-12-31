// The kit on Pi Roam's server: tells the gate of each session which plugins there are and what of them runs, and keeps the
// questions a call can wait for, who answered them, and the list of what waits. And whether agents get the tool of the workflow.
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { switchesValue } from '@earendil-works/pi-roam/v1/harness';
import { serveToolSwitches } from '@earendil-works/pi-roam/v1/server/harness';
import { serveApprovals } from './hosts/roam/approvals/server-part.ts';
import { servePluginList } from './hosts/roam/guards/plugin-list.server.ts';
import { ROUTING_SWITCHES, RoutingToolsKind } from './hosts/roam/routing/contract.ts';
import { kitPlugin } from './plugin.ts';

const RoutingSwitches = kitPlugin.thingValue(RoutingToolsKind, 'switches', switchesValue(ROUTING_SWITCHES));

export default defineFacet((host, self) => {
  servePluginList(host);
  serveApprovals(host, self);
  serveToolSwitches(host, RoutingToolsKind, ROUTING_SWITCHES, RoutingSwitches);
});
