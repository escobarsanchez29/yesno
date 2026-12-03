/**
 * §36 — the BTC round page must never declare a round closed from a
 * STALE round record.
 *
 * The P0 bug (click-test 3 Dec 20:28–20:40): the round page showed
 * "Trading closed" for round 135 while it was live (20:24–20:39:29
 * WITA) and the home "Live now" strip showed the same round live.
 * The pipeline was healthy — the Worker, the cron, the on-chain
 * account and `marketState()` all agreed round 135 was live. What
 * went stale was the page's own `round` record: `useBtcRound`'s
 * Worker fetch has no timeout, so one hung fetch never reaches the
 * `finally` that schedules the next poll, freezing `round` on the
 * previous round forever — and the old `expired` derivation trusted
 * that stale record's `endsAt` against the clock.
 *
 * The rule (pure, so scripts/test-round-36.cjs can drive it):
 *  - resolved (on-chain, latch-backed) always wins → closed.
 *  - a live on-chain view for the CURRENT round's pda decides by its
 *    own `state.expired` — that flag is computed from the on-chain
 *    `endTs` at read time, not from the Worker record.
 *  - the clock-vs-`round.endsAt` check applies ONLY when the round
 *    record is fresh (a successful Worker fetch within
 *    ROUND_DATA_STALE_MS). A stale record's `endsAt` is the PREVIOUS
 *    round's close — comparing the clock against it would close a
 *    live round, which is exactly the §36 bug.
 *  - stale round record + no live view → "loading": the page shows a
 *    checking/retry state, never "Trading closed" and never the
 *    "no round" dead-end. We do not know the round ended; saying so
 *    would be inventing an outcome.
 */

/** A Worker fetch that takes longer than this is aborted (§36 fix 1). */
export const ROUND_FETCH_TIMEOUT_MS = 10_000;

/** Round data older than this (no successful Worker fetch) is stale. */
export const ROUND_DATA_STALE_MS = 30_000;

/**
 * True when no Worker fetch has succeeded within ROUND_DATA_STALE_MS.
 * `null` (never fetched successfully — the first load is still in
 * flight) is NOT stale: that is "loading", and the page's `isRound &&
 * !round` branch already renders an honest waiting state for it.
 */
export function isRoundDataStale(
  lastUpdatedMs: number | null,
  nowMs: number,
): boolean {
  if (lastUpdatedMs === null) return false;
  return nowMs - lastUpdatedMs > ROUND_DATA_STALE_MS;
}

/** What the round page may honestly say about the current round. */
export type RoundExpiryStatus =
  /** The trade ticket may show — the round is live as far as we know. */
  | "tradable"
  /** The round is over: resolved on-chain, or the live view / a fresh
   * record says its close has passed. The claim path (when resolved)
   * is what the page shows instead of the ticket. */
  | "closed"
  /** We cannot tell: the round record is stale and there is no live
   * on-chain view for the current round. Render a checking/retry
   * state — never "Trading closed". */
  | "loading";

export interface RoundExpiryInput {
  /** The on-chain outcome (view, cached state, or the §31 latch). */
  resolved: boolean;
  /** A live on-chain view for the CURRENT round's pda has arrived.
   * (In MarketClient the view is reset whenever the round pda
   * changes, so any view in state is for the current round.) */
  hasLiveView: boolean;
  /** That view's `state.expired`, from the on-chain `endTs`. Only
   * meaningful when `hasLiveView` is true. */
  viewExpired: boolean;
  /** The Worker round record is fresh (successful fetch within
   * ROUND_DATA_STALE_MS). */
  roundFresh: boolean;
  /** `round.endsAt` in unix seconds (0 when there is no round). */
  endsAtSec: number;
  /** `Date.now()` at render time. */
  nowMs: number;
}

export function deriveRoundExpiry(input: RoundExpiryInput): RoundExpiryStatus {
  // Resolved on-chain is permanent — it outranks every other signal.
  if (input.resolved) return "closed";
  if (input.hasLiveView) {
    // The live view's own flag decides. The clock check is an extra
    // guard, but ONLY against a fresh record: a stale record's
    // endsAt belongs to the previous round.
    if (input.viewExpired) return "closed";
    if (
      input.roundFresh &&
      input.endsAtSec > 0 &&
      input.endsAtSec * 1000 <= input.nowMs
    ) {
      return "closed";
    }
    return "tradable";
  }
  // No live view. A fresh record may still close the round by the
  // clock — that is the §28 behaviour for a view that has not
  // arrived yet. A stale record may not: its endsAt is untrusted.
  if (
    input.roundFresh &&
    input.endsAtSec > 0 &&
    input.endsAtSec * 1000 <= input.nowMs
  ) {
    return "closed";
  }
  if (input.roundFresh && input.endsAtSec > 0) return "tradable";
  return "loading";
}
