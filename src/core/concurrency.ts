import { parseCheckReply } from './prompts';

/** One item's outcome: its answer, or why it has none. */
export type Settled<R> = { ok: true; value: R } | { ok: false; error: unknown };

/**
 * Runs `run` over `items`, at most `limit` at a time, and answers in order,
 * one outcome per item.
 *
 * Used for the live check's per-sentence fallback, where each answer is the
 * checked sentence. A request that failed is that sentence's outcome and the
 * others still run: failing the whole batch for one 429 threw away every
 * sentence that had been checked. A cancelled check is rethrown as it is, and
 * no request starts after it.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<Settled<R>[]> {
  const results = new Array<Settled<R>>(items.length);
  let next = 0;
  let cancelled = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!cancelled && next < items.length) {
      const index = next++;
      try {
        results[index] = { ok: true, value: await run(items[index]!) };
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          cancelled = true;
          throw error;
        }
        results[index] = { ok: false, error };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

export interface SentenceChecks {
  /** One per sentence; an unchecked sentence keeps its own text. */
  corrections: string[];
  /** Indices of the sentences no model read. */
  unchecked: number[];
  /** Why the first unchecked one was not, when any was. */
  error?: unknown;
}

/**
 * Puts the per-sentence answers back together. An answer of `undefined` is a
 * reply that could not be read, which checked nothing either. Each sentence
 * without an answer keeps its own text in `corrections` and is listed in
 * `unchecked`, so the page leaves it pending instead of showing it clean.
 *
 * When no sentence was checked there is nothing to keep, and the batch fails
 * with the first error, as one failed request did before.
 */
export function collectSentenceChecks(sentences: string[], outcomes: Settled<string | undefined>[]): SentenceChecks {
  const corrections: string[] = [];
  const unchecked: number[] = [];
  let failure: unknown;
  sentences.forEach((sentence, index) => {
    const outcome = outcomes[index];
    if (outcome?.ok && outcome.value !== undefined) {
      corrections.push(outcome.value);
      return;
    }
    corrections.push(sentence);
    unchecked.push(index);
    if (outcome && !outcome.ok && failure === undefined) failure = outcome.error;
  });
  if (unchecked.length === 0) return { corrections, unchecked };

  // A request that failed says more than a reply that could not be read.
  const error = failure ?? new Error('The model answered in a form ProofKey could not read.');
  if (unchecked.length === sentences.length) throw error;
  return { corrections, unchecked, error };
}

/** A reply's text without the "1." a model may or may not have put in front. */
export function stripNumbering(text: string): string {
  return text.trim().replace(/^\s*1\s*[.)](?:\s+|$)/, '');
}

/**
 * Reads the reply to one sentence of the per-sentence fallback, the way the
 * one-sentence batch reads it: numbered or not, the reply is the correction. A
 * model asked about one sentence often leaves the number off, and reading only
 * numbered replies left every such sentence unchecked, and the whole check
 * failed when all were. An empty reply checked nothing: `undefined`, which
 * `collectSentenceChecks` lists as unchecked.
 */
export function readSingleCheck(reply: string): string | undefined {
  const correction = parseCheckReply(reply, 1)?.[0] ?? stripNumbering(reply);
  return correction.trim() ? correction : undefined;
}

/**
 * Reads the reply to a batch check: one correction per sentence, `undefined`
 * for one the reply did not check, or `null` when the model broke the numbered
 * contract and the batch goes one sentence at a time.
 *
 * An empty correction would reach the page as a deletion of the whole sentence,
 * underlined and one click away. One sentence has nothing to fall back to, so
 * it is read like a fallback reply: blank, or a bare "1.", checked nothing. In
 * a longer batch a blank line means the numbers no longer say which sentence a
 * line is about, often because one line answered two, so the batch is retried
 * one sentence at a time.
 */
export function readBatchCheck(reply: string, count: number): (string | undefined)[] | null {
  if (count === 1) return [readSingleCheck(reply)];
  const parsed = parseCheckReply(reply, count);
  if (!parsed || parsed.some((correction) => !correction.trim())) return null;
  return parsed;
}
