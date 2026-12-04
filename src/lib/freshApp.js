// Make the NEXT page run the current app (2026-12-04).
//
// The service worker keeps the app a person last loaded and serves it for every
// page until they tap "Update" (registerType 'prompt', vite.config.js). /auth/
// pages skip it (navigateFallbackDenylist), so the sign-in page itself is always
// current, but the page it sends you to is not. On prod, Dec 4, two school
// contacts opening their first portal invite signed in fine and then landed in an
// app from before the partner portal existed: it read "/partner" as a provider
// name, showed nothing, and one of them went on to create a provider account.
//
// So the sign-in page calls this before it lets anyone tap "Sign in": it checks
// for a newer worker and, if one is waiting, tells it to take over. The PWA
// client (PwaUpdateToast's registerSW) then reloads the sign-in page, which is
// harmless there because nothing has been signed in yet. Bounded: if anything
// is slow or missing, the person is never kept waiting past `timeoutMs`.

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for a worker that is installing to finish (or give up). */
function installed(worker, ms) {
  if (!worker || worker.state !== 'installing') return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => {
      const onChange = () => {
        if (worker.state !== 'installing') { worker.removeEventListener?.('statechange', onChange); resolve(); }
      };
      worker.addEventListener?.('statechange', onChange);
    }),
    settle(ms),
  ]);
}

/**
 * Resolves 'none' (no service worker), 'current' (nothing newer), 'activated'
 * (a newer app took over) or 'timeout'. Never rejects.
 */
export async function activateWaitingApp({ timeoutMs = 5000, sw = globalThis.navigator?.serviceWorker } = {}) {
  if (!sw?.getRegistration) return 'none';
  const work = (async () => {
    const reg = await sw.getRegistration();
    if (!reg) return 'none';
    try { await reg.update(); } catch { /* offline or blocked: use what is there */ }
    await installed(reg.installing, timeoutMs);
    const waiting = reg.waiting;
    if (!waiting) return 'current';
    const tookOver = new Promise((resolve) => sw.addEventListener('controllerchange', () => resolve('activated'), { once: true }));
    waiting.postMessage({ type: 'SKIP_WAITING' });
    return tookOver;
  })().catch(() => 'current');
  return Promise.race([work, settle(timeoutMs).then(() => 'timeout')]);
}
