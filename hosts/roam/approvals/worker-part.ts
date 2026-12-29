// The questions of one session, from its worker: withdraws those whose calls ended without the gate noticing (its
// worker was killed, the kit was switched off meanwhile), and all of them when the server asks.
import { allow, constant, type Context, contribute, type Ctx, deny, type FacetHost, type PiRoamPrincipal, type RequestId, type SessionId, until } from '@earendil-works/pi-roam/v1';
import { chord, type TaskId, WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { type OpenHarness, SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { kitPlugin } from '../../../plugin.ts';
import { settle, withdraw } from '../guards/approvals.ts';
import { Answers, WaitingCalls } from './contract.ts';

/** How long the server waits for the calls to end once their questions are gone. */
const WITHDRAW_MS = 30_000;

/** Why every call is refused now, if so. Asked anew for each call, so it counts at once; no answer from the server blocks. */
export async function refusal(session: SessionId, context: Context): Promise<string | undefined> {
  const since = await chord(async (ctx) => (await ctx.get(Answers, { session })).refusing({}, ctx), context);
  return since === null ? undefined : `the owner of this Pi switched every call off (${new Date(since).toISOString()})`;
}

export function serveWaitingCalls(host: FacetHost<PiRoamPrincipal>): void {
  contribute(host, kitPlugin.id('ended-questions'), (self) => {
    const harness = self.registry(SessionHarness);
    const runtime = self.registry(WorkerRuntime);
    self.onLive(async (ctx) => {
      const open = (await until(harness, (value) => value !== undefined, ctx))!;
      await open.ready(ctx);
      await settleEnded(runtime.value.session, open, ctx);
    });
  });

  host.serve(WaitingCalls, ({ session }, _principal, _admitted, self) => {
    const harness = self.registry(SessionHarness);
    return {
      withdrawAll: async (_args, ctx) => {
        const open = (await until(harness, (value) => value !== undefined, ctx))!;
        await open.ready(ctx);
        const end = Date.now() + WITHDRAW_MS;
        for (;;) {
          const waiting = await settleEnded(session, open, ctx);
          if (waiting.length === 0 || Date.now() > end) return { waiting: waiting.length };
          // Each closed question wakes its call, and the gate then refuses it.
          for (const { request } of waiting) await withdraw(session, request, ctx).catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      },
    };
  }, { admit: (_params, principal) => constant(principal.kind === 'server' ? allow({}) : deny('locbt.kit: only the server asks this')) });
}

type Waiting = { readonly request: RequestId; readonly task: string };

/** Settles the questions of calls that ended; answers those whose calls still wait. */
export async function settleEnded(session: SessionId, open: Pick<OpenHarness, 'durable'>, ctx: Ctx<PiRoamPrincipal>): Promise<readonly Waiting[]> {
  const known = await (await ctx.get(Answers, { session })).waiting({}, ctx);
  const still: Waiting[] = [];
  for (const each of known) {
    if (await isLive(open, Number(each.task) as TaskId, ctx)) still.push(each);
    else await settle(session, each.request, ctx);
  }
  return still;
}

async function isLive({ durable }: Pick<OpenHarness, 'durable'>, task: TaskId, context: Context): Promise<boolean> {
  const record = await durable.commit((tx) => tx.task(task), context);
  return record !== undefined && record.state.status !== 'terminal';
}
