/**
 * Frozen position values (§24, fixed §25, redefined §26).
 *
 * Once a market's trading has ended, the value shown for a position in
 * it must STOP MOVING. Before this, the value was recomputed every
 * 15s poll from whatever the latest view read said — so after a round
 * closed it swung 8.6 → 0.0 → 11.0 with no trades at all:
 *  - a failed view read fell back to the 50% seed price (8.6),
 *  - an expired market makes quoteSwap throw ("no swaps"), so the
 *    net sell value came back null and the "Your picks" total read 0.0,
 *  - the next good read used the live 64% price (11.0).
 * None of those is a price move — the market is closed, nobody can
 * trade it. The fix: while a market is live, remember the last
 * computable display value in localStorage; once trading has ended,
 * show that frozen value with an "awaiting resolution" note. After
 * resolution the frozen value is replaced by the claimable winnings
 * (existing won/lost logic).
 *
 * §25 — the map is keyed by MARKET PDA (base58), never by row id.
 * The §24 version keyed by row id ("btc-updown-15m"), but a round
 * row's id CHANGES on rollover: while round N is live its row is
 * "btc-updown-15m"; once round N+1 starts it becomes
 * "btc-updown-15m#N". The frozen value recorded under the old id was
 * never found again — so after a reload the row recomputed from the
 * seed 50% price (16.9 YES × 50% = 8.4) and the "frozen" 9.6 became
 * 8.4. The PDA never changes, so the freeze now survives rollover
 * and reloads.
 *
 * §25 — a frozen value is only ever recorded from a REAL live view.
 * The old effect recorded `netValue ?? liveValue` for any "live"
 * row, including ticks where the view read had failed — then
 * `liveValue` was the seed-50% fallback and a good frozen value got
 * overwritten with 8.4. Recording now requires a non-null view and
 * a market that has not ended by time.
 *
 * §26 — WHAT is frozen changed: the GROSS mark-to-market
 * (lib/positionValue.ts), not the net sell value. The §24/§25 freeze
 * recorded the net sell value, and the pm-AMM's liquidity decays as
 * L_eff = L_0*sqrt(T-t) — so as a market nears its end the pool
 * shrinks toward zero and the net sell value of a big position
 * collapses even though nothing traded: proven by
 * scripts/sim-freeze-decay.cjs for round 9 (16.9 YES + 22.0 NO),
 * the real quotes were 15.5 at 9 min before close, 12.8 at 3 min,
 * and 4.2 at the last tick, while the gross value stayed 19.7 the
 * whole time and the position eventually paid 22.0. Freezing the net
 * value therefore showed "Value when trading ended: 4.2 coins" for a
 * position worth 19.7 that paid 22.0. The frozen value is now the
 * gross value — stable across ticks, identical on every page, and
 * equal to what the position was worth at the close price. The
 * storage key is bumped to v3 so stale v2 entries (net values) are
 * never misread as gross values.
 *
 * §28 — TWO holes the §27 click-test proved (round 12, 2 Des):
 *   (a) A view is not the same as a FRESH view. Both recorders
 *       required a non-null view, but the view held in state is
 *       whatever the last SUCCESSFUL poll returned — during a public
 *       RPC 429 storm that can be minutes old, and can pre-date the
 *       user's own trades. Round 12: home's last good view was from
 *       08:13:47 (pre-trade, 50%) while the market page already showed
 *       29%; home's recorder froze the gross from that stale view
 *       (18.4) into the SHARED map. Recording now requires the view
 *       to have been read within VIEW_FRESH_MS (one poll interval +
 *       margin) — `recordFrozenValue` takes the view's read time and
 *       refuses stale ones. A view read BEFORE the close can also miss
 *       trades that land between the read and the close, so the
 *       close value is never taken from a pre-close read:
 *       `recordCloseValue` only accepts a view read AFTER endsAt —
 *       after the close the reserves cannot move, so any post-close
 *       read of an unresolved market IS the close price.
 *   (b) The map was loaded once per page at mount and never re-read,
 *       so a newer value written by another page (home re-recorded
 *       19.9 at 08:15:37) stayed invisible to /positions until a
 *       reload. Pages now merge the disk map into state on every poll
 *       tick (`mergeFrozen`, newest `at` wins per PDA) — the shared
 *       map is the sync channel, not a mount-time snapshot.
 */

const KEY = "yesno-frozen-values-v3";

/** A view is fresh enough to freeze from if read within the last
 * 20s — one 15s poll interval plus margin (§28). Older than that,
 * the price may pre-date trades (round 12: a 50% view from before
 * the user's own buys froze 18.4 instead of 19.9). */
export const VIEW_FRESH_MS = 20_000;

/** A frozen entry counts as "the value when trading ended" when it
 * was recorded within 60s before the close (or after it, for a
 * self-healed close value, §28). Older entries are labelled
 * "Last live value before trading ended" instead (§25). */
