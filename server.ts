// The kit on Pi Roam's server: tells the gate of each session which plugins there are and what of them runs.
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { servePluginList } from './hosts/roam/guards/plugin-list.server.ts';

export default defineFacet((host) => servePluginList(host));
