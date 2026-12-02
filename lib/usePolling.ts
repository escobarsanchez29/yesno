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
): Promise<boolean> {
  for (let i = 1; i <= attempts; i++) {
    if (isStopped()) return false;
    try {
      await load();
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
    if (ok) {
      failuresRef.current = 0;
      setFailures(0);
      setLastUpdated(new Date());
    } else {
      failuresRef.current += 1;
      setFailures(failuresRef.current);
    }
    // First failure retries fast (3s, §20 finding #8): the first read is
    // the one that unblocks the page (prices, Buy button), and the public
    // RPC usually answers a single retry — waiting 30s for it leaves the
    // user staring at a dead Buy button. Backoff only bites from the
    // second failure on, capped at one poll interval (§29) — UNLESS this page
    // is waiting on a round resolution (§27): then a failed poll keeps
    // retrying in 3s (bounded, see PollOptions) so the outcome shows up
    // seconds after the RPC recovers instead of a minute or two later,
    // when another page may already show it. §28: the 3s phase is still
    // bounded to 8 failures, but while awaiting the backoff after that
    // is CAPPED at 10s instead of resuming the longer ladder — round
    // 12's storm lasted minutes, the 8 fast retries burned in ~24s,
    // and /positions then sat silent for ~2 minutes at a time, showing
    // the resolution 4m27s after it landed on-chain.
    const awaiting = fastRetryRef.current?.() ?? false;
    const delay = ok
      ? intervalMs
      : failuresRef.current === 1
        ? 3_000
        : awaiting
          ? failuresRef.current <= MAX_FAST_RETRIES
            ? 3_000
            : AWAITING_MAX_DELAY_MS
          : Math.min(intervalMs * 2 ** failuresRef.current, MAX_DELAY_MS);
    scheduleRef.current(delay);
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
