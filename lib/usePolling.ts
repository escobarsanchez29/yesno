/**
 * Honest realtime polling for market data.
 *
 * The public devnet RPC rate-limits hard (429), so this hook polls on a
 * 15-second heartbeat with ONE batched read per poll — and never pretends
 * stale data is fresh:
 *
 * - `load` MUST throw when the market data could not be read. A failed
 *   poll is counted, shown as stale, and retried with backoff (3s first,
 *   then at most one poll interval, 15s) instead of hammering the RPC.
 *   Before a tick counts as failed it gets two short in-tick retries
 *   (§30): each page's market tick is one RPC call, and one 429 would
 *   otherwise kill the whole tick including the freshness stamp.
 * - §37: each attempt races its load against a 20s ceiling
 *   (TICK_ATTEMPT_TIMEOUT_MS). A hung RPC read must never stall the
 *   tick: without the ceiling one hung read killed the whole loop for
 *   ~9 minutes in the §36 click-test, freezing the freshness stamp.
 * - Polling pauses while the tab is hidden, and reloads immediately when
 *   the tab becomes visible again or the window regains focus.
 * - `refresh()` reloads right now (call it after a trade) and restarts
 *   the schedule, so a trade is never followed by 15 seconds of old data.
 * - `lastUpdated` / `status` feed the freshness line in the UI, so the
 *   user can always see how old the numbers on screen are.
 *
 * The RPC endpoint itself is configurable: set NEXT_PUBLIC_SOLANA_RPC
 * (see lib/constants.ts). A faster endpoint (e.g. OrbitFlare's free tier,
 * 10 RPS) can replace the public RPC without touching this code.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type PollStatus = "loading" | "live" | "stale" | "error";

export interface PollState {
  /** When the numbers on screen were last read successfully, or null. */
  lastUpdated: Date | null;
  status: PollStatus;
  /** Consecutive failed polls (0 while live). */
  failures: number;
  /** True while a load is in flight (§26): after returning to a
   * backgrounded tab the stamp still shows the old time until the
   * refresh lands — the UI can say "Updating…" instead of looking
   * frozen at the old timestamp. */
  refreshing: boolean;
  /** Reload now and restart the schedule (use after a trade). */
  refresh: () => Promise<void>;
}

export interface PollOptions {
  /**
   * While this returns true, a failed poll retries in 3s instead of
   * backing off (§27). The public devnet RPC 429s often, and the
   * normal backoff (60s, then 120s) left one page showing "awaiting
   * resolution" for ~2 minutes after a round resolved — while another
   * page, whose poll had succeeded, already showed the outcome. The
   * round outcome comes only from the on-chain account
   * (lib/pm-amm-helpers.ts `marketState`: `m.resolved` /
   * `m.winningSide`), so both pages already share one source of
   * truth; this only makes them CONVERGE on it promptly instead of
   * sitting on a stale pre-resolution view. Pass "some row on this
   * page is ended but not yet resolved". Bounded: fast retries apply
   * only to the first 8 consecutive failures (~24s of trying); after
   * that the backoff is capped at 10s while still awaiting (§28) —
   * a storm that lasts minutes must not silence a waiting page for
   * minutes at a time (round 12: /positions showed the resolution
   * 4m27s after it landed). §29: the normal backoff is now capped at
   * one poll interval too (15s) — the old 60s/120s ladder left live
   * pages stuck for 4–5 minutes during a storm, and this app makes
   * ~2 RPC calls per poll, so retrying at the normal rate adds no
   * meaningful load.
   */
  fastRetryWhileAwaiting?: () => boolean;
}

/** §29 — a failed poll never waits longer than one normal poll interval
 * (15s) before trying again. The old ladder topped out at 120s, so
 * during a multi-minute public RPC 429 storm a page could sit up to two
 * minutes PAST the RPC's recovery before its next attempt — the §28
 * browser test showed feeds stuck for 4–5 minutes while the RPC itself
 * was healthy from a clean IP (the shared cloud-browser egress IP is
 * what gets throttled). Recovery is now bounded by ~15s after the RPC
 * answers again. */
/** §37 — ceiling for ONE load attempt inside a tick. The §36 click-test
 * froze the live price for ~9 minutes ("Live · updated 21:24:45"
 * until 21:33:59) during round #138 despite the claimed 15s poll:
 * `fetchMarketViews` goes through the web3.js Connection, which has
 * NO request timeout anywhere in its chain (no AbortController, no
 * timeout in lib/solana.ts) — one hung/tarpitted RPC read never
 * resolves and never rejects, so the tick never reaches the `finally`
 * that schedules the next poll and the loop is dead for that page
 * instance until a focus/refresh event starts a second tick. This is
 * the same bug class §36 fixed for the Worker fetch (10s abort), but
 * it was never fixed for the market poll. Each attempt now races its
 * load against this ceiling: a hung read counts as a failed attempt,
 * the tick retries with a fresh RPC call, and the loop always
 * self-heals. Worst case a tick now lasts 3 attempts × 20s + 2 × 2s
 * gaps ≈ 64s, and the next tick is scheduled from there — bounded,
 * never infinite. 20s is generous for a read that normally answers
 * in 1–3s; a slower-but-alive RPC still gets its chance. */
