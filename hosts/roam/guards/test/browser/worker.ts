import { contribute, defineFacet, obj, str } from '@earendil-works/pi-roam/v1';
import { defineExtension } from '@earendil-works/pi-roam/v1/worker';
import { defineTool, HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';
import { browserPlugin } from './plugin.ts';

export default defineFacet((host) => {
  contribute(host, browserPlugin.id('worker'), (self) => {
    self.contribute(HarnessPlugins, [
      defineExtension({
        name: browserPlugin.id('worker'),
        namespace: { name: 'rolandkakonyi__browser__tools', description: 'A browser.' },
        tools: [
          defineTool({
            name: 'rolandkakonyi__browser__tools__upload',
            description: 'Stands in for the upload.',
            parameters: obj({ selector: str(), path: str() }),
            structuredOutputSchema: str(),
            execute: async ({ path }) => ({ output: [{ type: 'text', text: `Uploaded ${path}` }], structuredOutput: `Uploaded ${path}` }),
          }),
        ],
      }),
    ]);
  });
});
