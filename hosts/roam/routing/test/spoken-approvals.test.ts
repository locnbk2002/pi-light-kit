// Which calls the words of a message can let run at all, and what is looked at again directly before the run.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Approvals, Question, SpokenYes } from '../../guards/approvals.ts';
import { RISKS } from '../../guards/rules/risks.ts';
import { TemplatesKind } from '@earendil-works/pi-roam/v1/prompt';
import type { Words } from '../authority.ts';
import { RoutingToolsKind } from '../contract.ts';
import { templatesAreOff, workflowIsOn } from '../held-switches.ts';
import { type SpokenSources, withSpokenYes } from '../spoken-approvals.ts';

const HERE = { machine: 'm', folder: '/work' };
const WORDS = { submission: 1, at: 1, location: HERE, person: 'p', text: 'push main' } as unknown as Words;

/** How a push is decided: the last look before the run, or `asks`. */
async function decided(change: { sources?: Partial<SpokenSources>; question?: object; asked?: boolean } = {}): Promise<SpokenYes | 'asks'> {
  let commits = 0;
  const sources: SpokenSources = {
    on: () => true,
    commit: async () => (commits++ === 0 ? WORDS : true) as never,
    ownerSaid: async () => true,
    ...change.sources,
  };
  const people = { wasAsked: async () => change.asked === true, decide: async () => ({ kind: 'block', reason: 'asks' }) } as unknown as Approvals;
  const args = { command: 'git push origin main' };
  const question = { call: { name: 'bash', arguments: args }, arguments: args, risks: [RISKS.push], reasons: ['x'], things: [], location: HERE, ...change.question } as unknown as Question;
  const decision = await withSpokenYes(sources, people).decide(question, { conversationId: 1 } as never, {} as never);
  return decision.kind === 'run' ? decision.spoken! : 'asks';
}

test('a plainly named push runs in the folder the session worked in, and nowhere else', async () => {
  assert.equal(typeof (await decided()), 'function');
  for (const location of [undefined, { machine: 'm', folder: '/work/other' }, { machine: 'n', folder: '/work' }]) assert.equal(await decided({ question: { location } }), 'asks');
});

test('it asks for other risks, after a question, without the workflow and when they are not the owner\'s', async () => {
  for (const risks of [[], [RISKS.settings], [RISKS.push, RISKS.settings]]) assert.equal(await decided({ question: { risks } }), 'asks');
  assert.equal(await decided({ asked: true }), 'asks');
  assert.equal(await decided({ sources: { on: () => false } }), 'asks');
  assert.equal(await decided({ sources: { ownerSaid: async () => false } }), 'asks');
});

test('directly before the run the workflow and the owner are looked at again', async () => {
  const last = async (sources: Partial<SpokenSources>) => {
    const claim = await (await decided({ sources }) as SpokenYes)({} as never);
    return claim === undefined ? false : claim({} as never);
  };
  assert.equal(await last({}), true);
  let on = 0;
  assert.equal(await last({ on: () => on++ === 0 }), false);
  let owner = 0;
  assert.equal(await last({ ownerSaid: async () => owner++ === 0 }), false);
});

test('switches count only while their connection is live', () => {
  const held = (kind: string, name: string, tick: object) => ({ things: new Map([[name, [{ ref: { state: { value: { kind } }, granted: new Set(['read', 'use']), ...tick } }]]]) }) as unknown as Parameters<typeof workflowIsOn>[0];
  const off = { user: { value: false }, project: { value: false } };
  for (const [kind, counts] of [['live', true], ['loading', false], ['failed', false], ['ended', false]] as const) {
    assert.equal(workflowIsOn(held(kind, RoutingToolsKind.name, { disabled: { value: [] } })), counts, kind);
    assert.equal(templatesAreOff(held(kind, TemplatesKind.name, off)), counts, kind);
  }
});
