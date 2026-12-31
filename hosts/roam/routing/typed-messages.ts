// Keeps, for each message a person typed, that prompt templates were off when Pi Roam accepted it. A filled-in template
// replaces the typed words and nothing marks it, so this can only be known at that moment: never afterwards, and not for
// a message that came while nobody looked. Without this note the owner is asked, so every doubt here ends in no note.
import { type Context, type PiRoamPrincipal, type Reference, type StoreSelf, withTicks } from '@earendil-works/pi-roam/v1';
import { TemplatesKind } from '@earendil-works/pi-roam/v1/prompt';
import { HeldThings, type Holding, type OpenHarness, SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { acceptedIn } from './authority.ts';

/**
 * How long templates have to be off already. A message is filled in before it is accepted, and Pi Roam gives that ten
 * seconds at most: one that was filled in while they were on must not pass for one accepted while they were off.
 */
const OFF_FOR_MS = 60_000;

/** The switches of the templates the session's agents have; `undefined` when they have none, as Pi Roam itself decides. */
function switchesOf(holding: Holding | null | undefined) {
  // The slot of a kind holds only things of that kind.
  const nearest = holding?.things.get(TemplatesKind.name)?.at(-1)?.ref as Reference<typeof TemplatesKind.contract> | undefined;
  return nearest === undefined ? undefined : withTicks(nearest, 'read');
}

const areOn = (switches: ReturnType<typeof switchesOf>) => switches !== undefined && (switches.user.value !== false || switches.project.value !== false);

export function noteTypedMessages(self: StoreSelf<PiRoamPrincipal>): void {
  const held = self.registry(HeldThings);
  const harnesses = self.registry(SessionHarness);
  /** When templates were seen on last. What was before this code loaded into a running worker is unknown. */
  let onAt: number | undefined;
  const look = () => {
    if (areOn(switchesOf(held.value))) onAt = performance.now();
  };

  self.onLive(async (ctx) => {
    if (harnesses.value !== undefined) onAt = performance.now();
    let watches: { stop(): Promise<unknown> }[] = [];
    let watched: unknown;
    const follow = async (): Promise<void> => {
      look();
      const switches = switchesOf(held.value);
      if (switches?.user === watched) return;
      watched = switches?.user;
      await Promise.all(watches.map((watch) => watch.stop()));
      const started = switches === undefined ? [] : await Promise.all([switches.user.watch(ctx), switches.project.watch(ctx)]);
      for (const watch of started) watch.start(async () => look());
      watches = started;
      look();
    };
    const holdings = await held.watch(ctx);
    await follow();
    holdings.start(follow);
  });

  self.onLive(async (ctx) => {
    let detach: (() => void) | undefined;
    const attach = async (open: OpenHarness | undefined): Promise<void> => {
      detach?.();
      detach = open === undefined ? undefined : await observe(open, () => {
        look();
        return onAt === undefined || performance.now() - onAt > OFF_FOR_MS;
      }, ctx);
    };
    const opened = await harnesses.watch(ctx);
    await attach(harnesses.value);
    opened.start(async () => attach(harnesses.value));
  });
}

/** Follows the messages `durable` accepts from now on; `off`: whether templates are off, and were long enough. */
async function observe({ durable }: OpenHarness, off: () => boolean, ctx: Context): Promise<() => void> {
  /** The highest number of a message seen so far. A message with a lower one only goes on, such as out of the queue. */
  let highest = 0;
  let ready = false;
  const observation = durable.observeCommits({
    advance: ({ changes }) => {
      const at = Date.now();
      const added = changes.flatMap((change) => (change.type === 'submission' && change.value.id > highest ? [change.value.id] : []));
      if (added.length === 0) return;
      highest = Math.max(highest, ...added);
      if (!ready || !off()) return;
      for (const id of added) void durable.commit((tx) => acceptedIn(tx, id, at), ctx).catch(() => {});
    },
    end: () => {},
  });
  // Those before it that still wait or run: the others never change again.
  highest = Math.max(highest, ...(await durable.inspect(ctx)).submissions.map(({ id }) => id));
  ready = true;
  return () => observation.detach();
}
