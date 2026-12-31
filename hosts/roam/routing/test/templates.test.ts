// Prompt templates and typed words: only a message that was accepted while templates were off lets a push run, whatever the
// switch says later. A filled-in template reads exactly like the typed words, so the text never decides. Each test has a
// server of its own, because the switch is one for all of Pi.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { callAnswer } from '../../guards/test/world.ts';
import { MINUTE, PUSH, PUSHED, route, talkingWorld } from './talk.ts';

const TYPED = 'push main';
/** What the template /ship says. */
const FILLED_IN = 'push main\n';

async function talking(templates: 'on' | 'off', run: (_: Awaited<ReturnType<typeof talkingWorld>>) => Promise<void>): Promise<void> {
  const made = await talkingWorld(templates);
  try {
    await run(made);
    assert.deepEqual(made.world.server.errors, []);
  } finally {
    await made.world.close();
  }
}

test('while templates are on, a filled-in one and the same words typed both ask', () => talking('on', async ({ world, talk }) => {
  const session = await world.session([route(FILLED_IN), PUSH, 'Done.', route(TYPED), PUSH, 'Over.']);
  await talk.say(session, '/ship', { stands: FILLED_IN });
  await talk.refusePush(session);
  await talk.say(session, TYPED);
  await talk.refusePush(session, 'Over.');
}));

test('switched off just now in a session that had them on for long, words count only a minute later', () => talking('on', async ({ world, talk }) => {
  const session = await world.session([route(TYPED), PUSH, 'Done.', route('Push main'), PUSH, 'Over.']);
  await world.asOwner(async (ctx) => { await world.main(session, ctx); });
  talk.clock.pass(10 * MINUTE);
  await talk.clock.seen(() => talk.templates(false));
  await talk.say(session, TYPED);
  await talk.refusePush(session);
  talk.clock.pass(MINUTE);
  await talk.say(session, 'Push main');
  assert.match(talk.lastPush(await talk.heard(session, 'Over.')), PUSHED);
}));

test('switched on for a moment, the minute starts again', () => talking('off', async ({ world, talk }) => {
  const session = await talk.session([route(TYPED), PUSH, 'Done.']);
  await talk.templates(true);
  // Two changes at once would reach the session as none.
  await setTimeout(1000);
  await talk.clock.seen(() => talk.templates(false));
  await talk.say(session, TYPED);
  await talk.refusePush(session);
}));

test('switched off while the message waits, it asks', () => talking('on', async ({ world, talk }) => {
  const hold = callAnswer('bash', { command: 'sleep 3' });
  const session = await world.session([hold, 'First.', route(FILLED_IN), PUSH, 'Done.']);
  await talk.say(session, 'Look around');
  await talk.say(session, '/ship', { whenBusy: 'followUp', stands: FILLED_IN });
  await talk.clock.seen(() => talk.templates(false));
  talk.clock.pass(MINUTE);
  await talk.refusePush(session);
}));

test('switched off before a restart, a message from before does not count after it', () => talking('on', async ({ world, talk }) => {
  // The run waits for its route until the server is there again.
  const wait = callAnswer('bash', { command: 'until [ -e restarted ]; do sleep 0.1; done' });
  const session = await world.session([wait, route(FILLED_IN), PUSH, 'Done.']);
  await talk.say(session, '/ship', { stands: FILLED_IN });
  await talk.tell(session, FILLED_IN);
  await talk.templates(false);
  await world.restart();
  // Whatever became of the cut-off call, the agent goes on once somebody opens the session.
  await world.asOwner(async (ctx) => { await world.main(session, ctx); });
  await writeFile(`${world.folder}/restarted`, '');
  await talk.refusePush(session);
}));

test('switched on later, a message accepted while they were off still counts', () => talking('off', async ({ world, talk }) => {
  const hold = callAnswer('bash', { command: 'sleep 3' });
  const session = await talk.session([route(TYPED), hold, PUSH, 'Done.']);
  await talk.say(session, TYPED);
  await talk.entries(session, (all) => all.some(({ kind }) => kind === 'pi.tool-result'));
  await talk.templates(true);
  assert.match(talk.lastPush(await talk.heard(session, 'Done.')), PUSHED);
}));
