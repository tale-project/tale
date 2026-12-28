/**
 * Thrown by a job handler whose work is not ready yet — it throws only so
 * that the queue's backoff runs it again. The runner logs such an attempt as
 * a warning while retries are left, and reports it like any other failure
 * once the last one is used up.
 */
export class RetryLaterError extends Error {
  override name = 'RetryLaterError';
}
