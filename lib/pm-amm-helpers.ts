/**
 * pm-AMM market helpers: current state, exact swap quotes in all 6 directions,
 * and batched market reads. Copy this file into your project.
 *
 * Why it exists: on-chain reserves are stored as of `lastAccrualTs`, and every
 * swap first accrues (liquidity decays as L_eff = L_0·√(T−t)). Quoting the
 * stored reserves against today's L_eff over-promises output by a few % on a
 * market that hasn't traded for a while, so a tight `minOutput` fails with
 * `SlippageExceeded (6007)`. `marketState()` rescales the reserves to `now`
 * the way the program does, and `quoteSwap()` reproduces the program's swap
 * math, fee included.
 *
 * Deps: @pm-amm/sdk (math only), @solana/web3.js
 */
import type { PublicKey } from "@solana/web3.js";
import type { MarketAccount, PmAmmClient, SwapDirection } from "@pm-amm/sdk";
import { capitalPhi, i80f48ToNumber, phi } from "@pm-amm/sdk/math";

const FEE_BPS = 200; // 2% on the USDC leg; YES<->NO is free
const Z_CLAMP = 5.9; // the program clamps the sell-side z to ±5.9

export interface MarketState {
  /** YES / NO reserves rescaled to `now` (raw 6-dp units). */
  x: number;
  y: number;
  lEff: number;
  /** YES price in [0, 1] (the winning side once resolved). */
  price: number;
  secondsLeft: number;
  expired: boolean;
  resolved: boolean;
  /** Market.winningSide: 0 = unresolved, 1 = YES, 2 = NO. */
  winner: "yes" | "no" | null;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

/** State of a market as the program would see it at `now` (after accrual). */
export function marketState(m: MarketAccount, now = nowSecs()): MarketState {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  // §27 — SINGLE SOURCE OF TRUTH for a market's outcome: the on-chain
  // account only (`m.resolved`, `m.winningSide`). No page derives the
  // winner from any price — not from the close price, not from the
  // Worker's endPrice, not from anything else. Home ("Your picks"),
  // /positions and the market detail page all read `resolved` /
  // `winner` from this state, so none of them can declare a winner
  // before the on-chain resolution confirms it, and all of them agree
  // the moment their poll sees it. What made them DISAGREE for ~2
  // minutes after round 11 resolved (08:00:29 WITA, tx 5cW3TE2S…)
  // was not a different derivation but STALENESS: /positions' poll
  // had failed (public RPC 429) and the exponential backoff silenced
  // it for 60s+ while home's poll had succeeded. The fix for that is
  // in lib/usePolling.ts (`fastRetryWhileAwaiting`): while a page
  // waits on an ended-but-unresolved market, failed polls retry in 3s
  // instead of backing off. `price` below is 1/0 once resolved (the
  // winning side), the live price otherwise — never a winner signal.
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return {
    x,
    y,
    lEff,
    price,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: m.resolved,
    winner,
  };
}

// ---- the pm-AMM curve: x = L(uΦ(u)+φ(u)−u), y = L(uΦ(u)+φ(u)), u = (y−x)/L ----

const base = (u: number) => u * capitalPhi(u) + phi(u);

/** Solve base(u) = t (base is increasing) by bisection. */
function solveU(f: (u: number) => number, target: number, increasing: boolean): number {
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
const xFromY = (y: number, L: number) => y - L * solveU(base, y / L, true);
const yFromX = (x: number, L: number) => {
  const u = solveU((v) => base(v) - v, x / L, false);
  return x + u * L;
};

/** Gross curve output for `dIn` (raw units, after the input fee). */
function curveOut(s: MarketState, dir: SwapDirection, dIn: number): number {
  const { x, y, lEff: L } = s;
  const clampZ = (z: number) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (dir) {
    case "usdcToYes":
      return dIn + (x - xFromY(y + dIn, L));
    case "usdcToNo":
      return dIn + (y - yFromX(x + dIn, L));
    case "yesToUsdc":
      return y - L * base(clampZ((y - x - dIn) / L));
    case "noToUsdc": {
      const z = clampZ((y - x + dIn) / L);
      return x - L * (base(z) - z);
    }
    case "yesToNo":
      return y - yFromX(x + dIn, L);
    case "noToYes":
      return x - xFromY(y + dIn, L);
  }
}

export interface SwapQuote {
  /** What the user receives, raw 6-dp units (net of the 2% fee). */
  out: number;
  /** Fee charged on the USDC leg, raw units. */
  fee: number;
  /** out / amountIn. */
  avgPrice: number;
}

/**
 * Exact quote from an already-computed MarketState (no account needed).
 * Used for the CACHED view (§21 item 7): a returning visitor gets a
 * quote from the last live state at first paint, so Buy is enabled
 * immediately. The state decays slightly with time (L_eff shrinks as
 * the market nears its end), so the cached quote is only a first-paint
 * hint — every trade re-quotes from a fresh on-chain read (§19) and
 * the 15s poll replaces the cached state within seconds.
 */
export function quoteSwapFromState(
  s: MarketState,
  direction: SwapDirection,
  amountIn: number,
): SwapQuote {
  if (s.resolved || s.expired) throw new Error("market is resolved or expired: no swaps");
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountIn * FEE_BPS) / 10_000) : 0;
  const gross = Math.max(Math.floor(curveOut(s, direction, amountIn - feeIn)), 0);
  const feeOut = usdcOut ? Math.floor((gross * FEE_BPS) / 10_000) : 0;
  const out = gross - feeOut;
  return { out, fee: feeIn + feeOut, avgPrice: amountIn > 0 ? out / amountIn : 0 };
}

