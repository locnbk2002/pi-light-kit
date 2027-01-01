// What the main agent hears of its subagents' questions, in sessions of a real Pi Roam server.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type SessionId, until, withAbortSignal, withTicks } from '@earendil-works/pi-roam/v1';
import { callAnswer, eventually, script, World } from '../../guards/test/world.ts';
import { noteText } from '../subagent-questions.ts';
import { people } from './people.ts';

let world: World;
let who: ReturnType<typeof people>;
before(async () => {
  world = await World.start({ questions: 'open' });
  who = people(world);
  await world.proveFolders();
});
after(() => world?.close());

type Entry = { readonly data?: { readonly author?: { readonly kind: string; readonly name: string } }; readonly model?: readonly { readonly role: string; readonly content?: unknown }[] };
const textOf = ({ model }: Entry): string => {
  const content = model?.[0]?.content;
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? '').join('') : String(content ?? '');
};
const isNote = (entry: Entry) => textOf(entry).includes('[Written by pi-light-kit');
/** The main conversation's entries once `enough` holds. */
const entries = (session: SessionId, enough: (all: readonly Entry[]) => boolean = () => true): Promise<readonly Entry[]> => world.asOwner(async (ctx) => {
  const read = withTicks(await world.main(session, ctx), 'read')!;
  const all = (view: unknown) => (view as { entries?: readonly Entry[] } | null)?.entries ?? [];
  return all(await until(read.view, (view) => view !== null && enough(all(view)), withAbortSignal(AbortSignal.timeout(60_000), ctx)));
});
const saying = (text: string) => (all: readonly Entry[]) => all.some((entry) => entry.model?.[0]?.role === 'assistant' && textOf(entry) === text);

const makes = (file: string) => callAnswer('bash', { command: `env A=1 touch ${file}` });
/** A script of the main agent that starts subagents, each with these calls. */
async function spawning(agents: Readonly<Record<string, readonly string[]>>, more: object = {}): Promise<string> {
  const all = await Promise.all(Object.entries(agents).map(async ([name, calls]) => ({ name, task: 'Go.', model: await world.model([...calls, 'Report.']), ...more })));
  return script(`return await Promise.all(${JSON.stringify(all)}.map((one) => tools.pi__subagents__tools__spawn(one)))`);
}
async function started(...answers: readonly string[]): Promise<SessionId> {
  const session = await world.session(answers);
  await world.send(session);
  return session;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than a question is open before the main agent hears of it. */
const LONG_ENOUGH = 8_000;

test('the main agent hears who waits and for what, and after the answer the subagent goes on and reports', async () => {
  const session = await started(await spawning({ reviewer: [makes('told.txt')] }), 'Waiting.', 'It waits for you.', 'Done.');
  const notes = (await entries(session, saying('It waits for you.'))).filter(isNote);
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0]!.data?.author?.kind, notes[0]!.data?.author?.name], ['conversation', 'reviewer']);
  for (const part of ['"reviewer" cannot go on', '- Run: env A=1 touch told.txt (an Editor of this session or the owner may answer)']) assert.ok(textOf(notes[0]!).includes(part), textOf(notes[0]!));
  assert.ok(!world.made('told.txt'));
  const [asked] = await who.asked(session);
  await who.answer(asked!.request, true);
  await entries(session, saying('Done.'));
  assert.ok(world.made('told.txt'));
  assert.equal((await entries(session)).filter(isNote).length, 1);
});

test('one note for all questions of a subagent, one for each subagent, and none twice after a restart', async () => {
  const both = script(`return await Promise.allSettled(["one.txt", "two.txt"].map((file) => tools.bash({ command: "env A=1 touch " + file })))`);
  const session = await started(await spawning({ first: [both], second: [makes('three.txt')] }), 'Waiting.');
  await who.asked(session, 3);
  const notes = (await entries(session, (all) => all.filter(isNote).length === 2)).filter(isNote).map(textOf);
  const first = notes.find((text) => text.includes('"first"'))!;
  assert.ok(first.includes('touch one.txt') && first.includes('touch two.txt') && !first.includes('three.txt'), first);
  await world.restart();
  await pause(LONG_ENOUGH);
  assert.equal((await entries(session)).filter(isNote).length, 2);
  for (const { request } of await who.asked(session, 3)) await who.decline(request);
});

test('a question answered at once is not told, and neither is one of the main agent', async () => {
  const session = await started(await spawning({ quick: [makes('quick.txt')] }), 'Waiting.', makes('own.txt'), 'Done.');
  const [asked] = await who.asked(session);
  await who.answer(asked!.request, true);
  // The report wakes the main agent, which asks for itself.
  await eventually('the main agent asks', async () => (await who.asked(session))[0]!.input.text.includes('own.txt'));
  await pause(LONG_ENOUGH);
  await who.answer((await who.asked(session))[0]!.request, true);
  assert.deepEqual((await entries(session, saying('Done.'))).filter(isNote), []);
});

test('while its script waits for the subagent, the agent gets no note that is out of date', async () => {
  const session = await started(await spawning({ awaited: [makes('awaited.txt'), callAnswer('bash', { command: 'sleep 4' })] }, { wait: true }), 'Done.');
  const [asked] = await who.asked(session);
  // By now the note is queued: it cannot come in before the script ends.
  await pause(LONG_ENOUGH);
  await who.answer(asked!.request, true);
  await entries(session, saying('Done.'));
  assert.ok(world.made('awaited.txt'));
  await pause(2_000);
  assert.deepEqual((await entries(session)).filter(isNote), []);
});

test('the text counts what it does not name, and says who may answer', () => {
  const text = noteText('a', Array.from({ length: 7 }, (_, index) => ({ title: `Run: ${index}`, ownerOnly: index === 0 })));
  assert.match(text, /- Run: 0 \(only the owner may answer\)\n- Run: 1 \(an Editor/);
  assert.match(text, /- Run: 4 [^\n]+\n- and 2 more\n/);
});
