// The questions of one session, from its worker: withdraws those whose calls ended without the gate noticing (its
// worker was killed, the kit was switched off meanwhile), and all of them when the server asks. And it wakes a call whose
// question is settled although the signal of that never came.
import { allow, constant, type Context, contribute, type Ctx, deny, type FacetHost, type PiRoamPrincipal, type RequestId, type SessionId, SessionRequests, until } from '@earendil-works/pi-roam/v1';
import { chord, type Cursor, RequestSettled, type TaskId, WorkerRuntime } from '@earendil-works/pi-roam/v1/worker';
import { type OpenHarness, SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { kitPlugin } from '../../../plugin.ts';
import { isUnrecorded, settle, withdraw } from '../guards/approvals.ts';
import { Answers, QUESTIONS, WaitingCalls } from './contract.ts';

/** How long the server waits for the calls to end once their questions are gone. */
const WITHDRAW_MS = 30_000;
/** How often a worker looks for answers whose signal got lost. */
const LOOK_MS = 60_000;

/** Why every call is refused now, if so. Asked anew for each call, so it counts at once; no answer from the server blocks. */
export async function refusal(session: SessionId, context: Context): Promise<string | undefined> {
  const now = await chord(async (ctx) => (await ctx.get(Answers, { session })).refusing({}, ctx), context);
  return now === null ? undefined : `the owner of this Pi switched every call off (${new Date(now.since).toISOString()})`;
}

export function serveWaitingCalls(host: FacetHost<PiRoamPrincipal>): void {
  contribute(host, kitPlugin.id('ended-questions'), (self) => {
    const harness = self.registry(SessionHarness);
    const runtime = self.registry(WorkerRuntime);
    self.onLive(async (ctx) => {
      const open = (await until(harness, (value) => value !== undefined, ctx))!;
      await open.ready(ctx);
      await settleEnded(runtime.value.session, open, ctx);
      await withdrawUnrecorded(runtime.value.session, open, ctx);
    });
    self.onLive(async (ctx) => {
      const open = (await until(harness, (value) => value !== undefined, ctx))!;
      await open.ready(ctx);
      for (;;) {
        await pause(LOOK_MS, ctx);
        if (ctx.abortSignal?.aborted === true) return;
        // Without the server there is no answer to find: the next look is soon enough.
        await wakeSettled(runtime.value.session, open, ctx).catch(() => {});
      }
    });
  });

  host.serve(WaitingCalls, ({ session }, _principal, _admitted, self) => {
    const harness = self.registry(SessionHarness);
    return {
      withdrawAll: async ({ refusal: number }, ctx) => {
        const open = (await until(harness, (value) => value !== undefined, ctx))!;
        await open.ready(ctx);
        const end = Date.now() + WITHDRAW_MS;
        const answers = await ctx.get(Answers, { session });
        const isRefused = async () => (await answers.refusing({}, ctx))?.number === number;
        if (await isRefused()) await withdrawUnrecorded(session, open, ctx);
        for (;;) {
          const waiting = await settleEnded(session, open, ctx);
          if (!(await isRefused())) return { waiting: waiting.length, stopped: true };
          if (waiting.length === 0 || Date.now() > end) return { waiting: waiting.length, stopped: false };
          // Each closed question wakes its call, and the gate then refuses it.
          for (const { request } of waiting) if (await isRefused()) await withdraw(session, request, ctx).catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      },
    };
  }, { admit: (_params, principal) => constant(principal.kind === 'server' ? allow({}) : deny('locbt.kit: only the server asks this')) });
}

/** Waits `ms`, or until `context` is stopped. */
const pause = (ms: number, { abortSignal }: Context): Promise<void> => new Promise((resolve) => {
  const done = () => {
    clearTimeout(timer);
    abortSignal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  abortSignal?.addEventListener('abort', done, { once: true });
  if (abortSignal?.aborted === true) done();
});

/**
 * Sends the calls whose questions are settled the signal of that once more; one that had it takes no second one. It only
 * wakes them: what the answer was, each looks up itself.
 */
export async function wakeSettled(session: SessionId, { durable }: Pick<OpenHarness, 'durable'>, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
  const requests = await ctx.get(SessionRequests, { session });
  await forEach(await (await ctx.get(Answers, { session })).waiting({}, ctx), async ({ request, task }) => {
    const { status } = await requests.read({ request }, ctx);
    if (status !== 'open') await durable.signal(Number(task) as TaskId, RequestSettled, request, { status }, ctx);
  });
}

/** `each` for all `items` in turn, also when it fails for one; the first failure is thrown at the end. */
async function forEach<T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  for (const item of items) await each(item).catch((error) => failures.push(error));
  if (failures.length > 0) throw failures[0];
}

type Waiting = { readonly request: RequestId; readonly task: string };

/** Settles the questions of calls that ended; answers those whose calls still wait, and those that could not be settled. */
export async function settleEnded(session: SessionId, open: Pick<OpenHarness, 'durable'>, ctx: Ctx<PiRoamPrincipal>): Promise<readonly Waiting[]> {
  const known = await (await ctx.get(Answers, { session })).waiting({}, ctx);
  const still: Waiting[] = [];
  for (const each of known) {
    try {
      if (await isLive(open, Number(each.task) as TaskId, ctx)) still.push(each);
      else await settle(session, each.request, ctx);
    } catch {
      still.push(each);
    }
  }
  return still;
}

/**
 * Withdraws the questions whose worker ended after Pi Roam had taken them and before the server wrote down for which
 * call: they stand in no list of the kit. A call that is still about to write its question down asks for the same one
 * again, so nothing is withdrawn while there is one. The order of the three lookups matters: a question found first was
 * raised by a call that is seen second, or is in the list read last.
 *
 * `ended`: the task of a call that writes nothing down any more, although it has not ended yet.
 */
export async function withdrawUnrecorded(session: SessionId, open: Pick<OpenHarness, 'durable'>, ctx: Ctx<PiRoamPrincipal>, ended?: TaskId): Promise<void> {
  const asked: RequestId[] = [];
  const requests = await ctx.get(SessionRequests, { session });
  for (let after: string | undefined; ;) {
    const { rows, next } = await requests.page({ closed: false, limit: 100, ...(after === undefined ? {} : { after }) }, ctx);
    asked.push(...rows.filter(({ type }) => QUESTIONS.has(type)).map(({ request }) => request));
    if (next === undefined) break;
    after = next;
  }
  if (asked.length === 0 || (await isAsking(open, ended, ctx))) return;
  const known = new Set((await (await ctx.get(Answers, { session })).waiting({}, ctx)).map(({ request }) => request));
  await forEach(asked.filter((request) => !known.has(request)), (request) => withdraw(session, request, ctx));
}

/** Whether a call of the session, other than `ended`, is between its question and the server's record of it. */
async function isAsking({ durable }: Pick<OpenHarness, 'durable'>, ended: TaskId | undefined, context: Context): Promise<boolean> {
  for (const status of ['pending', 'running', 'waiting', 'sleeping'] as const) {
    for (let cursor: Cursor | undefined; ;) {
      const { items, next } = await durable.commit((tx) => tx.scanTasks({ status }, 100, cursor), context);
      if (items.some((task) => task.id !== ended && isUnrecorded(task.memos))) return true;
      if (next === undefined) break;
      cursor = next;
    }
  }
  return false;
}

async function isLive({ durable }: Pick<OpenHarness, 'durable'>, task: TaskId, context: Context): Promise<boolean> {
  const record = await durable.commit((tx) => tx.task(task), context);
  return record !== undefined && record.state.status !== 'terminal';
}
