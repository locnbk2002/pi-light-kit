// A time limit over a piece of work of many parts, such as a whole check: finding the folder, looking up files, and
// every guard.

import { type Context, withAbortSignal } from '@earendil-works/pi-roam/v1';

/** Milliseconds left; 0 or less when the time is up. */
export type TimeLeft = () => number;

/**
 * What `work` answers. Rejects after `ms`, or when `context` is stopped, also when `work` never answers; the context
 * `work` gets is stopped then too, so it starts nothing more. `what` names the work in the error.
 */
export async function within<T>(
  ms: number,
  context: Context,
  work: (limited: Context, left: TimeLeft) => Promise<T>,
  what = 'the check',
): Promise<T> {
  context.abortSignal?.throwIfAborted();
  const end = performance.now() + ms;
  const limit = new AbortController();
  const gaveUp = Promise.withResolvers<never>();
  const stopped = () => gaveUp.reject(context.abortSignal?.reason);
  context.abortSignal?.addEventListener('abort', stopped, { once: true });
  const timer = setTimeout(() => {
    const late = new Error(`${what} took longer than ${ms / 1000} seconds`);
    gaveUp.reject(late);
    limit.abort(late);
  }, ms);
  try {
    return await Promise.race([work(withAbortSignal(limit.signal, context), () => end - performance.now()), gaveUp.promise]);
  } finally {
    clearTimeout(timer);
    context.abortSignal?.removeEventListener('abort', stopped);
  }
}
