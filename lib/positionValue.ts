/**
 * One shared definition of what a position is worth (§26).
 *
 * There are TWO numbers for a position and they must never be confused:
 *
 * - GROSS (mark-to-market): shares x price — `yes * p + no * (1 - p)`.
 *   This is "what the position is worth". It only moves when the price
 *   moves (i.e. when someone trades). After a market closes it is the
 *   frozen "value when trading ended", and for a resolved market the
 *   winnings are the winning side's shares x 1.
 *
 * - NET (sell value): what selling everything right now would REALLY
 *   pay — the quoteSwap sell quotes, net of the 2% fee and the price
 *   move from selling. This is only meaningful WHILE trading is open,
 *   and it is a SELL QUOTE, not the position's value.
 *
 * Why the split matters (§26, proven by scripts/sim-freeze-decay.cjs):
 * the pm-AMM's liquidity decays as L_eff = L_0*sqrt(T-t), so as a
 * market nears its end the pool shrinks toward zero and the net sell
 * value of a big position COLLAPSES — for round 9 (16.9 YES + 22.0 NO)
 * the real quotes were 15.5 at 9 min before close, 12.8 at 3 min, and
 * 4.2 at the last tick — while the gross value stayed 19.7 the whole
 * time and the position eventually paid 22.0. §24/§25 froze the NET
 * value, so the frozen "value when trading ended" read 4.2 for a
 * position worth 19.7 that paid 22.0 — and /positions (gross, when its
 * quote failed) and the slip (net) disagreed with each other (19.4 vs
 * 15.5). From §26 both pages show the GROSS as the position's value
 * and the NET only as a secondary "selling now would pay" figure.
 */
import type { MarketAccount } from "@pm-amm/sdk";
import { quoteSwap } from "./pm-amm-helpers";

/** Mark-to-market value in play coins. `yesPrice` is 0–1. */
export function grossValue(yes: number, no: number, yesPrice: number): number {
  return yes * yesPrice + no * (1 - yesPrice);
}

/**
 * The YES percentage a RESOLVED row shows (§32). A resolved market's
 * final price is 100% YES when YES won and 0% when NO won — the live
 * view of the CURRENT round, or the 50% seed before the first poll,
 * must never stand in for it: after a reload, the resolved round-19
 * row showed "(YES at 50%)", which is round #20's live price, while
 * the same row before the reload had shown "(YES at 100.0%)" from its
 * own view. Returns null when the winner is unknown (unresolved) so
 * the caller falls back to the view/seed price.
 */
export function resolvedYesPct(winner: "yes" | "no" | null): number | null {
  if (winner === "yes") return 100;
  if (winner === "no") return 0;
  return null;
}

/**
 * What selling everything would really pay right now (net of the 2%
 * fee + the price move from selling), or null when it cannot be quoted
 * (no account / market resolved or expired — quoteSwap throws then).
 * Same quoteSwap the Sell buttons use.
 */
export function netSellValue(
  account: MarketAccount | null | undefined,
  yes: number,
  no: number,
): number | null {
  if (!account) return null;
  try {
    let net = 0;
    let quoted = false;
    if (yes > 0) {
      net += quoteSwap(account, "yesToUsdc", Math.floor(yes * 1_000_000)).out / 1_000_000;
      quoted = true;
    }
    if (no > 0) {
      net += quoteSwap(account, "noToUsdc", Math.floor(no * 1_000_000)).out / 1_000_000;
      quoted = true;
    }
    return quoted ? net : null;
  } catch {
    return null;
  }
}
