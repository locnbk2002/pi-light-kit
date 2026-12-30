// The kit in a Pi Roam session's worker: the gate every tool call of the session's agents passes, and the web search.
// Never import a file that uses `import.meta`, `__dirname` or `__filename` from here: Pi Roam cannot build it.
import { homedir } from 'node:os';
import { contribute, type Ctx, defineFacet, type PiRoamPrincipal } from '@earendil-works/pi-roam/v1';
import { type TaskId, WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { MachineProcesses } from '@earendil-works/pi-roam/v1/worker/environments';
import { HarnessPlugins, SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { refusal, serveWaitingCalls, withdrawUnrecorded } from './hosts/roam/approvals/worker-part.ts';
import { askPeople } from './hosts/roam/guards/approvals.ts';
import { logEarlierYes } from './hosts/roam/guards/earlier-yes-log.ts';
import { gateExtension } from './hosts/roam/guards/gate.ts';
import { identify } from './hosts/roam/guards/identify.ts';
import { ownInstallation } from './hosts/roam/guards/installation.ts';
import { readPluginList, readServerStart } from './hosts/roam/guards/plugin-code.ts';
import { runningPi } from './hosts/roam/guards/roam-settings.ts';
import { searchAccess } from './hosts/roam/web-search/provider.ts';
import { questionCheck } from './hosts/roam/web-search/question.ts';
import { webSearchExtension } from './hosts/roam/web-search/tool.ts';
import { kitPlugin } from './plugin.ts';

export default defineFacet((host) => {
  serveWaitingCalls(host);
  contribute(host, kitPlugin.id('gate'), (self) => {
    const processes = self.registry(MachineProcesses);
    const harness = self.registry(SessionHarness);
    const { session, dir } = self.registry(WorkerRuntime).value;
    const leftovers = async (ended: TaskId, ctx: Ctx<PiRoamPrincipal>) => {
      if (harness.value !== undefined) await withdrawUnrecorded(session, harness.value, ctx, ended);
    };
    const own = ownInstallation();
    self.contribute(HarnessPlugins, [
      gateExtension({
        name: kitPlugin.id('gate'),
        session,
        harness: () => harness.value,
        startProcess: (env, options, context) => processes.value.start(env, options, context),
        own,
        piFolders: runningPi(dir, process.env),
        identify: (id, context) => identify(id, session, context),
        plugins: readPluginList(session),
        serverStart: readServerStart(session),
        refusal: (context) => refusal(session, context),
        logEarlier: (tool) => logEarlierYes(homedir(), tool),
        approvals: askPeople(session, leftovers),
      }),
      webSearchExtension({ name: kitPlugin.id('web-search'), checkQuestion: questionCheck(own.kit), access: searchAccess(self) }),
    ]);
  });
});
