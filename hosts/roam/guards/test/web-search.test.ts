// The web search of the optional plugin `locbt.web-search`, for which a stand-in is here: what the gate lets through to it
// without asking anybody, and what the agents read while the plugin is on, off and on again.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type SessionId, until, withAbortSignal, withTicks } from '@earendil-works/pi-roam/v1';
import { CodemodeKind, type ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { AgentConversation } from '@earendil-works/pi-roam/v1/sessions';
import { ids } from '@earendil-works/pi-roam/v1/testing';
import { Project } from '@earendil-works/pi-roam/v1/coding';
import { makeThing, makeWorkspace, Things } from '@earendil-works/pi-roam/v1/server';
import { ControlPlugins } from '@earendil-works/pi-roam/v1/control';
import { people } from '../../approvals/test/people.ts';
import { questionCheck, searchProblem } from '../question-check.ts';
import { PROBE } from '../self-check.ts';
import { WEB_SEARCH } from '../tool-rules.ts';
import { callAnswer, context, eventually, KIT, script, scriptValue, World } from './world.ts';

const PLUGIN = fileURLToPath(new URL('./web-search', import.meta.url));
const SECRET = `sk-${'a1B2c3D4'.repeat(6)}`;
const searches = (args: object) => script(`return await tools.${WEB_SEARCH}(${JSON.stringify(args)})`);

let world: World;
let reached: string;
/** The questions that reached the tool so far. */
const questions = (): readonly string[] => (existsSync(reached) ? readFileSync(reached, 'utf8').trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)) : []);

before(async () => {
  world = await World.start({ prepare: async (made) => {
    reached = join(await made.newFolder('searches'), 'questions');
    process.env.LOCBT_KIT_TEST_SEARCHES = reached;
  } });
  // Where a person installs it, so that it can be switched off.
  await symlink(PLUGIN, join(world.server.userRoot, 'web-search'));
  await world.server.apply(context);
});
afterEach(async () => {
  writeFileSync(reached, '');
  await world.afterGate({});
  assert.deepEqual(world.server.errors, []);
});
after(() => world?.close());

test('the question is checked as the search script checks it, and only a question that was checked passes', () => {
  const check = questionCheck(KIT);
  assert.equal(searchProblem({ question: 'How long do OAuth tokens live?' }, check), undefined);
  for (const [args, says] of [
    [{ question: `Why does ${SECRET} not work?` }, /seems to contain a secret/], [{ question: '  ' }, /The question is empty/], [{ question: 'a'.repeat(2_001) }, /too long/],
    [{}, /The question is empty/], [{ question: ['q'] }, /The question is empty/], [{ question: { text: SECRET } }, /The question is empty/],
    [{ question: 'q', note: SECRET }, /a question and nothing else/],
  ] as const) {
    const problem = searchProblem(args as never, check)!;
    assert.match(problem, says);
    assert.ok(!problem.includes(SECRET));
  }
  // Without a kit there is no check, and one that fails lets nothing through.
  const answers = [undefined, false, true, '', {}, { code: 'refused' }, { message: '' }, { message: 1 }, { message: undefined }, []];
  for (const broken of [questionCheck('/nowhere'), () => { throw new Error(SECRET); }, ...answers.map((answer) => () => answer as never)]) {
    assert.match(searchProblem({ question: 'q' }, broken)!, /^The check for secrets did not run, so nothing was sent\. Do not try again\./);
  }
});

