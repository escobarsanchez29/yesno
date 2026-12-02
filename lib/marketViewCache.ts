/**
 * Last-known market view, cached in localStorage (§21 item 7).
 *
 * A returning visitor's first poll takes 2–3s on the shared devnet RPC,
 * and until it lands the Buy button is dead (no quote). The cached state
 * — reserves + effective liquidity + end time from the last successful
 * read — lets the detail page quote + enable Buy at first paint (~0ms,
 * synchronous read). It is only a first-paint hint:
 *   - the 15s poll replaces it with the live view within seconds;
 *   - every trade re-quotes from a fresh on-chain read before sending
 *     (§19), so a stale cached price can never cause a bad trade;
 *   - a cached state older than 1 hour is ignored (the market may have
 *     moved or ended since).
 * The cached state is plain numbers — no BNs, no keypair, nothing secret.
 */
import type { MarketState } from "./pm-amm-helpers";

export interface CachedView {
  /** MarketState numbers as last read (x, y, lEff, price). */
  x: number;
  y: number;
  lEff: number;
  price: number;
  /** Unix seconds when trading stops. */
  endTs: number;
  resolved: boolean;
  winner: "yes" | "no" | null;
  /** The market PDA this state belongs to — a new BTC round must never
   * inherit the previous round's price. */
  pda: string;
  /** ms since epoch when this was cached. */
  at: number;
}

const KEY = (id: string) => `yesno-view-${id}`;
const MAX_AGE_MS = 60 * 60_000;

export function saveView(id: string, pda: string, s: MarketState, endTs: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    const c: CachedView = {
      x: s.x,
      y: s.y,
      lEff: s.lEff,
      price: s.price,
      endTs,
      resolved: s.resolved,
      winner: s.winner,
      pda,
      at: Date.now(),
    };
    localStorage.setItem(KEY(id), JSON.stringify(c));
  } catch {
    // Storage blocked — the cache is a hint, never fatal.
  }
}

export function loadView(id: string): CachedView | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(KEY(id));
    if (!raw) return null;
    const c = JSON.parse(raw) as CachedView;
    if (
      !c ||
      !Number.isFinite(c.x) ||
      !Number.isFinite(c.y) ||
      !Number.isFinite(c.lEff) ||
      c.lEff <= 0 ||
      !Number.isFinite(c.price) ||
      !Number.isFinite(c.endTs) ||
      typeof c.pda !== "string" ||
      Date.now() - c.at > MAX_AGE_MS
    ) {
      return null;
    }
    return c;
  } catch {
    return null;
  }
}

/** A CachedView as a MarketState the quote helpers can use directly. */
export function cachedState(c: CachedView): MarketState {
  const now = Math.floor(Date.now() / 1000);
  const secondsLeft = Math.max(c.endTs - now, 0);
  return {
    x: c.x,
    y: c.y,
    lEff: c.lEff,
    price: c.price,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: c.resolved,
    winner: c.winner,
  };
}
