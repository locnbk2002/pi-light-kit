import type { Context } from '@earendil-works/pi-roam/v1';

/** Waits `ms`, or until `context` is stopped. */
export const pause = (ms: number, { abortSignal }: Context): Promise<void> => new Promise((resolve) => {
  const done = () => {
    clearTimeout(timer);
    abortSignal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  abortSignal?.addEventListener('abort', done, { once: true });
  if (abortSignal?.aborted === true) done();
});
