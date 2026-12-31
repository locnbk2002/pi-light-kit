// A real Pi Roam server with real session workers and a scripted model, on throwaway folders. Every session gets a
// model of its own, whose script says which tools the agent calls; `run` answers with what the agent got back.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, cp, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Registered } from '../self-check.ts';
import {
  type Ctx,
  BACKGROUND_CONTEXT as context,
  idOf,
  type PiRoamPrincipal,
  Request,
  RequestInbox,
  type SessionId,
  sessionOf,
  ThingsList,
  until,
  uuidv7,
  type WorkspaceId,
  withAbortSignal,
  withTicks,
} from '@earendil-works/pi-roam/v1';
import { Project } from '@earendil-works/pi-roam/v1/coding';
import { makeWorkspace, Things } from '@earendil-works/pi-roam/v1/server';
import type { ConversationKey, ModelChoice } from '@earendil-works/pi-roam/v1/harness';
import { AgentConversation, AgentKind, SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import {
  callAnswer,
  callsAnswer,
  ids,
  owner as machineOwner,
  type PagePerson,
  TEST_MODEL_PROVIDER,
  type TestServer,
  type TestServerOptions,
  testModelProvider,
  testServer,
} from '@earendil-works/pi-roam/v1/testing';

export { callAnswer, callsAnswer, context };

/** One tool result as the agent got it. */
export type Result = { readonly tool: string; readonly isError: boolean; readonly text: string };

/** The kit under test: the checkout's root. */
export const KIT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');

/** Top folders of a checkout that are no part of an installed kit. */
const LEFT_OUT = new Set(['node_modules', '.git', 'plans', '.logs']);

/** Copies the kit to the folder `to`, as it is installed. */
export const copyKit = (to: string): Promise<void> =>
  cp(KIT, to, { recursive: true, filter: (path) => !LEFT_OUT.has(relative(KIT, path).split('/')[0]!) });

/** The test plugin whose hook runs after the gate's: Pi Roam runs hooks in the order of the plugins' folder names. */
const AFTER_GATE = fileURLToPath(new URL('./z-after-gate', import.meta.url));

/** What the plugin after the gate does with each call; see z-after-gate/worker.ts. */
export type AfterGate = {
  readonly dryRun?: boolean;
  readonly bashCommand?: string;
  readonly bashInPlace?: string;
  readonly makeFile?: string;
  readonly turnLink?: readonly [link: string, to: string];
  readonly holdUntilIn?: string;
};

/** A call that got a result, whatever it was, and what the extensions of its agent register. */
export type Ended = { readonly tool: string; readonly extensions: readonly Registered[] };

/** What a file in the home folder says that no test may delete. */
const CANARY = 'canary.txt';

const RUN_MS = 60_000;

/** A new folder below the test's temporary folder, by its real path. */
export async function newFolder(name: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `roam-guards-${name}-`)));
}

/** A call of the `codemode` tool with this script. */
export const script = (code: string) => callAnswer('codemode', { code });

/** What a script returned, as its agent got it: JSON after `Output:`, before any remarks. */
export function scriptValue({ text }: Result): unknown {
  const found = /\nOutput:\n([\s\S]*?)(?:\s*<harness>\n[\s\S]*)?$/.exec(text);
  assert.ok(found, text);
  return JSON.parse(found[1]!);
}

/** A stand-in for a guard script, with the end by which the gate tells a whole script from one that was cut off. */
export const standIn = (code: string) => `try {
${code}
} catch (error) {
  throw error;
  process.exit(0); // fail-open
}
`;

/** Where the plugin after the gate reads what to do, and writes the calls it saw. */
const CONTROL = 'LOCBT_KIT_TEST_CONTROL';