export const TICK_ATTEMPT_TIMEOUT_MS = 20_000;
/** §30 — attempts per tick before the tick counts as failed (see
 * attemptWithRetries). */
const MAX_TICK_ATTEMPTS = 3;
/** §30 — gap between attempts inside one tick. */
const TICK_RETRY_GAP_MS = 2_000;
const MAX_DELAY_MS = 15_000;
/** Fast retries while awaiting a resolution, at most this many
 * consecutive failures before the cadence drops to the awaiting cap
 * (§27, tightened §28). */
const MAX_FAST_RETRIES = 8;
/** While a page waits on a round resolution, a failed poll never
 * backs off past this (§28). Round 12: the public RPC 429-stormed
 * for minutes, the 8 fast retries burned in ~24s, and the normal
 * backoff then silenced /positions for ~2 minutes at a time — it
 * showed the on-chain resolution 4m27s after it landed. A page
 * that is actively waiting for a decision retries every 10s at
 * worst, so it converges seconds after the RPC recovers. One
 * batched read per 10s, only inside the few-minute awaiting window,
 * is cheap; the normal cap is one poll interval (§29), so a page that
 * is NOT awaiting also recovers within ~15s of the RPC answering.
 */
const AWAITING_MAX_DELAY_MS = 10_000;

/**
 * §37 — race a promise against a timeout. The timeout only settles
 * the RACE: the underlying request keeps running in the background,
 * and if it later resolves its state writes still land (guarded by
 * each page's sequence guard, so a late view can never overwrite a
 * newer one). Promise.race subscribes to the original promise, so a
 * later rejection of it is handled — no unhandled-rejection noise.
 * Exported for the §37 regression test.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out after ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * §38 — apply one tick's outcome to the freshness state. Pure, so
 * scripts/test-round-38.cjs can drive it without React.
 *
 * The stamp advances on EVERY successful read, even when the price
 * did not move: a successful read IS fresh data — the market was
 * re-read from the chain just now. The §37 click-test froze the
 * round page's stamp for ~4.5 min at the start of a new round while
 * the price sat at exactly 50%: nothing here gates the stamp on a
 * price change — the freeze was the TICK failing, not the stamp rule
 * (see the MarketClient load fix: the auxiliary position read used
 * to ride inside the timed market attempt and could veto the whole
 * tick, so a successful market read never counted). A failed tick
 * keeps the previous stamp (the UI then says "stale" with that
 * time) and counts one more consecutive failure for the backoff
 * ladder; a success resets the failures and stamps now.
 */
export interface TickResultState {
  failures: number;
  lastUpdated: Date | null;
}

export function applyTickResult(
  prev: TickResultState,
  ok: boolean,
  now: Date,
): TickResultState {
  if (ok) return { failures: 0, lastUpdated: now };
  return { failures: prev.failures + 1, lastUpdated: prev.lastUpdated };
}
export interface PollDelayInput {
  /** The tick just finished succeeded. */
  ok: boolean;
  /** Consecutive failed ticks including this one (0 while live). */
  failures: number;
  /** This page is waiting on a round resolution. */
  awaiting: boolean;
  /** The normal poll interval. */
  intervalMs: number;
}

export function nextPollDelay(input: PollDelayInput): number {
  const { ok, failures, awaiting, intervalMs } = input;
  if (ok) return intervalMs;
  if (failures === 1) return 3_000;
  if (awaiting) {
    return failures <= MAX_FAST_RETRIES ? 3_000 : AWAITING_MAX_DELAY_MS;
  }
  return Math.min(intervalMs * 2 ** failures, MAX_DELAY_MS);
}

/**
 * §30 — run one tick's load with short in-tick retries. Each page's
 * market tick is a SINGLE RPC call (one getMultipleAccountsInfo via
 * fetchMarketViews), so one 429 kills the whole tick including the
 * freshness stamp — and the §29 browser test showed 8 consecutive
 * failed ticks (a 126s gap on the market page) while /positions' own
 * requests succeeded in the same storm: every attempt is an
 * independent lottery ticket against the shared cloud IP's throttle,
 * and this app's own traffic (~2 calls per 15s poll) is negligible
 * next to that IP's aggregate load, so retrying the tick a couple of
 * times costs nothing and roughly halves the expected stall (at a
 * per-request success rate of 0.1–0.2 during a storm, tick success
 * rises 0.1→0.27 / 0.2→0.49). A load that throws has set no state
 * (every page reads the views first and only then writes), so
 * retrying it is clean. Returns true when an attempt succeeded.
 * Exported for the §30 regression test; the hook uses it below.
 */
