// A session of a real server that people talk to: what they send, how the agent routes it, and whether a push asks. The
// remote is a bare repository in a folder of the test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { idOf, Request, type RequestId, type SessionId, ThingsList, until, uuidv7, withAbortSignal, withTicks } from '@earendil-works/pi-roam/v1';
import { TemplatesKind } from '@earendil-works/pi-roam/v1/prompt';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { AgentConversation } from '@earendil-works/pi-roam/v1/sessions';
import { Things } from '@earendil-works/pi-roam/v1/server';
import type { PagePerson } from '@earendil-works/pi-roam/v1/testing';
import { people } from '../../approvals/test/people.ts';
import { callAnswer, context, eventually, type Result, script, World } from '../../guards/test/world.ts';
import { ROUTE_TOOL, RoutingToolsKind } from '../contract.ts';

type Entry = { readonly id: number; readonly kind: string; readonly model?: readonly { role: string; content?: unknown; sections?: Record<string, string> }[] };

export const PUSH = callAnswer('bash', { command: 'git push origin main' });
export const ask = (question: string, choices: readonly string[]) => script(`return await tools.pi__things__workspace__ask(${JSON.stringify({ question, choices })})`);

/** Routes the message with the text `quote` once the test has told its ID (`talk.say` does). */
export const route = (quote: string, more: object = {}) => script(`for (;;) {
  const { output } = await tools.bash({ command: ${JSON.stringify(`cat ids/${key(quote)} || sleep 0.1`)} });
  if (/^\\d+\\s*$/.test(output)) return await tools.${ROUTE_TOOL}({ intent: "implement", scope: "The task", requestQuote: ${JSON.stringify(quote)}, requestId: output.trim(), ...${JSON.stringify(more)} });
}`);
const key = (text: string) => Buffer.from(text).toString('hex').slice(0, 80);

/**
 * The clock of the kit's copy under test, by which templates have to be off for a minute: `ahead` milliseconds before the
 * real one. Each look at it leaves a mark, and the kit looks when it learns that templates are off.
 */
