// A session of a real server that people talk to: what they send, how the agent routes it, and whether a push asks. The
// remote is a bare repository in a folder of the test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { idOf, Request, type RequestId, type SessionId, ThingsList, until, uuidv7, withAbortSignal, withTicks } from '@earendil-works/pi-roam/v1';
import { TemplatesKind } from '@earendil-works/pi-roam/v1/prompt';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { AgentConversation } from '@earendil-works/pi-roam/v1/sessions';
import { Things } from '@earendil-works/pi-roam/v1/server';
import type { PagePerson } from '@earendil-works/pi-roam/v1/testing';
import { people } from '../../approvals/test/people.ts';
import { callAnswer, context, type Result, script, World } from '../../guards/test/world.ts';
import { ROUTE_TOOL } from '../contract.ts';

type Entry = { readonly id: number; readonly kind: string; readonly model?: readonly { role: string; content?: unknown; sections?: Record<string, string> }[] };

export const PUSH = callAnswer('bash', { command: 'git push origin main' });
export const ask = (question: string, choices: readonly string[]) => script(`return await tools.pi__things__workspace__ask(${JSON.stringify({ question, choices })})`);

/** Routes the message with the text `quote` once the test has told its ID (`talk.say` does). */
export const route = (quote: string, more: object = {}) => script(`for (;;) {
  const { output } = await tools.bash({ command: ${JSON.stringify(`cat ids/${key(quote)} || sleep 0.1`)} });
  if (/^\\d+\\s*$/.test(output)) return await tools.${ROUTE_TOOL}({ intent: "implement", scope: "The task", requestQuote: ${JSON.stringify(quote)}, requestId: output.trim(), ...${JSON.stringify(more)} });
}`);
const key = (text: string) => Buffer.from(text).toString('hex').slice(0, 80);

export async function talkingWorld(templates: 'on' | 'off'): Promise<{ world: World; talk: ReturnType<typeof talkIn> }> {
  const world = await World.start({ questions: 'open' });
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
    const talk = talkIn(world);
    if (templates === 'off') await talk.templates(false);
    return { world, talk };
  } catch (error) {
    await world.close();
    throw error;
  }
}

export function talkIn(world: World) {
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
      await writeFile(`${file}.new`, `${id}\n`);
      await rename(`${file}.new`, file);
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
    /** What the agent got back for its last push. */
    lastPush: (results: readonly Result[]): string => results.findLast(({ tool }) => tool === 'bash')?.text ?? 'no push',
  };
  return talk;
}

export const PUSHED = /ran without a question, because the owner's own words named exactly this/;
export { type PagePerson, context };
