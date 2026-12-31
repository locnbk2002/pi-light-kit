import { appendFileSync } from 'node:fs';
import { contribute, defineFacet, obj, str } from '@earendil-works/pi-roam/v1';
import { defineExtension } from '@earendil-works/pi-roam/v1/worker';
import { defineTool, HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';
import { webSearchPlugin } from './plugin.ts';

export default defineFacet((host) => {
  contribute(host, webSearchPlugin.id('worker'), (self) => {
    self.contribute(HarnessPlugins, [
      defineExtension({
        name: webSearchPlugin.id('worker'),
        namespace: { name: 'locbt__web_search', description: 'Web search.' },
        tools: [
          defineTool({
            name: 'locbt__web_search__search',
            // As the plugin's: only the gate's lock opens it.
            direct: true,
            callers: [],
            description: 'Stands in for the web search.',
            parameters: obj({ question: str() }),
            structuredOutputSchema: str(),
            execute: async ({ question }) => {
              appendFileSync(process.env.LOCBT_KIT_TEST_SEARCHES!, `${JSON.stringify(question)}\n`);
              return { output: [{ type: 'text', text: 'Found.' }], structuredOutput: 'Found.' };
            },
          }),
        ],
      }),
    ]);
  });
});
