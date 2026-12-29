// Notices when a session with waiting calls is archived. Pi Roam closes its open questions then, but keeps a yes that was
// given already, and a restored session goes on where it stopped: without this, the call would run on a yes from before.
import { type Ctx, type PiRoamPrincipal, type Reference, type SessionId, until, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { callerKey, SessionAccess, type Things } from '@earendil-works/pi-roam/v1/server';
import type { QuestionStore } from './store.ts';

type Needs = { readonly questions: Reference<typeof QuestionStore>; readonly things: Reference<typeof Things> };

export class ArchivedSessions {
  readonly #followed = new Map<SessionId, AbortController>();
  #needs: { readonly needs: Needs; readonly ctx: Ctx<PiRoamPrincipal> } | undefined;

  /** Follows sessions until `ctx` ends, and returns only then; also for the calls that wait since before the server or the kit started. */
  async start(needs: Needs, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
    this.#needs = { needs, ctx };
    for (let after: string | undefined; ;) {
      const { rows, next } = await needs.questions.page({ limit: 200, ...(after === undefined ? {} : { after }) }, ctx);
      for (const { session } of rows) this.follow(session);
      if (next === undefined) break;
      after = next;
    }
    // What is looked up through `ctx` lives only as long as this call.
    await new Promise<void>((resolve) => ctx.abortSignal?.addEventListener('abort', () => resolve(), { once: true }));
  }

  /** `session` has a waiting call. */
  follow(session: SessionId): void {
    if (this.#needs === undefined || this.#followed.has(session)) return;
    const { needs, ctx } = this.#needs;
    const end = new AbortController();
    this.#followed.set(session, end);
    void this.#watch(session, needs, end.signal, ctx).catch((error: unknown) => {
      // Not followed any more, or the server or this version of the kit ends. Anything else is worth a report.
      if (!end.signal.aborted && ctx.abortSignal?.aborted !== true) console.error(`locbt.kit: session ${session} is not watched for its archive`, error);
    }).finally(() => {
      if (this.#followed.get(session) === end) this.#followed.delete(session);
    });
  }

  /** `session` has no waiting call any more. */
  release(session: SessionId): void {
    this.#followed.get(session)?.abort();
    this.#followed.delete(session);
  }

  async #watch(session: SessionId, { questions, things }: Needs, signal: AbortSignal, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
    const bound = withAbortSignal(signal, ctx);
    const access = await ctx.get(SessionAccess, { session, callerKey: callerKey({ kind: 'server' }) });
    try {
      for (;;) {
        // Nobody has access to an archived session, the server neither.
        await until(access.answer, (answer) => answer === null, bound);
        await until(access.state, (state) => state.kind === 'live', bound);
        const [place] = await things.archivedOf({ workspaces: [session] }, bound);
        if (access.answer.value === null && place?.archived !== false) await questions.archived({ session }, bound);
        await until(access.answer, (answer) => answer !== null, bound);
      }
    } finally {
      access.release();
    }
  }
}
