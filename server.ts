// The kit on Pi Roam's server: the questions a call can wait for, who answered them, and the list of what waits.
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { serveApprovals } from './hosts/roam/approvals/server-part.ts';

export default defineFacet((host, self) => serveApprovals(host, self));
