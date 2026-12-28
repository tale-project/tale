/**
 * Concurrency with SERIAL verdicts: independent reads start together, and
 * the caller unwraps their settled results in the order the sequential code
 * awaited them — so refusal precedence and error surfaces stay what they
 * were (a later read's failure never preempts an earlier read's refusal),
 * and a discarded branch's rejection is already captured, never unhandled.
 */

/** `promise`, settled: it never rejects. */
export function settled<T>(
  promise: Promise<T>,
): Promise<PromiseSettledResult<T>> {
  return promise.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  );
}

/** The value of a settled read, or its rejection thrown — at the point the
 * sequential code would have awaited it. */
export function unwrap<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}
