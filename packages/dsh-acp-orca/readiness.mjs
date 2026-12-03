export function createStartupReadyGate(ctx) {
  const appReady = typeof ctx?.get === 'function' ? ctx.get('appReady') : undefined;
  const waiters = new Set();
  let settled = false;
  let disposed = false;
  let releaseWaiters;
  const readyPromise = new Promise((resolve) => {
    releaseWaiters = resolve;
  });
  const markReady = () => {
    if (disposed) return;
    settled = true;
    releaseWaiters();
  };

  // DSH may call markReady before onReady returns if startup has committed.
  let cancelAppReady;
  if (typeof appReady?.onReady === 'function') cancelAppReady = appReady.onReady(markReady);
  else markReady();

  // One subscription lets aborted waiters detach even if DSH never commits.
  void readyPromise.then(() => {
    for (const wake of waiters) wake();
  });

  return {
    get isReady() {
      return settled && !disposed;
    },

    async wait(signal, onDisposedError) {
      const disposedError = () => onDisposedError?.() ?? new Error('the ACP bridge has been disposed');
      const abortError = () => signal.reason ?? new Error('request aborted while waiting for startup readiness');
      if (disposed) throw disposedError();
      if (settled) return;
      if (signal?.aborted) throw abortError();

      await new Promise((resolve, reject) => {
        const cleanup = () => {
          waiters.delete(wake);
          signal?.removeEventListener('abort', abort);
        };
        const wake = () => {
          cleanup();
          resolve();
        };
        const abort = () => {
          if (settled || disposed) return wake();
          cleanup();
          reject(abortError());
        };
        waiters.add(wake);
        signal?.addEventListener('abort', abort, { once: true });
      });

      if (disposed) throw disposedError();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (typeof cancelAppReady === 'function') cancelAppReady();
      } catch {
        // A cancellation failure must still wake waiting RPCs.
      } finally {
        cancelAppReady = undefined;
        releaseWaiters();
      }
    },
  };
}
