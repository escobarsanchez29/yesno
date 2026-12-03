// §34 — activity: the local trade log + its merge with on-chain history.
//
// Every trade made in this app is recorded here (localStorage) the
// moment its transaction is confirmed: market, side, amounts, time,
// signature and the wallet that made it. The /positions Activity
// section merges this log with `getSignaturesForAddress` for the
// current wallet:
//
// - A signature in BOTH sources shows once, with the log's rich
//   detail (side / amount / market).
// - A signature only on-chain (a trade made before this log existed,
//   or from another device) still shows, attributed to a market when
//   the transaction's account list contains that market's PDA —
//   otherwise as an unattributed on-chain transaction.
// - When the on-chain fetch fails, the section shows the local log
//   with an honest note instead of an empty state.
//
// Entries are per-wallet: the Activity section only shows entries
// whose `wallet` matches the active wallet (burner or connected).

export type TradeKind = "buy" | "sell" | "claim" | "redeem";

export interface TradeLogEntry {
  /** Transaction signature (the merge key). */
  sig: string;
  /** Wallet that made the trade (base58). */
  wallet: string;
  /** Market slug, e.g. "btc-65k" (round rows use "btc-updown-15m"). */
  marketId: string;
  /** Market PDA (base58) — the on-chain attribution key. */
  pda: string;
  kind: TradeKind;
  /** "yes" | "no" for buy/sell; null for claim/redeem. */
  side: "yes" | "no" | null;
  /** Coins spent (buy) / coins received (sell/claim/redeem). */
  amountIn: number;
  /** Shares bought/sold, or coins claimed/redeemed. */
  amountOut: number;
  /** Unix ms when the trade was confirmed. */
  at: number;
}

export const TRADE_LOG_KEY = "yesno-trade-log-v1";
const MAX_ENTRIES = 200;

/** Parse + validate a stored log. Corrupt entries are dropped. */
export function parseTradeLog(raw: unknown): TradeLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: TradeLogEntry[] = [];
  for (const e of raw as Partial<TradeLogEntry>[]) {
    if (
      typeof e?.sig === "string" && e.sig.length > 0 &&
      typeof e?.wallet === "string" && e.wallet.length > 0 &&
      typeof e?.marketId === "string" && e.marketId.length > 0 &&
      typeof e?.pda === "string" && e.pda.length > 0 &&
      (e.kind === "buy" || e.kind === "sell" || e.kind === "claim" || e.kind === "redeem") &&
      (e.side === "yes" || e.side === "no" || e.side === null) &&
      Number.isFinite(e.amountIn) && Number.isFinite(e.amountOut) &&
      Number.isFinite(e.at)
    ) {
      out.push(e as TradeLogEntry);
    }
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

export function loadTradeLog(storage?: Pick<Storage, "getItem">): TradeLogEntry[] {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = s?.getItem(TRADE_LOG_KEY);
    if (!raw) return [];
    return parseTradeLog(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveTradeLog(
  entries: TradeLogEntry[],
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    s?.setItem(TRADE_LOG_KEY, JSON.stringify(parseTradeLog(entries)));
  } catch {
    // Storage full/blocked — the log just does not persist this session.
  }
}

/**
 * Record one trade. Pure on the list: a repeat signature (a retry
 * reporting the same confirmed trade twice) updates the existing
 * entry instead of duplicating it. Newest first, capped at 200.
 */
export function recordTradeEntry(
  log: TradeLogEntry[],
  entry: TradeLogEntry,
): TradeLogEntry[] {
  const rest = log.filter((e) => e.sig !== entry.sig);
  return [entry, ...rest].slice(0, MAX_ENTRIES);
}

/** Record one trade straight to storage (the call sites use this). */
export function recordTrade(entry: TradeLogEntry): void {
  saveTradeLog(recordTradeEntry(loadTradeLog(), entry));
}

// ---- merge with on-chain signatures ---------------------------------------

/** One signature from getSignaturesForAddress, with the market PDA
 * the transaction touched (found by the caller from the parsed tx's
 * account list), or null when it touched no known market. */
export interface OnChainSig {
  sig: string;
  /** Unix seconds (null when the RPC did not return a time). */
  blockTime: number | null;
  /** Market PDA from the tx account list, or null. */
  marketPda: string | null;
}

export interface ActivityEntry {
  sig: string;
  /** "log" (rich, from this browser) or "chain" (on-chain only). */
  source: "log" | "chain";
  marketId: string | null;
  pda: string | null;
  kind: TradeKind | null;
  side: "yes" | "no" | null;
  amountIn: number | null;
  amountOut: number | null;
  /** Unix ms. */
  at: number;
}

/**
 * Merge the local log with on-chain signatures for one wallet.
 * - Local entries for this wallet, newest first.
 * - On-chain signatures NOT in the log are appended as "chain"
 *   entries (attributed by marketPda when known), newest first.
 * - Signatures with no time sort by signature order (they stay at
 *   the end of their group, never ahead of a timed entry).
 * - `pdaToMarketId` maps a market PDA to its display id.
 */
export function mergeActivity(
  log: TradeLogEntry[],
  onchain: OnChainSig[],
  wallet: string,
  pdaToMarketId: Record<string, string>,
): ActivityEntry[] {
  const local: ActivityEntry[] = log
    .filter((e) => e.wallet === wallet)
    .map((e) => ({
      sig: e.sig,
      source: "log" as const,
      marketId: e.marketId,
      pda: e.pda,
      kind: e.kind,
      side: e.side,
      amountIn: e.amountIn,
      amountOut: e.amountOut,
      at: e.at,
    }));
  const seen = new Set(local.map((e) => e.sig));
  const chain: ActivityEntry[] = [];
  for (const s of onchain) {
    if (seen.has(s.sig)) continue;
    seen.add(s.sig);
    chain.push({
      sig: s.sig,
      source: "chain",
      marketId: s.marketPda ? (pdaToMarketId[s.marketPda] ?? null) : null,
      pda: s.marketPda,
      kind: null,
      side: null,
      amountIn: null,
      amountOut: null,
      at: s.blockTime !== null ? s.blockTime * 1000 : 0,
    });
  }
  const byTime = (a: ActivityEntry, b: ActivityEntry) => b.at - a.at;
  // One timeline, newest first — a chain-only trade from five minutes
  // ago belongs ahead of a local trade from an hour ago. Entries
  // without a time (a signature whose RPC record had no blockTime)
  // sort last (at = 0).
  return [...local, ...chain].sort(byTime);
}