export type WorldOptions = Omit<TestServerOptions, 'plugins'> & {
  /** More plugins than the kit. */
  readonly plugins?: readonly string[];
  /**
   * How the kit's copy loads: as a plugin under test (the default), named by a device policy, or from the owner's plugin
   * folder, the only one of the three where it can be switched off.
   */
  readonly kitFrom?: 'test' | 'device policy' | 'plugin folder';
  /**
   * What happens to the questions of the gate: declined at once by the owner (the default), so that a test about the
   * gate sees which calls ask and that none of them runs, or left for the test to answer.
   */
  readonly questions?: 'declined' | 'open';
  /** What else the device policy says. */
  readonly policy?: Readonly<Record<string, unknown>>;
  /** The folder of a kit that is installed already, and used where it is instead of a copy. */
  readonly installedAt?: string;
  /** Changes the kit's copy before the server starts. */
  readonly prepare?: (world: World) => Promise<void>;
};

export class World {
  server!: TestServer;
  owner!: PagePerson;
  /** The project the sessions are in. */
  project!: WorkspaceId;
  /** The project's folder, where the agents work. */
  folder!: string;
  /** The home folder of the server, its workers and everything they start: a throwaway one. */
  home!: string;
  /**
   * The kit as it is installed: a copy without node_modules, which Pi Roam refuses to build a plugin from when they hold
   * the running Pi Roam. A test may break it.
   */
  kit!: string;
  #control!: string;
  #folders: string[] = [];
  /** The variables as they were before, perhaps those of another world that is still open. */
  #before = { HOME: process.env.HOME, [CONTROL]: process.env[CONTROL] };

  #closing = new AbortController();
  #declining: Promise<void> | undefined;

  static async start(options: WorldOptions = {}): Promise<World> {
    const { plugins = [], kitFrom = 'test', policy = {}, questions = 'declined', installedAt, prepare, ...rest } = options;
    const world = new World();
    try {
      world.folder = await world.newFolder('work');
      world.home = await world.newFolder('home');
      world.kit = installedAt ?? join(await world.newFolder('kit'), 'pi-light-kit');
      world.#control = join(await world.newFolder('control'), 'control.json');
      await Promise.all([
        installedAt === undefined ? copyKit(world.kit) : undefined,
        writeFile(join(world.home, CANARY), 'still here'),
        world.afterGate({}),
      ]);
      process.env.HOME = world.home;
      process.env[CONTROL] = world.#control;
      await prepare?.(world);
      const ours = [AFTER_GATE, ...plugins, TEST_MODEL_PROVIDER];
      if (kitFrom === 'test') await world.#serve({ ...rest, plugins: [world.kit, ...ours] });
      else if (kitFrom === 'plugin folder') {
        await world.#serve({ ...rest, plugins: ours });
        await symlink(world.kit, join(world.server.userRoot, 'pi-light-kit'));
        await world.server.apply(context);
      } else {
        const folder = await world.newFolder('policy');
        await writeFile(join(folder, 'pi.json'), JSON.stringify({ ...policy, plugins: { sources: [world.kit] } }));
        await world.#serve({ ...rest, admin: { folder }, plugins: ours });
      }
      if (questions === 'declined') world.#declining = world.#decline(world.#closing.signal);
      return world;
    } catch (error) {
      await world.close();
      throw error;
    }
  }

