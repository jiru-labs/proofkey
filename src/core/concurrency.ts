/**
 * Runs `run` over `items`, at most `limit` at a time, and answers in order.
 *
 * Used for the live check's per-sentence fallback, where each answer is the
 * checked sentence. A request that failed has no answer, and there is no way
 * to say "not checked" for one sentence that a content script already
 * installed understands: it caches every answer it is handed as the checked
 * sentence, so the original text in its place showed as clean. So one failure
 * fails the whole batch, which those scripts leave unchecked and try again; no
 * request starts after it, since its answer would be thrown away. A cancelled
 * check is rethrown as it is.
 */
export async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<string>,
): Promise<string[]> {
  const results = new Array<string>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]!);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        if (!failed) firstError = error;
        failed = true;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
  return results;
}