export async function attemptWithRetries(
  load: () => Promise<void>,
  attempts = MAX_TICK_ATTEMPTS,
  gapMs = TICK_RETRY_GAP_MS,
  isStopped: () => boolean = () => false,
  isHidden: () => boolean = () => false,
  attemptTimeoutMs = TICK_ATTEMPT_TIMEOUT_MS,
): Promise<boolean> {
  for (let i = 1; i <= attempts; i++) {
    if (isStopped()) return false;
    try {
      // §37 — one hung RPC read must never stall the tick (see
      // TICK_ATTEMPT_TIMEOUT_MS): the attempt races its load against
      // the ceiling, so a read that never answers counts as a failed
      // attempt and the next attempt starts a fresh RPC call.
      await withTimeout(load(), attemptTimeoutMs);
      return true;
    } catch {
      if (i >= attempts || isHidden() || isStopped()) return false;
      await new Promise((r) => setTimeout(r, gapMs));
    }
  }
  return false;
}

export function usePolling(
  load: () => Promise<void>,
  intervalMs = 15_000,
  options?: PollOptions,
): PollState {
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [failures, setFailures] = useState(0);
  // §38 — ref mirror of lastUpdated, so the tick below can apply its
  // outcome through the pure applyTickResult without reading a
  // possibly-stale render closure (two ticks can run without a
  // re-render in between when a focus refresh overlaps the schedule).
  const lastUpdatedRef = useRef<Date | null>(null);
  // §26: true while a load is in flight, so the freshness line can say
  // "Updating…" instead of sitting on a stale timestamp after the tab
  // comes back from the background.
  const [refreshing, setRefreshing] = useState(false);
  const failuresRef = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  // §27 — the "awaiting a resolution" predicate, read fresh on every
  // tick (same ref pattern as loadRef): the rows it inspects are
  // recomputed each render, so a closure captured once would go stale.
  const fastRetryRef = useRef(options?.fastRetryWhileAwaiting);
  fastRetryRef.current = options?.fastRetryWhileAwaiting;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stoppedRef = useRef(false);

  const scheduleRef = useRef<(delay: number) => void>(() => {});
  const tickRef = useRef<() => Promise<void>>(async () => {});

  tickRef.current = async () => {
    if (stoppedRef.current) return;
    if (document.hidden) {
      // Don't fetch while hidden; check again soon.
      scheduleRef.current(5_000);
      return;
    }
    let ok = false;
    setRefreshing(true);
    try {
      // §30 — the load gets its in-tick retries here (see
      // attemptWithRetries): a tick still counts as ONE failure for
      // the backoff ladder below, so the ladder's semantics don't
      // change — the tick just gets 3 lottery tickets instead of 1
      // against the shared-IP 429 storm.
      ok = await attemptWithRetries(
        () => loadRef.current(),
        MAX_TICK_ATTEMPTS,
        TICK_RETRY_GAP_MS,
        () => stoppedRef.current,
        () => document.hidden,
      );
    } finally {
      if (!stoppedRef.current) setRefreshing(false);
    }
    if (stoppedRef.current) return;
    // §38 — the stamp advances on EVERY successful read, even an
    // unchanged price (see applyTickResult above): a success stamps
    // now and resets the failures; a failure keeps the old stamp.
    const next = applyTickResult(
      { failures: failuresRef.current, lastUpdated: lastUpdatedRef.current },
      ok,
      new Date(),
    );
    failuresRef.current = next.failures;
    lastUpdatedRef.current = next.lastUpdated;
    setFailures(next.failures);
    setLastUpdated(next.lastUpdated);
    // The next delay follows the §27–§29 rule, now in nextPollDelay
    // (extracted pure, §37): first failure retries fast (3s, §20
    // finding #8 — the first read unblocks the page), a success
    // restarts the normal interval, and the backoff never passes one
    // poll interval (§29). See nextPollDelay's comment for the
    // awaiting-resolution branch.
    const awaiting = fastRetryRef.current?.() ?? false;
    scheduleRef.current(
      nextPollDelay({
        ok,
        failures: failuresRef.current,
        awaiting,
        intervalMs,
      }),
    );
  };

  scheduleRef.current = (delay: number) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void tickRef.current(), delay);
  };

  const refresh = useCallback(async () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    await tickRef.current();
  }, []);

  useEffect(() => {
    stoppedRef.current = false;
    void tickRef.current();
    const onVis = () => {
      if (!document.hidden) void refresh();
    };
    const onFocus = () => void refresh();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    return () => {
      stoppedRef.current = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const status: PollStatus =
    !lastUpdated && failures === 0
      ? "loading"
      : failures > 0
        ? lastUpdated
          ? "stale"
          : "error"
        : "live";

  return { lastUpdated, status, failures, refreshing, refresh };
}
