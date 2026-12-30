// The kit in a Pi Roam session's worker: the gate every tool call of the session's agents passes.
// Never import a file that uses `import.meta`, `__dirname` or `__filename` from here: Pi Roam cannot build it.
import { contribute, defineFacet } from '@earendil-works/pi-roam/v1';
import { WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { MachineProcesses } from '@earendil-works/pi-roam/v1/worker/environments';
import { HarnessPlugins, SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { refusal, serveWaitingCalls, withdrawUnrecorded } from './hosts/roam/approvals/worker-part.ts';
import { askPeople } from './hosts/roam/guards/approvals.ts';
import { gateExtension } from './hosts/roam/guards/gate.ts';
import { ownInstallation } from './hosts/roam/guards/installation.ts';
import { kitPlugin } from './plugin.ts';

export default defineFacet((host) => {
  serveWaitingCalls(host);
  contribute(host, kitPlugin.id('gate'), (self) => {
    const processes = self.registry(MachineProcesses);
    const harness = self.registry(SessionHarness);
    const { session } = self.registry(WorkerRuntime).value;
    self.contribute(HarnessPlugins, [
      gateExtension({
        name: kitPlugin.id('gate'),
        session,
        harness: () => harness.value,
        startProcess: (env, options, context) => processes.value.start(env, options, context),
        own: ownInstallation(),
        approvals: askPeople(session, async (ended, ctx) => {
          if (harness.value !== undefined) await withdrawUnrecorded(session, harness.value, ctx, ended);
        }),
        refusal: (context) => refusal(session, context),
      }),
    ]);
  });
});
