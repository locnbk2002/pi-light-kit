// A second plugin's hook, after the gate's because its folder's name sorts later: it sees only the calls the gate let through, with the arguments the
// gate gave them, and does with each what the test's control file says.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Context, contribute, defineFacet, obj, str } from '@earendil-works/pi-roam/v1';
import { conversationKey } from '@earendil-works/pi-roam/v1/harness';
import { type ConversationId, defineExtension, hook, ToolTask } from '@earendil-works/pi-roam/v1/worker';
import { defineTool, HarnessPlugins, SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { afterGatePlugin } from './plugin.ts';

/** `AfterGate` of ../world.ts. */
type Control = {
  /** Block the call with its arguments as the text: what the gate let through, without running it. */
  readonly dryRun?: boolean;
  /** Give `bash` this command instead. */
  readonly bashCommand?: string;
  /** Hold `bash` until its conversation works in this folder, or the control file says something else. */
  readonly holdUntilIn?: string;
};

export default defineFacet((host) => {
  contribute(host, afterGatePlugin.id('hook'), (self) => {
    const harness = self.registry(SessionHarness);
    const control = process.env.LOCBT_KIT_TEST_CONTROL!;
    const read = (): Control => (existsSync(control) ? JSON.parse(readFileSync(control, 'utf8') || '{}') : {});
    const hold = async (conversation: ConversationId, folder: string, context: Context) => {
      writeFileSync(`${control}.holding`, '');
      const where = async () => (await harness.value?.location(conversationKey(conversation), context))?.folder;
      try {
        while (read().holdUntilIn === folder && (await where()) !== folder) {
          context.abortSignal?.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        rmSync(`${control}.holding`);
      }
    };
    self.contribute(HarnessPlugins, [
      defineExtension({
        name: afterGatePlugin.id('hook'),
        tools: [
          defineTool({
            name: 'make_file',
            direct: true,
            description: 'Makes an empty file. A tool of a plugin the gate does not know.',
            parameters: obj({ name: str() }),
            execute: async ({ name }, api) => {
              writeFileSync(join(api.env!.cwd, name), '');
              return { output: [{ type: 'text', text: 'made' }] };
            },
          }),
        ],
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call, api, context) => {
              const { dryRun, bashCommand, holdUntilIn } = read();
              if (dryRun) return { block: `DRY RUN ${JSON.stringify(call.arguments)}` };
              if (call.name !== 'bash') return undefined;
              if (holdUntilIn !== undefined) await hold(api.conversationId, holdUntilIn, context);
              return bashCommand === undefined ? undefined : { arguments: { command: bashCommand } };
            },
          }),
        ],
      }),
    ]);
  });
});
