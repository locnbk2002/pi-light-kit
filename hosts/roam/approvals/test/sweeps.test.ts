// The sweeps over a session's questions, with stand-ins for Pi Roam: one question that cannot be read or ended does not
// keep the others from their turn.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ctx, PiRoamPrincipal, SessionId } from '@earendil-works/pi-roam/v1';
import { Answers } from '../contract.ts';
import { settleEnded, wakeSettled, withdrawUnrecorded } from '../worker-part.ts';

const session = 'session' as SessionId;
const NAMES = ['first', 'broken', 'last'] as const;
/** The task of a call is the place of its question in `NAMES`. */
const works = (request: string) => {
  if (request === 'broken') throw new Error('forbidden: this request cannot be read');
};

/** `recorded`: whether the server has the questions written down as waiting. `lostTask`: one that cannot be read. */
function standIns(recorded: boolean, lostTask?: number) {
  const [woken, ended, withdrawn]: string[][] = [[], [], []];
  const answers = {
    waiting: async () => (recorded ? NAMES.map((request, index) => ({ request, task: String(index) })) : []),
    ended: async ({ request }: { request: string }) => void ended!.push(request),
  };
  const requests = {
    read: async ({ request }: { request: string }) => { works(request); return { status: 'resolved' }; },
    withdraw: async ({ request }: { request: string }) => { works(request); withdrawn!.push(request); },
    page: async () => ({ rows: NAMES.map((request) => ({ type: 'locbt.kit.approval', request })) }),
  };
  const ctx = { get: async (type: unknown) => (type === Answers ? answers : requests) } as unknown as Ctx<PiRoamPrincipal>;
  const tx = { task: (task: number) => { if (task === lostTask) throw new Error('this task cannot be read'); }, scanTasks: () => ({ items: [] }) };
  const durable = { commit: async (work: (tx: unknown) => unknown) => work(tx), signal: async (_task: unknown, _signal: unknown, request: string) => void woken!.push(request) };
  return { open: { durable } as never, ctx, woken: woken!, ended: ended!, withdrawn: withdrawn! };
}

test('the look for answers whose signal got lost wakes all but the one that cannot be read', async () => {
  const { open, ctx, woken } = standIns(true);
  await assert.rejects(wakeSettled(session, open, ctx), /cannot be read/);
  assert.deepEqual(woken, ['first', 'last']);
});

test('of the questions whose calls ended, one that cannot be ended counts as still waiting', async () => {
  const { open, ctx, ended } = standIns(true);
  assert.deepEqual((await settleEnded(session, open, ctx)).map(({ request }) => request), ['broken']);
  assert.deepEqual(ended, ['first', 'last']);
});

test('a question whose task cannot be read counts as still waiting, and the others are settled', async () => {
  const { open, ctx, ended } = standIns(true, 0);
  assert.deepEqual((await settleEnded(session, open, ctx)).map(({ request }) => request), ['first', 'broken']);
  assert.deepEqual(ended, ['last']);
});

test('of the questions nobody wrote down, all but the broken one are withdrawn, and the failure is told', async () => {
  const { open, ctx, withdrawn } = standIns(false);
  await assert.rejects(withdrawUnrecorded(session, open, ctx), /cannot be read/);
  assert.deepEqual(withdrawn, ['first', 'last']);
});