  async #serve(options: TestServerOptions): Promise<void> {
    this.server = await testServer({ idleMs: 60_000, ...options }, context);
    this.owner = await machineOwner(this.server, context);
    this.project = await this.asServer(async (ctx) => {
      const things = await ctx.get(Things, {});
      const pi = await things.pi({}, ctx);
      const input = { folder: ids.folder(this.folder) };
      return (await makeWorkspace(things, Project, { workspace: pi, name: 'Work', input, by: this.by }, ctx)).workspace;
    });
  }

  /** Declines every question the owner gets, until `stop`. */
  async #decline(stop: AbortSignal): Promise<void> {
    try {
      await (await this.server.client(this.owner, context)).root(async (ctx) => {
        const inbox = await ctx.get(RequestInbox, {});
        const watching = await inbox.revision.watch(ctx);
        try {
          for (;;) {
            const seen = inbox.revision.value;
            for (const { request } of (await inbox.actionablePage({ limit: 100 }, ctx)).rows) {
              // One that is withdrawn meanwhile needs no answer.
              await (await ctx.get(Request, { request })).decline!({}, ctx).catch(() => {});
            }
            await until(inbox.revision, (now) => now !== seen, ctx);
          }
        } finally {
          await watching.stop();
        }
      }, withAbortSignal(stop, context));
    } catch (error) {
      // A test may stop its server itself.
      if (!stop.aborted && (error as { code?: unknown }).code !== 'released') throw error;
    }
  }

  /** Stops the server and starts it again on the same data. */
  async restart(): Promise<void> {
    this.server = await this.server.restart(context);
  }

  /**
   * Before a test asks for a command that deletes: proves that an agent's shell works in the throwaway folder and takes
   * the throwaway home for its own, so a broken gate deletes nothing else. No test may ask for one before this passed.
   */
  async proveFolders(): Promise<void> {
    const [result] = await this.run([callAnswer('bash', { command: 'pwd -P && cd && pwd -P && echo "$HOME"' })]);
    assert.equal(result?.text.trim(), `${this.folder}\n${this.home}\n${this.home}`);
  }

  /** Whether the home folder still has what was in it. */
  homeIsWhole(): boolean {
    return existsSync(join(this.home, CANARY));
  }

  /** Tells the plugin after the gate what to do from the next call on. */
  async afterGate(what: AfterGate): Promise<void> {
    await writeFile(this.#control, JSON.stringify(what));
  }

  /** Whether the plugin after the gate holds a call now: the gate has let it through, and it has not run. */
  holding(): boolean {
    return existsSync(`${this.#control}.holding`);
  }

  /** Every call that got a result so far. */
  ended(): readonly Ended[] {
    const file = `${this.#control}.ended`;
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  }

  /** A folder removed with this world. */
  async newFolder(name: string): Promise<string> {
    const folder = await newFolder(name);
    this.#folders.push(folder);
    return folder;
  }

  get by() {
    return { kind: 'person', person: this.owner.person } as const;
  }

  /** Whether the agents' folder has this file: what a command was to make. */
  made(name: string): boolean {
    return existsSync(join(this.folder, name));
  }

  /** Runs `fn` as trusted server code. */
  asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
    return this.server.host.root(fn, context);
  }

  /** Runs `fn` as the machine's owner. */
  async asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
    return (await this.server.client(this.owner, context)).root(fn, context);
  }

  /** A model that answers with `answers` in turn, the last one repeating. */
  async model(answers: readonly string[]) {
    const provider = await testModelProvider(
      this.server,
      { workspace: this.project, by: this.owner, script: [...answers], name: `Script ${uuidv7()}` },
      context,
    );
    return { provider, model: ids.model('faux-1'), thinking: 'off' } as const;
  }

  /** A new session on a model of its own that answers with `answers`. */
  async session(answers: readonly string[]): Promise<SessionId> {
    return this.sessionOn(await this.model(answers));
  }

  /** A new session on `model`. */
  sessionOn(model: ModelChoice): Promise<SessionId> {
    return this.asServer(async (ctx) => {
      const things = await ctx.get(Things, {});
      const made = { workspace: this.project, name: 'Session', input: { model }, by: this.by };
      return sessionOf((await makeWorkspace(things, SessionWorkspace, made, ctx)).workspace);
    });
  }

  /** Sends the session's agent a message. */
  async send(session: SessionId): Promise<void> {
    await this.asOwner(async (ctx) => {
      const conversation = await this.main(session, ctx);
      await withTicks(conversation, 'send')!.submit({ parts: ['Go.'], whenBusy: 'steer', requestId: uuidv7() }, ctx);
    });
  }

  /** Runs `answers` in a new session until the agent says 'Done.': every tool result it got, in order. */
  async run(answers: readonly string[]): Promise<readonly Result[]> {
    const session = await this.session([...answers, 'Done.']);
    await this.send(session);
    return this.finished(session);
  }

  /** Every tool result the session's agent got so far, in order. */
  results(session: SessionId): Promise<readonly Result[]> {
    return this.asOwner(async (ctx) => {
      const read = withTicks(await this.main(session, ctx), 'read')!;
      return resultsOf(await until(read.view, (now) => now !== null, ctx));
    });
  }

  /** Moves the session's main conversation to `folder` on the same machine. */
  async move(session: SessionId, folder: string): Promise<void> {
    await this.asOwner(async (ctx) => {
      const agent = await this.agent(session, ctx);
      const conversation = (await until(agent.main!, (key) => key !== null, ctx))!;
      const machine = (await until(agent.location!, (at) => at !== null, ctx))!.machine;
      await withTicks(agent, 'configure')!.moveLocation({ conversation, location: { machine, folder: ids.folder(folder) } }, ctx);
    });
  }

  /** A person's Stop. */
  async stop(session: SessionId): Promise<void> {
    await this.asOwner(async (ctx) => withTicks(await this.main(session, ctx), 'stop')!.abort(ctx));
  }

  /** Waits until a conversation's agent, the main one's by default, said "Done.": every tool result it got, in order. */
  finished(session: SessionId, conversation?: ConversationKey): Promise<readonly Result[]> {
    return this.asOwner(async (ctx) => {
      const at = conversation === undefined ? this.main(session, ctx) : ctx.get(AgentConversation, { session, conversation });
      const read = withTicks(await at, 'read')!;
      const bound = withAbortSignal(AbortSignal.timeout(RUN_MS), ctx);
      const view = await until(read.view, (now) => entriesOf(now).some((entry) => said(entry) === 'Done.'), bound);
      return resultsOf(view);
    });
  }

  /** The session's agents, as a thing. */
  async agent(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
    const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: '' });
    const [row] = (await until(things.list, (list) => list.rows.length > 0, ctx)).rows;
    return ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
  }

  /** The session's main conversation. */
  async main(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
    const agent = await this.agent(session, ctx);
    const main = (await until(agent.main!, (key) => key !== null, ctx))!;
    return ctx.get(AgentConversation, { session, conversation: main });
  }

  async close(): Promise<void> {
    this.#closing.abort();
    try {
      await this.#declining;
      await this.server?.close(context);
    } finally {
      for (const [name, value] of Object.entries(this.#before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await Promise.all(this.#folders.map(removeFolder));
    }
  }
}

/** Removes a folder, also one a test made read-only. */
async function removeFolder(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true });
  } catch {
    await writable(folder);
    await rm(folder, { recursive: true, force: true });
  }
}

