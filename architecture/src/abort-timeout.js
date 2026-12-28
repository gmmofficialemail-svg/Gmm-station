/**
 * Bounded-wait abort signal backed by a regular (ref'd) timer.
 *
 * AbortSignal.timeout()'s timer does not keep the Node 20 event loop
 * alive: a fetch that only settles on abort can leave the promise
 * pending after the loop resolves, cancelling the caller instead of
 * timing out. A plain setTimeout keeps the loop alive until it fires
 * or is cleared, so the timeout always lands. Fail closed, bounded.
 */
export async function withAbortTimeout(timeoutMs, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error(`timeout after ${timeoutMs}ms`);
    error.name = 'TimeoutError';
    controller.abort(error);
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
