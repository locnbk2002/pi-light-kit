// Keeps, for the newest message a person typed, that prompt templates were off when Pi Roam accepted it, and where the
// session worked. A filled-in template replaces the typed words and nothing marks it, so this can only be known at that
// moment: never afterwards, and not for a message that came while nobody looked. Without this note the owner is asked, so
// every doubt here ends in no note.
import type { Context, PiRoamPrincipal, StoreSelf } from '@earendil-works/pi-roam/v1';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import type { SubmissionId } from '@earendil-works/pi-roam/v1/worker';
import { HeldThings, type OpenHarness, SessionHarness, SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
import { noteIn } from './authority.ts';
import { switchesOf, templatesAreOff, templatesIn } from './held-switches.ts';

/**
 * How long templates have to be known as off already. A message is filled in before it is accepted, and Pi Roam gives
 * that ten seconds at most: one that was filled in while they were on must not pass for one accepted while they were off.
 */
const OFF_FOR_MS = 60_000;

/** `clock`: milliseconds that only go up. */
export function noteTypedMessages(self: StoreSelf<PiRoamPrincipal>, clock: () => number = () => performance.now()): void {
  const held = self.registry(HeldThings);
  const harnesses = self.registry(SessionHarness);
  const settings = self.registry(SessionSettings);
  /** Since when templates are known to be off, without a break. */
  let offSince: number | undefined;
  const look = () => {
    if (templatesAreOff(held.value)) offSince ??= clock();
    else offSince = undefined;
  };

  self.onLive(async (ctx) => {
    let watches: { stop(): Promise<unknown> }[] = [];
    let watched: { readonly ref: unknown; readonly user: unknown } | undefined;
    const follow = async (): Promise<void> => {
      const ref = templatesIn(held.value);
      const switches = switchesOf(ref);
      if (watched?.ref === ref && watched?.user === switches?.user) return look();
      watched = { ref, user: switches?.user };
      // Other switches: what was known of the ones before says nothing about these.
      offSince = undefined;
      await Promise.all(watches.map((watch) => watch.stop()));
      const values = switches === undefined ? [] : await Promise.all([switches.user.watch(ctx), switches.project.watch(ctx)]);
      for (const watch of values) watch.start(async () => look());
      const state = await ref?.state.watch(ctx);
      // The connection was lost or came back: what the switches were in between is not known.
      state?.start(async () => {
        offSince = undefined;
        look();
      });
      watches = state === undefined ? values : [...values, state];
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
        if (offSince === undefined || clock() - offSince <= OFF_FOR_MS) return undefined;
        const now = settings.value;
        if (now?.known !== true) return undefined;
        // The main conversation's own place goes before the session's.
        const own = now.conversations.get(now.main)?.location;
        return (own === undefined ? now.location : own) ?? undefined;
      }, ctx);
    };
    const opened = await harnesses.watch(ctx);
    await attach(harnesses.value);
    opened.start(async () => attach(harnesses.value));
  });
}

/** Follows the messages `durable` accepts from now on; `noted`: where the session works, if a message gets a note now. */
async function observe({ durable }: OpenHarness, noted: () => Location | undefined, ctx: Context): Promise<() => void> {
  /** The highest number of a message seen so far. A message with a lower one only goes on, such as out of the queue. */
  let highest: SubmissionId | 0 = 0;
  let ready = false;
  const observation = durable.observeCommits({
    advance: ({ changes }) => {
      const at = Date.now();
      const added = changes.flatMap((change) => (change.type === 'submission' && change.value.id > highest ? [change.value.id] : []));
      for (const id of added) if (id > highest) highest = id;
      const location = ready && added.length > 0 ? noted() : undefined;
      if (location === undefined) return;
      for (const submission of added) void durable.commit((tx) => noteIn(tx, { submission, at, location }), ctx).catch(() => {});
    },
    end: () => {},
  });
  // Those before it that still wait or run: the others never change again.
  for (const { id } of (await durable.inspect(ctx)).submissions) if (id > highest) highest = id;
  ready = true;
  return () => observation.detach();
}
