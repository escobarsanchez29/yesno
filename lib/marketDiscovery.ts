// §34 — home-feed discovery, as pure functions (regression-tested).
//
// Search + category + favourites + hide-resolved + sort all compose:
// the home page builds ONE filtered list from them and the strips
// (Ending soon / Most active / New) are computed from that same list,
// so a tap changes everything on screen at once (the §15.4 fix).
//
// Definitions (stated in code, not just in the UI):
// - Search matches the market QUESTION text, case-insensitive,
//   substring. A blank query matches everything.
// - "Most active" = biggest pool: the market's live YES+NO reserves
//   (x + y from the on-chain state, falling back to the seeded pool
//   before the first poll). Pool size is the closest on-chain proxy
//   for attention — the same definition the "Most active" strip uses.
// - "Ending soon" = least seconds left; ended markets sort last.
// - "Newest" = reverse creation order (the curated array is in
//   creation order — the seed script appends in creation order).

export type SortKey = "ending" | "active" | "newest";

/** Live numbers the sort needs per market (from the page's views). */
export interface MarketInfo {
  /** Pool size in raw 6-dp units (x + y), or the seeded pool. */
  pool: number;
  /** Seconds until trading ends (0 when ended). */
  secondsLeft: number;
  /** True once the market's on-chain account says resolved. */
  resolved: boolean;
}

export interface DiscoverableMarket {
  id: string;
  question: string;
  category: string;
}

export function matchesQuery(m: DiscoverableMarket, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return m.question.toLowerCase().includes(q);
}

/**
 * The composed filter: category + favourites-only + hide-resolved +
 * search. Every argument is optional; an omitted filter does not
 * filter. `favorites` is the starred id list; `info` supplies the
 * resolved flag per id (a market with no info is treated unresolved).
 */
export function filterMarkets<T extends DiscoverableMarket>(
  markets: T[],
  opts: {
    category?: string | "All";
    favoritesOnly?: boolean;
    favorites?: string[];
    hideResolved?: boolean;
    query?: string;
    info?: Record<string, MarketInfo | undefined>;
  } = {},
): T[] {
  const {
    category = "All",
    favoritesOnly = false,
    favorites = [],
    hideResolved = false,
    query = "",
    info = {},
  } = opts;
  return markets.filter((m) => {
    if (category !== "All" && m.category !== category) return false;
    if (favoritesOnly && !favorites.includes(m.id)) return false;
    if (hideResolved && info[m.id]?.resolved) return false;
    if (!matchesQuery(m, query)) return false;
    return true;
  });
}

function compareEnding(a: MarketInfo | undefined, b: MarketInfo | undefined): number {
  // Ended markets (0s left) sort last; otherwise least time first.
  // A missing info entry counts as "unknown, far away" so it never
  // jumps ahead of a market whose end time is known.
  const sa = a ? a.secondsLeft : Number.POSITIVE_INFINITY;
  const sb = b ? b.secondsLeft : Number.POSITIVE_INFINITY;
  const ea = sa <= 0 ? Number.POSITIVE_INFINITY : sa;
  const eb = sb <= 0 ? Number.POSITIVE_INFINITY : sb;
  return ea - eb;
}

function compareActive(a: MarketInfo | undefined, b: MarketInfo | undefined): number {
  // Biggest pool first. Missing info counts as an empty pool.
  return (b?.pool ?? 0) - (a?.pool ?? 0);
}

/**
 * Sort a (filtered) list. Stable: ties keep the curated order
 * (Array.prototype.sort is stable in modern JS). "Newest" reverses
 * the curated order, which is creation order.
 */
export function sortMarkets<T extends DiscoverableMarket>(
  markets: T[],
  sort: SortKey,
  info: Record<string, MarketInfo | undefined> = {},
): T[] {
  const list = [...markets];
  if (sort === "ending") return list.sort((a, b) => compareEnding(info[a.id], info[b.id]));
  if (sort === "active") return list.sort((a, b) => compareActive(info[a.id], info[b.id]));
  return list.reverse();
}

// ---- sort persistence (§36 P1) ------------------------------------------
// Same localStorage pattern as settings/favorites: the sort choice
// survives a reload instead of resetting to "Ending soon".

export const SORT_KEY = "yesno-sort-v1";

/** Validate a stored sort value — anything unknown falls back to "ending". */
export function parseSort(raw: unknown): SortKey {
  return raw === "active" || raw === "newest" ? raw : "ending";
}

export function loadSort(storage?: Pick<Storage, "getItem">): SortKey {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = s?.getItem(SORT_KEY);
    if (!raw) return "ending";
    return parseSort(JSON.parse(raw));
  } catch {
    return "ending";
  }
}

export function saveSort(
  sort: SortKey,
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    s?.setItem(SORT_KEY, JSON.stringify(parseSort(sort)));
  } catch {
    // Storage full/blocked — the sort just does not persist this session.
  }
}

// ---- hide-resolved BEFORE the first live read (§36 P1) -------------------
/**
 * Pre-price resolved guess for the hide-resolved filter. Before any
 * live view has arrived, a market counts as resolved when EITHER its
 * resolution was already latched on this device (exact, from an
 * earlier on-chain read) OR its trading has already ended by the
 * clock (resolution only ever happens after the end, so an ended
 * market can never be a live one the filter must keep). The first
 * successful poll replaces this guess with the real on-chain flag —
 * an ended-but-unresolved market reappears then. Pure, so the
 * regression test can drive it without React.
 */
export function preLoadResolved(
  m: { endsAt: number },
  latchedResolved: boolean,
  nowMs: number,
): boolean {
  return latchedResolved || (m.endsAt > 0 && m.endsAt * 1000 <= nowMs);
}

// ---- "Market of the day" rotation (§36 P1) --------------------------------
/**
 * RULE (the whole rule, stated here so the home page cannot drift from
 * it): each LOCAL calendar day picks ONE market, deterministically,
 * from the LIVE Crypto markets — on-chain (a pda), trading still open
 * (endsAt in the future), not resolved. Candidates are sorted by id
 * and the pick is index = (local days since the epoch) % count, so the
 * same day always shows the same market on every device, the market
 * changes at local midnight, and an EXPIRED market can never be
 * "today's" — the old code hardcoded `btc-daily-61000`, which ended
 * 2 Dec and kept showing as "Today's daily market" on 3 Dec.
 * Returns null when no live Crypto market exists (the section hides).
 */
export interface DailyMarketCandidate {
  id: string;
  category: string;
  pda: string | null;
  endsAt: number;
}

export function selectDailyMarket<T extends DailyMarketCandidate>(
  markets: T[],
  nowMs: number,
  resolvedIds?: ReadonlySet<string>,
): T | null {
  const nowSec = nowMs / 1000;
  const candidates = markets
    .filter(
      (m) =>
        m.pda &&
        m.category === "Crypto" &&
        m.endsAt > nowSec &&
        !resolvedIds?.has(m.id),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (candidates.length === 0) return null;
  const d = new Date(nowMs);
  const dayNumber = Math.floor(
    Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000,
  );
  return candidates[dayNumber % candidates.length];
}
