// What the agents of a real session read, and when it changes.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { callAnswer, KIT, script, scriptValue, type World } from '../../guards/test/world.ts';
import { kitTexts, sessionText } from '../sections.ts';
import { route, talkingWorld } from './talk.ts';

let world: World;
let talk: Awaited<ReturnType<typeof talkingWorld>>['talk'];
before(async () => ({ world, talk } = await talkingWorld('off')));
after(() => world?.close());

test('the texts have no slot left and name no model and no tool of another host', () => {
  const { tools, workflow } = kitTexts(KIT);
  for (const text of [tools, workflow]) {
    assert.doesNotMatch(text, /\{\{|undefined/);
    assert.doesNotMatch(text, /\b(?:gpt|opus|sonnet|haiku|sol|gemini|grok)\b|\bclaude\b(?! code)|\bask_user\b|\broute_task\b|\bherdr\b|\bsubagent_resume\b/i);
  }
});

test('the text about the session changes with the day and the folder, not with the time', () => {
  const [morning, evening, tomorrow] = [new Date(2026, 0, 5, 8), new Date(2026, 0, 5, 20), new Date(2026, 0, 6, 8)].map((at) => sessionText('/work', at));
  assert.equal(morning, evening);
  assert.notEqual(morning, tomorrow);
  assert.match(morning!, /^Today is 2026-01-05 /);
});

test('a new message changes only the short section with its ID; a subagent reads neither that nor the workflow', async () => {
  // It reports only after the first run ended.
  const child = await world.model([callAnswer('bash', { command: 'sleep 2' }), 'Report.']);
  const spawn = script(`await tools.pi__subagents__tools__spawn(${JSON.stringify({ name: 'looks', task: 'Look.', model: child })}); return await tools.pi__subagents__tools__list({})`);
  const session = await world.session([route('Build it'), spawn, 'Started.', 'Heard.', 'Done.']);
  await talk.say(session, 'Build it');
  await talk.heard(session, 'Started.');
  await talk.heard(session, 'Heard.');
  // The run that the report started: no request, but the task is still approved.
  assert.match((await talk.section(session, 'locbt-request'))!, /no current human request binding[\s\S]*<approved_scope>The task<\/approved_scope>/);
  await talk.say(session, 'What is new?');
  await talk.heard(session, 'Done.');
  const id = await talk.tell(session, 'What is new?');
  assert.match((await talk.section(session, 'locbt-request'))!, new RegExp(`Current human request ID: ${id}\\.`));

  const sections = (await talk.entries(session, () => true)).flatMap(({ model }) => Object.keys(model?.[0]?.sections ?? {})).filter((name) => name.startsWith('locbt-'));
  const count = (name: string) => sections.filter((one) => one === name).length;
  assert.deepEqual([count('locbt-kit'), count('locbt-session'), count('locbt-workflow'), count('locbt-request')], [1, 1, 1, 3]);

  const started = (await world.results(session)).findLast(({ tool }) => tool === 'codemode')!;
  const { agents } = scriptValue(started) as { agents: readonly { conversation: ConversationKey }[] };
  const read = (await talk.entries(session, (all) => all.length > 2, agents[0]!.conversation)).flatMap(({ model }) => Object.keys(model?.[0]?.sections ?? {}));
  assert.ok(read.includes('locbt-kit') && !read.includes('locbt-workflow') && !read.includes('locbt-request'), read.join());
});
