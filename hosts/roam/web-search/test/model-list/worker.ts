import { defineFacet } from '@earendil-works/pi-roam/v1';
import { thingHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { ModelListKind } from './contract.ts';

export default defineFacet((_host, self) => {
  // Pi Roam gives a session only the kinds that a part asks for.
  thingHarness(self, ModelListKind, () => ({}));
});