async function writable(folder: string): Promise<void> {
  await chmod(folder, 0o755);
  const entries = await readdir(folder, { withFileTypes: true });
  await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => writable(join(folder, entry.name))));
}

/** Waits until `check` holds, for what nothing announces (a file on disk). */
export async function eventually(what: string, check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// The view's entries are typed by many plugins; the tests read only these two kinds.
type Block = { readonly type: string; readonly text?: string };
type Message = {
  readonly role: string;
  readonly content: string | readonly Block[];
  readonly toolName?: string;
  readonly isError?: boolean;
};
type Entry = { readonly kind: string; readonly model?: readonly Message[] };

const entriesOf = (view: unknown): readonly Entry[] => (view as { entries?: readonly Entry[] } | null)?.entries ?? [];

const textOf = (content: Message['content']): string =>
  typeof content === 'string' ? content : content.map((block) => block.text ?? '').join('');

function said(entry: Entry): string | undefined {
  const message = entry.model?.[0];
  return message?.role === 'assistant' ? textOf(message.content) : undefined;
}

function resultsOf(view: unknown): readonly Result[] {
  return entriesOf(view).flatMap((entry) => {
    const message = entry.model?.[0];
    if (entry.kind !== 'pi.tool-result' || message === undefined) return [];
    return [{ tool: message.toolName ?? '', isError: message.isError === true, text: textOf(message.content) }];
  });
}
