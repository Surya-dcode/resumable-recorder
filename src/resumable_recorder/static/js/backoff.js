/**
 * Exponential backoff with jitter.
 *
 * attempt 1 waits about baseMs, attempt 2 about 2 * baseMs, and so on, capped
 * at maxMs. `jitter` (0..1) is the share of the delay that is randomised, so
 * many tabs that lost the network together do not all retry at the same instant.
 */
export function backoffDelay(
  attempt,
  { baseMs = 1000, maxMs = 30_000, jitter = 0.5, random = Math.random } = {},
) {
  const n = Math.max(1, Math.floor(attempt));
  const full = Math.min(maxMs, baseMs * 2 ** (n - 1));
  const spread = full * jitter;
  return Math.round(full - spread + spread * random());
}
