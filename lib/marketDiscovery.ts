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