export const CLOSE_FRESH_MS = 60_000;

/** True when the entry was recorded close enough to the close to be
 * called the value when trading ended (§28). */
export function isCloseFresh(entry: FrozenEntry, endsAtSecs: number): boolean {
  if (!endsAtSecs) return false;
  return entry.at >= endsAtSecs * 1000 - CLOSE_FRESH_MS;
}

export interface FrozenEntry {
  /** Display value in play coins at the last live tick. */
  value: number;
  /** Unix ms when it was recorded. */
  at: number;
}

export type FrozenMap = Record<string, FrozenEntry>;

export function loadFrozen(): FrozenMap {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as FrozenMap;
    if (!parsed || typeof parsed !== "object") return {};
    const out: FrozenMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.value === "number" && Number.isFinite(v.value)) {
        out[k] = { value: v.value, at: typeof v.at === "number" ? v.at : 0 };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveFrozen(map: FrozenMap): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    // Cap the map so one browser never grows it without bound.
    const keys = Object.keys(map);
    const trimmed: FrozenMap = {};
    for (const k of keys.slice(-50)) trimmed[k] = map[k];
    window.localStorage.setItem(KEY, JSON.stringify(trimmed));
  } catch {
    // Storage full or unavailable — the live value is still shown;
    // only the freeze-after-close is lost for this browser.
  }
}

/** Merge a disk map into an in-memory one (§28): the newest `at`
 * wins per PDA. Returns `prev` UNCHANGED (same reference) when
 * nothing differs, so a merge inside a render effect never loops.
 * Pages call this on every poll tick — the shared localStorage map
 * is the sync channel between /positions and the home slip, and a
 * value written by one page must reach the other without a reload
 * (round 12: home re-recorded 19.9 at 08:15:37, /positions kept
 * showing the 18.4 it had loaded at mount until a reload). */
export function mergeFrozen(prev: FrozenMap, disk: FrozenMap): FrozenMap {
  let changed = false;
  const out: FrozenMap = { ...prev };
  for (const [k, v] of Object.entries(disk)) {
    if (!v || typeof v.value !== "number" || !Number.isFinite(v.value)) continue;
    if (!out[k] || v.at > out[k].at) {
      out[k] = { value: v.value, at: typeof v.at === "number" ? v.at : 0 };
      changed = true;
    }
  }
  return changed ? out : prev;
}

function writeFrozen(pda: string, value: number, at: number): boolean {
  const current = loadFrozen();
  if (current[pda] && Math.abs(current[pda].value - value) <= 0.001) return false;
  current[pda] = { value, at };
  saveFrozen(current);
  return true;
}

/**
 * Record one frozen value (§26 — ONE shared recorder for /positions
 * and the "Your picks" slip, so the two pages can never write
 * different numbers for the same market again). `value` is the GROSS
 * mark-to-market at the last live tick (lib/positionValue.ts).
 * Returns true when the stored map actually changed.
 *
 * §28 — `viewAtMs` is WHEN THE VIEW WAS READ (ms since epoch).
 * A view held in state can be minutes old — the last successful poll
 * before a public RPC 429 storm — and can pre-date the user's own
 * trades, so a non-null view is not proof of a fresh price (round
 * 12: a 50% view from 08:13:47 froze 18.4 while the live price was
 * already 29%). When viewAtMs is given, a view older than
 * VIEW_FRESH_MS is refused: no frozen value is better than a frozen
 * wrong one — the page then shows "Reading the final value…" until
 * a fresh view lands, and the close self-heal (recordCloseValue)
 * fixes it from a post-close read.
 */
export function recordFrozenValue(pda: string, value: number, viewAtMs?: number): boolean {
  if (!pda || !Number.isFinite(value) || value <= 0) return false;
  if (viewAtMs !== undefined && Date.now() - viewAtMs > VIEW_FRESH_MS) return false;
  return writeFrozen(pda, value, Date.now());
}

/**
 * Self-heal the frozen value at the close (§28). Call for an
 * ended-but-unresolved market when a FRESH view is available: the
 * view must have been read AFTER endsAt (a pre-close read can miss
 * trades that land between the read and the close), and the stored
 * entry must be missing or not close-fresh. After the close the
 * reserves cannot move, so the gross from any post-close read of an
 * unresolved market IS the value when trading ended — this is what
 * repairs a freeze that was recorded from a stale view, or never
 * recorded at all because the RPC was down at the close.
 */
export function recordCloseValue(
  pda: string,
  value: number,
  endsAtSecs: number,
  viewAtMs: number,
): boolean {
  if (!pda || !Number.isFinite(value) || value <= 0) return false;
  if (!endsAtSecs || viewAtMs <= endsAtSecs * 1000) return false;
  const current = loadFrozen();
  const existing = current[pda];
  if (existing && isCloseFresh(existing, endsAtSecs)) return false;
  return writeFrozen(pda, value, Date.now());
}
