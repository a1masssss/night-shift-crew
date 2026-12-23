/** How the wait before a retry grows from one attempt to the next. */
export interface BackoffOptions {
  /** The wait of attempt 0. */
  readonly base: number;
  /** What the wait is multiplied by for each later attempt; 1 keeps it the same. */
  readonly factor: number;
  /** The longest wait; `Number.POSITIVE_INFINITY` for none. */
  readonly cap: number;
}

/**
 * The wait of an exponential backoff before attempt number `attempt`, counted from 0:
 * `base * factor ** attempt`, at most `cap`. The same input always gives the same wait: no jitter.
 */
export function backoffDelay(options: BackoffOptions, attempt: number): number {
  return Math.min(options.cap, options.base * options.factor ** attempt);
}