test('a search runs without asking anybody, and one that holds a secret, nothing or more than a question does not reach the tool', async () => {
  const [found, ...refused] = await world.run([
    searches({ question: 'What is new?' }), searches({ question: `Is ${SECRET} valid?` }), searches({ question: ' ' }), searches({ question: 'q', more: 'x' }),
  ]);
  assert.match(found!.text, /Output:\nFound\./);
  for (const { isError, text } of refused) {
    assert.equal(isError, true, text);
    // What the tool does not take, Pi Roam refuses before the gate is asked.
    assert.match(text, /locbt__web_search__search did not run\. |more: unknown field/);
    assert.ok(!text.includes(SECRET) && !/person's approval/.test(text), text);
  }
  assert.deepEqual(questions(), ['What is new?']);
});

test('where approvals are automatic, a question with a secret is still refused, and no yes is given for it', async () => {
  const session = await world.session([callAnswer('bash', { command: 'env A=1 touch asked.txt' }), searches({ question: `Is ${SECRET} valid?` }), searches({ question: 'What is new?' }), 'Done.']);
  await people(world).automatic(session, true);
  await world.send(session);
  const [ordinary, secret, found] = await world.finished(session);
  // They are automatic: this one would have asked.
  assert.match(ordinary!.text, /Nobody was asked about this bash/);
  assert.equal(secret!.isError, true);
  assert.match(secret!.text, /locbt__web_search__search did not run\. The question seems to contain a secret/);
  assert.ok(!secret!.text.includes(SECRET) && !/Nobody was asked/.test(secret!.text), secret!.text);
  assert.match(found!.text, /Output:\nFound\./);
  assert.deepEqual(questions(), ['What is new?']);
});

test('a subagent that was given the namespace searches under the same check', async () => {
  const spawn = { name: 'finds', task: 'Go.', model: await world.model([searches({ question: 'What is new?' }), searches({ question: SECRET }), 'Done.']), tools: ['read', 'locbt__web_search'], once: true };
  await world.run([script(`return await tools.pi__subagents__tools__spawn(${JSON.stringify(spawn)})`)]);
  assert.deepEqual(questions(), ['What is new?']);
});

test('the name the search had in the kit is a tool that nobody reviewed', async () => {
  const [offered] = await world.run([script('return ALL_TOOLS.map(({ name }) => name).filter((name) => name.startsWith("locbt__"))')]);
  assert.deepEqual((scriptValue(offered!) as string[]).sort(), ['locbt__kit__routing__route', WEB_SEARCH]);
});

/** The kit's section in the prompt of `session`, as its agent read it last; `subagent`: as that one did. */
const kitText = (session: SessionId, subagent?: ConversationKey) => world.asOwner(async (ctx) => {
  const read = withTicks(await (subagent === undefined ? world.main(session, ctx) : ctx.get(AgentConversation, { session, conversation: subagent })), 'read')!;
  type Entry = { readonly model?: readonly { readonly sections?: Readonly<Record<string, string>> }[] };
  const { entries } = (await until(read.view, (view) => view !== null, withAbortSignal(AbortSignal.timeout(10_000), ctx))) as unknown as { readonly entries: readonly Entry[] };
  return entries.flatMap(({ model }) => model?.[0]?.sections?.['locbt-kit'] ?? []).at(-1)!;
});

test('agents are sent to the search only while it is there, and the gate works the same when it is not', async () => {
  const turn = (on: boolean) => world.asOwner(async (ctx) => (await ctx.get(ControlPlugins, {})).switch!({ plugins: ['locbt.web-search'], on }, ctx));
  /** What a new session reads, and what its calls get. */
  const look = async () => {
    const session = await world.session([callAnswer('bash', { command: PROBE }), callAnswer('bash', { command: 'git push' }), searches({ question: 'What is new?' }), 'Done.']);
    await world.send(session);
    const results = await world.finished(session);
    return { text: await kitText(session), results: results.map(({ text }) => text) };
  };
  for (const on of [true, false, true]) {
    await turn(on);
    const { text, results: [probe, push, search] } = await look();
    assert.match(probe!, /The self-check found every part of the gate\./);
    assert.match(push!, /needs a person's approval/);
    assert.doesNotMatch(text, /\{\{/);
    // Named in the call, in the tools for a subagent, and nowhere when it is off.
    assert.equal(text.match(/locbt__web_search\b/g)?.length ?? 0, on ? 1 : 0);
    assert.equal(text.includes(WEB_SEARCH), on);
    assert.equal(text.includes(NO_SEARCH), !on);
    assert.equal(/Found\./.test(search!), on, search);
  }
  assert.equal(questions().length, 2);
});

const NO_SEARCH = 'You have no tool for "WebSearch" or "search the web"';

test('a subagent with the namespace the search had in the kit reads that it has none, and works on', async () => {
  const spawn = { name: 'older', task: 'Go.', model: await world.model([callAnswer('bash', { command: 'echo ran > by-older.txt' }), 'Report.']), tools: ['read', 'bash', 'locbt__kit'] };
  const session = await world.session([script(`await tools.pi__subagents__tools__spawn(${JSON.stringify(spawn)}); return await tools.pi__subagents__tools__list({})`), 'Started.', 'Done.']);
  await world.send(session);
  const [started] = await world.finished(session);
  const { agents } = scriptValue(started!) as { agents: readonly { conversation: ConversationKey }[] };
  const text = await kitText(session, agents[0]!.conversation);
  assert.ok(text.includes(NO_SEARCH) && !text.includes('locbt__web_search'), text);
  await eventually('it worked on', () => world.made('by-older.txt'));
});

test('with code mode off, which the search needs, agents read that they have none', async () => {
  const { project } = world;
  world.project = await world.asServer(async (ctx) => {
    const things = await ctx.get(Things, {});
    const input = { folder: ids.folder(world.folder) };
    const { workspace } = await makeWorkspace(things, Project, { workspace: await things.pi({}, ctx), name: 'No code mode', input, by: world.by }, ctx);
    await makeThing(things, CodemodeKind, { workspace, name: 'Code mode', input: { enabled: false }, by: world.by }, ctx);
    return workspace;
  });
  try {
    const session = await world.session([callAnswer('bash', { command: 'echo works' }), searches({ question: 'What is new?' }), 'Done.']);
    await world.send(session);
    const [result] = await world.finished(session);
    assert.match(result!.text, /works/);
    const text = await kitText(session);
    assert.ok(text.includes(NO_SEARCH) && !text.includes('locbt__web_search'), text);
    assert.deepEqual(questions(), []);
  } finally {
    world.project = project;
  }
});

test('a kit whose check for secrets is broken lets no search through', async () => {
  const broken = await World.start({ plugins: [PLUGIN], prepare: async ({ kit }) => {
    const file = join(kit, 'scripts/web-search/question-check.mjs');
    await writeFile(file, (await readFile(file, 'utf8')).replace('export function questionProblem', 'export function renamed'));
  } });
  try {
    const [result] = await broken.run([searches({ question: 'What is new?' })]);
    assert.match(result!.text, /The check for secrets did not run, so nothing was sent/);
    assert.deepEqual(questions(), []);
  } finally {
    await broken.close();
  }
});