class Clock {
  #ahead = '';
  #looks = '';
  readonly prepare = async (world: World): Promise<void> => {
    const folder = await world.newFolder('clock');
    [this.#ahead, this.#looks] = [join(folder, 'ahead'), join(folder, 'looks')];
    writeFileSync(this.#ahead, '0');
    writeFileSync(this.#looks, '');
    const worker = join(world.kit, 'worker.ts');
    const text = await readFile(worker, 'utf8');
    const clock = `() => { appendFileSync(${JSON.stringify(this.#looks)}, '.'); return performance.now() + Number(readFileSync(${JSON.stringify(this.#ahead)}, 'utf8')); }`;
    const changed = `import { appendFileSync, readFileSync } from 'node:fs';\n${text.replace('noteTypedMessages(self)', () => `noteTypedMessages(self, ${clock})`)}`;
    assert.ok(changed.includes(clock));
    await writeFile(worker, changed);
  };
  pass(ms: number): void {
    writeFileSync(this.#ahead, String(Number(readFileSync(this.#ahead, 'utf8')) + ms));
  }
  /** Runs `change` and waits until the kit looked at the clock because of it. */
  async seen<T>(change: () => Promise<T>): Promise<T> {
    const looks = () => readFileSync(this.#looks, 'utf8').length;
    const before = looks();
    const result = await change();
    await eventually('the kit looked at the clock', () => looks() > before);
    return result;
  }
}

/**
 * Holds the server's last look at the refuse switch before a push that runs on the owner's words: the one after the second
 * look at whose words they are.
 */
class LastLook {
  #folder = '';
  #file = (name: string) => join(this.#folder, name);
  readonly prepare = async (world: World): Promise<void> => {
    this.#folder = await world.newFolder('last-look');
    const path = join(world.kit, 'hosts/roam/approvals/server-part.ts');
    const text = await readFile(path, 'utf8');
    const said = 'ownerSaid: async ({ person, at }, ctx) => ';
    const refusing = 'refusing: (_args, ctx) => questions.refusing({}, ctx),';
    for (const part of [said, refusing]) assert.equal(text.split(part).length, 2, part);
    await writeFile(path, `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';\n${text
      .replace(said, () => `${said}(existsSync(${JSON.stringify(this.#file('hold'))}) ? appendFileSync(${JSON.stringify(this.#file('hold'))}, '.') : undefined, true) && `)
      .replace(refusing, () => `refusing: async (_args, ctx) => {
        while (existsSync(${JSON.stringify(this.#file('hold'))}) && readFileSync(${JSON.stringify(this.#file('hold'))}, 'utf8').length > 1) {
          writeFileSync(${JSON.stringify(this.#file('held'))}, '');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return questions.refusing({}, ctx);
      },`)}`);
  };
  /** Runs `during` while that look is held. */
  async held(start: () => Promise<void>, during: () => Promise<void>): Promise<void> {
    writeFileSync(this.#file('hold'), '');
    try {
      await start();
      await eventually('the last look is held', () => existsSync(this.#file('held')));
      await during();
    } finally {
      rmSync(this.#file('hold'), { force: true });
    }
  }
}

export async function talkingWorld(templates: 'on' | 'off'): Promise<{ world: World; talk: ReturnType<typeof talkIn> & { readonly lastLook: LastLook } }> {
  const clock = new Clock();
  const lastLook = new LastLook();
  const world = await World.start({ questions: 'open', prepare: async (made) => {
    await clock.prepare(made);
    await lastLook.prepare(made);
  } });
  try {
    await world.proveFolders();
    const remote = await world.newFolder('remote');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: world.folder, stdio: 'pipe' });
    execFileSync('git', ['init', '--quiet', '--bare', remote]);
    git('init', '--quiet', '--initial-branch=main');
    git('remote', 'add', 'origin', remote);
    git('commit', '--quiet', '--allow-empty', '-m', 'first');
    await mkdir(join(world.folder, 'ids'));
    await mkdir(join(world.folder, '.pi/prompts'), { recursive: true });
    await writeFile(join(world.folder, '.pi/prompts/ship.md'), 'push main\n');
    const talk = { ...talkIn(world, clock), lastLook };
    if (templates === 'off') await talk.templates(false);
    return { world, talk };
  } catch (error) {
    await world.close();
    throw error;
  }
}

/** A little more than the minute templates have to be off. */
export const MINUTE = 61_000;

export function talkIn(world: World, clock: Clock) {
  const { as, ...others } = people(world);
  const entries = (session: SessionId, enough: (all: readonly Entry[]) => boolean, conversation?: ConversationKey): Promise<readonly Entry[]> => world.asOwner(async (ctx) => {
    const read = withTicks(await (conversation === undefined ? world.main(session, ctx) : ctx.get(AgentConversation, { session, conversation })), 'read')!;
    const all = (view: unknown) => (view as { entries?: readonly Entry[] } | null)?.entries ?? [];
    return all(await until(read.view, (view) => enough(all(view)), withAbortSignal(AbortSignal.timeout(60_000), ctx)));
  });
  const textOf = ({ model }: Entry) => {
    const content = model?.[0]?.content;
    return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? '') : [String(content ?? '')];
  };
  const talk = {
    ...others,
    as,
    entries,
    clock,
    /** A session whose worker has known for a minute that templates are off. */
    session: async (answers: readonly string[]): Promise<SessionId> => {
      const session = await clock.seen(async () => {
        const made = await world.session(answers);
        await world.asOwner(async (ctx) => { await world.main(made, ctx); });
        return made;
      });
      clock.pass(MINUTE);
      return session;
    },
    /** Sends a message as a person types it. The agent learns its ID as soon as it is in the conversation. */
    say: async (session: SessionId, text: string, { who = world.owner, whenBusy = 'steer' as 'steer' | 'followUp', stands = text } = {}): Promise<void> => {
      await as(who, async (ctx) => {
        await withTicks(await world.main(session, ctx), 'send')!.submit({ parts: [text], whenBusy, requestId: uuidv7() }, ctx);
      });
      void talk.tell(session, stands).catch(() => {});
    },
    /** Tells the agent the ID of the newest input with this text, once it is there. */
    tell: async (session: SessionId, text: string): Promise<number> => {
      const isIt = (entry: Entry) => entry.model?.[0]?.role === 'user' && textOf(entry).some((part) => part.trim() === text.trim());
      const { id } = (await entries(session, (all) => all.some(isIt))).findLast(isIt)!;
      const file = join(world.folder, 'ids', key(text));
      // Two may tell the same at once.
      const own = `${file}.${uuidv7()}`;
      await writeFile(own, `${id}\n`);
      await rename(own, file);
      return id;
    },
    /** Waits until the agent answered with `text`: every tool result so far. */
    heard: async (session: SessionId, text: string): Promise<readonly Result[]> => {
      await entries(session, (all) => all.some((entry) => entry.model?.[0]?.role === 'assistant' && textOf(entry).join('') === text));
      return world.results(session);
    },
    /** The newest text of a section in the agent's prompt. */
    section: async (session: SessionId, name: string): Promise<string | undefined> =>
      (await entries(session, () => true)).flatMap(({ model }) => model?.[0]?.sections?.[name] ?? []).at(-1),
    /** Waits for the question of the push, refuses it, and says who it was for. */
    refusePush: async (session: SessionId, answer = 'Done.'): Promise<void> => {
      const [question] = await others.asked(session);
      assert.equal(question!.input.text, 'git push origin main');
      await others.decline(question!.request);
      const results = await talk.heard(session, answer);
      assert.match(results.at(-1)!.text, /A person refused it/);
    },
    /** Answers a question of the agent. */
    reply: (request: RequestId, text: string, who = world.owner) =>
      as(who, async (ctx) => (await ctx.get(Request, { request })).answer!({ answer: { text } }, ctx)),
    /** Switches prompt templates on or off for all of Pi. */
    templates: (on: boolean) => world.asOwner(async (ctx) => {
      const workspace = await world.asServer(async (own) => (await own.get(Things, {})).pi({}, own));
      const { list } = await ctx.get(ThingsList, { workspace, kind: TemplatesKind.name, from: '' });
      const [row] = (await until(list, ({ rows }) => rows.length > 0, ctx)).rows;
      const thing = await ctx.get(TemplatesKind.contract, { workspace, thing: idOf(TemplatesKind, row!)! });
      await withTicks(thing, 'edit')!.set({ user: on, project: on }, ctx);
    }),
    /** Switches the workflow on or off for all of Pi. */
    workflow: (on: boolean) => world.asOwner(async (ctx) => {
      const workspace = await world.asServer(async (own) => (await own.get(Things, {})).pi({}, own));
      const { list } = await ctx.get(ThingsList, { workspace, kind: RoutingToolsKind.name, from: '' });
      const [row] = (await until(list, ({ rows }) => rows.length > 0, ctx)).rows;
      const thing = await ctx.get(RoutingToolsKind.contract, { workspace, thing: idOf(RoutingToolsKind, row!)! });
      await withTicks(thing, 'edit')!.switchTool({ tool: 'route', on }, ctx);
    }),
    /** What the agent got back for its last push. */
    lastPush: (results: readonly Result[]): string => results.findLast(({ tool }) => tool === 'bash')?.text ?? 'no push',
  };
  return talk;
}

export const PUSHED = /ran without a question, because the owner's own words named exactly this/;
export { type PagePerson, context };
