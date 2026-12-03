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

/** §37 — fast round re-fetch while there is no live round to show.
 * The normal 15s heartbeat is fine while a round is live, but it is
 * far too slow in the three states where the page is WAITING for a
 * round: the first load (a hung first fetch + a 15s wait put the wrong
 * "being created" placeholder on screen for ~20s in the §36
 * click-test), the genuine between-rounds gap, and the rollover watch
 * (the known round has ended and the Worker still serves it until the
 * cron publishes the replacement). A Worker KV read is cheap; polling
 * it every 3s in those states makes the new round appear within
 * seconds of being published. */
export const ROUND_FAST_POLL_MS = 3_000;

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

/**
 * §38 — the between-rounds gap: the page is still showing an ENDED
 * round and the Worker has not served its replacement yet. Pure, so
 * scripts/test-round-38.cjs can drive it without React.
 *
 * Resolution deliberately does NOT end the gap: the old round
 * resolving on-chain is not the new round arriving. The §37
 * click-test showed the gap card ("The next round is being created")
 * vanish the moment the old round resolved, flashing the ended-market
 * footer ("This market has ended — trading is closed.") until the
 * Worker published the next round. The gap ends only when the Worker
 * serves a new round (the round record flips to one that has not
 * ended) — until then the page keeps showing the gap card + the claim
 * path, whether the old round is resolved or still awaiting
 * resolution. That is why `resolved` is deliberately NOT an input
 * here: it must never be able to end the gap.
 */
export function isRoundGap(input: {
  /** This is the BTC round page. */
  isRound: boolean;
  /** The Worker is still serving a round record as current. */
  hasRound: boolean;
  /** That round has ended (deriveRoundExpiry said "closed"). */
  expired: boolean;
}): boolean {
  return input.isRound && input.hasRound && input.expired;
}

/**
 * §37 — what the round page may honestly show BEFORE any round
 * record exists (the `isRound && !round` early return in
 * MarketClient). This is only about PRESENCE — whether the Worker has
 * told us there is a round — never about tradability, which is
 * deriveRoundExpiry's job above.
 *
 * The §36 bug this replaces: the early return fired whenever `round`
 * was null, including on the FIRST PAINT, before the Worker's first
 * fetch had answered — so a live round's page showed "the next one is
 * being created" for ~20s (a hung first fetch + a 15s re-poll). The
 * "being created" state may only render when we KNOW there is no live
 * round: the Worker answered, said null, and that answer is still
 * fresh. Until then the page says it is checking — never a gap claim
 * about a round it has not heard about yet.
 */
export type RoundPageState =
  /** A current round record exists — render the normal page (its
   * tradability is deriveRoundExpiry's job, including the ended-round
   * gap state in MarketClient). */
  | "live"
  /** No round record yet and no fresh Worker answer saying there is
   * none: the first fetch is still in flight, it failed, or the last
   * answer is too old to trust. Render a neutral "Checking the latest
   * round…" state, never "being created". */
  | "checking"
  /** The Worker answered (recently) and serves no current round: the
   * genuine between-rounds gap. Render the designed gap state
   * (last-round card + "next round is being created"). */
  | "gap";

export interface RoundPageStateInput {
  /** A current round record is in state. */
  hasRound: boolean;
  /** The first Worker fetch is still running (useBtcRound `loading`). */
  loading: boolean;
  /** Wall-clock ms of the last SUCCESSFUL Worker fetch (null before
   * the first success). */
  lastUpdatedMs: number | null;
  /** `Date.now()` at render time. */
  nowMs: number;
}

export function resolveRoundPageState(input: RoundPageStateInput): RoundPageState {
  if (input.hasRound) return "live";
  // Never fetched successfully, still fetching, or the last answer is
  // too old to claim anything about the current round.
  if (input.loading) return "checking";
  if (input.lastUpdatedMs === null) return "checking";
  if (isRoundDataStale(input.lastUpdatedMs, input.nowMs)) return "checking";
  return "gap";
}