/**
 * Exact quote for `client.send.swap(market, direction, amountIn, minOutput)`.
 * `amountIn` in raw 6-dp units (5_000_000 = 5 mUSDC or 5 tokens).
 */
export function quoteSwap(
  m: MarketAccount,
  direction: SwapDirection,
  amountIn: number,
  now = nowSecs(),
): SwapQuote {
  const s = marketState(m, now);
  return quoteSwapFromState(s, direction, amountIn);
}

/** `minOutput` for a swap with `slippageBps` tolerance (default 1%). */
export function minOutput(q: SwapQuote, slippageBps = 100): number {
  return Math.floor((q.out * (10_000 - slippageBps)) / 10_000);
}

export function postTradePriceFromState(
  s: MarketState,
  direction: SwapDirection,
  amountIn: number,
): number {
  const q = quoteSwapFromState(s, direction, amountIn);
  const { x, y, lEff: L } = s;
  const gross = q.out + q.fee;
  let xp: number;
  let yp: number;
  if (direction === "usdcToYes") {
    const dIn = amountIn - q.fee;
    xp = x + dIn - q.out;
    yp = y + dIn;
  } else if (direction === "usdcToNo") {
    const dIn = amountIn - q.fee;
    xp = x + dIn;
    yp = y + dIn - q.out;
  } else if (direction === "yesToUsdc") {
    xp = x + amountIn;
    yp = y - gross;
  } else if (direction === "noToUsdc") {
    xp = x - gross;
    yp = y + amountIn;
  } else if (direction === "yesToNo") {
    xp = x + amountIn;
    yp = y - q.out;
  } else {
    xp = x - q.out;
    yp = y + amountIn;
  }
  return Math.max(0, Math.min(1, capitalPhi((yp - xp) / L)));
}

/**
 * YES price (0–1) AFTER a swap of `amountIn` — the price impact the trade
 * itself causes, from the same state + quote the preview uses (§19 finding
 * #4: a 10-coin buy moved btc-65k 69% → 78% and the UI never said so).
 *
 * The post-trade reserves follow straight from the curve: for a USDC buy
 * the pool's other reserve grows by the net input and the bought reserve
 * falls by (out − net input); for a sell the pool takes the sold tokens
 * and pays out the gross USDC. Verified exact against a real on-chain
 * trade (2 Dec 2026: predicted 77.667183% vs actual 77.667192%).
 */
export function postTradePrice(
  m: MarketAccount,
  direction: SwapDirection,
  amountIn: number,
  now = nowSecs(),
): number {
  const s = marketState(m, now);
  return postTradePriceFromState(s, direction, amountIn);
}

/**
 * Read many markets in ONE RPC call (the public devnet RPC rate-limits hard).
 * Returns null for addresses that aren't markets.
 */
export async function fetchMarkets(
  client: PmAmmClient,
  pdas: PublicKey[],
): Promise<(MarketAccount | null)[]> {
  // The typed AccountFetcher doesn't expose fetchMultiple; the Anchor one does.
  const ns = client.program.account as unknown as {
    market: { fetchMultiple(a: PublicKey[]): Promise<(MarketAccount | null)[]> };
  };
  return ns.market.fetchMultiple(pdas);
}
