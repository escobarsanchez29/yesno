/**
 * §40 — claim resilience under flaky RPC.
 *
 * The §39 click-test (4 Dec 00:45–00:52) needed FIVE manual claim
 * attempts during a flaky-RPC window: "Failed to fetch" twice,
 * "Nothing claimed — try again in a moment.", then a raw error, before
 * the 5th attempt succeeded. A transient RPC blip must not make the
 * user hammer the Claim button: the claim send now retries itself
 * with backoff, and shows honest in-flight state ("Claiming…
 * retrying (2 of 4)…") while it does.
 *
 * The retry must NEVER double-claim. A claim send can throw even
 * though the transaction landed (confirmation timeout while the RPC
 * is not answering — the §29 case, proven for buys in round 14):
 * before every retry, verifyLanded() re-reads the winning balance
 * on-chain, and a claim that already landed counts as success — no
 * second send. The caller supplies verifyLanded() from a fresh
 * fetchPosition read; claimLanded() is the pure comparison for it
 * (same shape as tradeLanded in lib/tradeOutcome.ts).
 *
 * Non-retryable errors are never retried: a user-rejected or
 * cancelled transaction, and insufficient funds, would fail the same
 * way again. Everything else (fetch failures, timeouts, 429s, RPC
 * errors, unknown errors) retries — the verify step makes even an
 * unknown error safe to retry, because a landed claim is detected
 * before the next send.
 *
 * Pure except for the sleep (injectable for tests), so
 * scripts/test-round-40.cjs can drive it without React or network.
 */

/** Total claim attempts: 1 send + 4 retries. The §39 click-test
 * needed 5 manual attempts (4 failures, then success), so the
 * automatic budget covers that exact window without letting a
 * genuinely-stuck claim spin for a minute. */
export const CLAIM_MAX_ATTEMPTS = 5;
/** Backoff between claim attempts — short, so the whole retry run
 * adds at most ~15s before the user sees a failure. */
export const CLAIM_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

/**
 * Did the claim land? After a claim the winning side's shares are
 * gone (paid out 1 coin each), so the winning balance is ~0. The
 * bar is a near-zero balance AND a real drop from before: a tiny
 * pre-claim balance (dust) must not count as "claimed" when it is
 * unchanged.
 */
export function claimLanded(
  beforeWinning: number,
  afterWinning: number | null,
): boolean {
  if (afterWinning === null) return false;
  if (afterWinning >= beforeWinning) return false;
  return afterWinning <= Math.min(0.05, beforeWinning * 0.1);
}

/**
 * Is this error worth retrying? False only for errors that would
 * fail the same way again: the user rejecting/cancelling the
 * transaction, or insufficient funds. "Already claimed" is
 * retryable here on purpose — verifyLanded() runs before any retry
 * and recognises it as landed, so it becomes a success, not a
 * second send.
 */
export function isRetryableClaimError(e: unknown): boolean {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const msg = raw.toLowerCase();
  if (
    /user rejected|rejected the request|user denied|user cancelled|transaction cancelled|\bcancelled\b|\bdenied\b/.test(
      msg,
    )
  ) {
    return false;
  }
  if (/insufficient/.test(msg)) return false;
  return true;
}

export interface ClaimRetryOptions {
  maxAttempts?: number;
  delaysMs?: number[];
  isRetryable?: (e: unknown) => boolean;
  /** Re-read the winning balance on-chain; true when the claim paid. */
  verifyLanded: () => Promise<boolean>;
  /** Called with the NEXT attempt number (2..maxAttempts) before it runs. */
  onRetry?: (attempt: number, maxAttempts: number) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface ClaimAttemptResult<T> {
  /** The send's return value, or null when the claim landed but the
   * send itself never resolved (verified via verifyLanded). */
  value: T | null;
  landed: boolean;
  attempts: number;
}

/**
 * Run a claim send with automatic retries. Returns on the first
 * success, or as soon as verifyLanded() says the claim already paid.
 * Throws the last error only after every attempt failed AND the
 * claim is verified not to have landed — the caller maps it with
 * friendlyErrorMessage() (lib/friendlyError.ts).
 */
export async function claimWithRetries<T>(
  send: () => Promise<T>,
  opts: ClaimRetryOptions,
): Promise<ClaimAttemptResult<T>> {
  const maxAttempts = opts.maxAttempts ?? CLAIM_MAX_ATTEMPTS;
  const delays = opts.delaysMs ?? CLAIM_RETRY_DELAYS_MS;
  const isRetryable = opts.isRetryable ?? isRetryableClaimError;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const value = await send();
      return { value, landed: true, attempts: attempt };
    } catch (e) {
      lastError = e;
      if (!isRetryable(e)) throw e;
      // The send may have landed while confirming (§29 case) — check
      // on-chain before any retry, so a retry can never double-claim.
      // A failed verify read counts as "not verified", never as landed.
      let landed = false;
      try {
        landed = await opts.verifyLanded();
      } catch {
        landed = false;
      }
      if (landed) return { value: null, landed: true, attempts: attempt };
      if (attempt >= maxAttempts) break;
      opts.onRetry?.(attempt + 1, maxAttempts);
      await sleep(delays[attempt - 1] ?? delays[delays.length - 1] ?? 1_000);
    }
  }
  throw lastError;
}
