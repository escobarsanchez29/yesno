// §36 P1 item 5 investigation — preview vs execution gap (READ-ONLY, no sends).
// The click-test (3 Dec 20:19-20:40 WITA) saw preview ~12.9 YES shares for
// 10 coins, execution 15.0. doBuy already re-quotes fresh before sending and
// reports the ACTUAL position, so the gap must come from the preview's data.
// This script measures each candidate error source with REAL on-chain reads:
//   (a) poll staleness: the preview quote is computed from the last 15s-poll
//       view; how much does the quote move between two reads 15s apart?
//   (b) liquidity decay: marketState rescales reserves to `now`; a quote
//       computed from a state read at t0 but evaluated at t0+60s / t0+300s
//       (same account, later clock) — the decay-only drift.
//   (c) cached-state staleness: quoteSwapFromState on a state cached at t0,
//       used at t0+60s without re-decaying (what MarketClient does with the
//       1h marketViewCache before the first poll lands).
//   (d) other-trader moves: how much does ONE other 10-coin trade (NO buy)
//       move the YES quote for 10 coins? (Simulated on the live reserves
//       via the exact curve — postTradePrice math, no send.)
//   (e) trade frequency on the live round: signatures in the last 15 min.
// Usage: node scripts/investigate-preview-36.cjs
// Output: hidden_files/quote-investigation-36-2026-12-03.json
const fs = require("fs");
const { PublicKey } = require("@solana/web3.js");
const { getConnection, getReadClient, marketState, quoteSwap, sleep } = require("./sol.cjs");
const { i80f48ToNumber } = require("@pm-amm/sdk/math");

const ROUNDS_URL = "https://yesno-rounds.escobarsanchez681.workers.dev";
const BTC65K = new PublicKey("2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ");
const AMOUNT = 10_000_000; // 10 coins

// Re-implementation of quoteSwapFromState (cached-state path) using the
// same math as lib/pm-amm-helpers.ts, so the cached quote can be computed
// from a stored MarketState without an account.
const { capitalPhi, phi } = require("@pm-amm/sdk/math");
const baseFn = (u) => u * capitalPhi(u) + phi(u);
function solveU(f, target, increasing) {
  let lo = -40, hi = 40;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
function quoteFromState(s, amountIn) {
  const { x, y, lEff: L } = s;
  const feeIn = Math.floor((amountIn * 200) / 10_000);
  const dIn = amountIn - feeIn;
  const xFromY = (yy) => yy - L * solveU(baseFn, yy / L, true);
  const gross = Math.max(Math.floor(dIn + (x - xFromY(y + dIn))), 0);
  return { out: gross, fee: feeIn };
}
// Apply a NO buy of `amountIn` to a state, returning the post-trade state
// (same reserve update as postTradePriceFromState in the helpers).
function applyNoBuy(s, amountIn) {
  const fee = Math.floor((amountIn * 200) / 10_000);
  const dIn = amountIn - fee;
  const q = quoteFromStateNo(s, amountIn);
  // usdcToNo: xp = x + dIn, yp = y + dIn - out
  return { ...s, x: s.x + dIn, y: s.y + dIn - q.out };
}
function quoteFromStateNo(s, amountIn) {
  const { x, y, lEff: L } = s;
  const feeIn = Math.floor((amountIn * 200) / 10_000);
  const dIn = amountIn - feeIn;
  const yFromX = (xx) => {
    const u = solveU((v) => baseFn(v) - v, xx / L, false);
    return xx + u * L;
  };
  const gross = Math.max(Math.floor(dIn + (y - yFromX(x + dIn))), 0);
  return { out: gross, fee: feeIn };
}

async function readMarket(readClient, pda) {
  const [acct] = await readClient.program.account.market.fetchMultiple([pda]);
  return acct;
}

async function main() {
  const out = { startedAt: new Date().toISOString(), amount: 10, samples: [], decay: null, cached: null, otherTrader: null, roundTrades: null };
  const conn = getConnection();
  const readClient = getReadClient(conn);

  // Current round from the Worker (public read-only data).
  let round = null;
  try {
    const res = await fetch(ROUNDS_URL, { signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    round = data.round ?? null;
  } catch (e) {
    console.log("rounds fetch failed:", e.message);
  }
  console.log("round:", round ? `#${round.round} pda=${round.pda} endsAt=${round.endsAt} startPrice=${round.startPrice}` : "none");
  out.round = round ? { round: round.round, pda: round.pda, endsAt: round.endsAt, startPrice: round.startPrice } : null;

  const targets = [];
  if (round) targets.push({ id: `round-${round.round}`, pda: new PublicKey(round.pda) });
  targets.push({ id: "btc-65k", pda: BTC65K });

  for (const t of targets) {
    console.log(`\n== ${t.id} ==`);
    const acct0 = await readMarket(readClient, t.pda);
    if (!acct0) { console.log("  account not found"); continue; }
    const now0 = Math.floor(Date.now() / 1000);
    const st0 = marketState(acct0, now0);
    const q0 = quoteSwap(acct0, "usdcToYes", AMOUNT, now0);
    console.log(`  t0 yesPct=${(st0.price * 100).toFixed(2)} lEff=${st0.lEff.toFixed(0)} quote10=${(q0.out / 1e6).toFixed(3)} fee=${(q0.fee / 1e6).toFixed(2)}`);
    const sample = { id: t.id, t0: { at: new Date().toISOString(), yesPct: +(st0.price * 100).toFixed(3), quote10: +(q0.out / 1e6).toFixed(4) }, reads: [] };

    // (b) decay-only: same account, later clock (no new trades possible —
    // the reserves are fixed numbers from this one read).
    const q60 = quoteSwap(acct0, "usdcToYes", AMOUNT, now0 + 60);
    const q300 = quoteSwap(acct0, "usdcToYes", AMOUNT, now0 + 300);
    console.log(`  decay-only (same account): +60s quote=${(q60.out / 1e6).toFixed(3)} (+${((q60.out - q0.out) / 1e6).toFixed(3)}), +300s quote=${(q300.out / 1e6).toFixed(3)} (+${((q300.out - q0.out) / 1e6).toFixed(3)})`);
    out.decay = out.decay || {};
    out.decay[t.id] = { quoteNow: +(q0.out / 1e6).toFixed(4), quotePlus60s: +(q60.out / 1e6).toFixed(4), quotePlus300s: +(q300.out / 1e6).toFixed(4) };

    // (c) cached-state staleness: state cached at t0, quoted at t0+60s
    // WITHOUT re-decaying (what the first-paint cached quote does).
    const cachedAt60 = quoteFromState(st0, AMOUNT);
    const freshAt60 = q60;
    console.log(`  cached-state at +60s: ${(cachedAt60.out / 1e6).toFixed(3)} vs fresh ${((freshAt60.out) / 1e6).toFixed(3)} (cached overstates by ${((cachedAt60.out - freshAt60.out) / 1e6).toFixed(3)})`);
    out.cached = out.cached || {};
    out.cached[t.id] = { cachedQuoteAtPlus60s: +(cachedAt60.out / 1e6).toFixed(4), freshQuoteAtPlus60s: +(freshAt60.out / 1e6).toFixed(4) };

    // (d) one OTHER 10-coin NO buy between preview and send: apply it to
    // the state, then quote the user's YES 10.
    const afterNoBuy = applyNoBuy(st0, AMOUNT);
    const qAfter = quoteFromState(afterNoBuy, AMOUNT);
    const { capitalPhi: cp } = require("@pm-amm/sdk/math");
    const priceAfter = cp((afterNoBuy.y - afterNoBuy.x) / afterNoBuy.lEff) * 100;
    console.log(`  after one other 10-coin NO buy: yesPct=${priceAfter.toFixed(2)} quote10=${(qAfter.out / 1e6).toFixed(3)} (was ${(q0.out / 1e6).toFixed(3)}, +${((qAfter.out - q0.out) / 1e6).toFixed(3)})`);
    out.otherTrader = out.otherTrader || {};
    out.otherTrader[t.id] = { yesPctBefore: +(st0.price * 100).toFixed(3), yesPctAfterOneNoBuy: +priceAfter.toFixed(3), quoteBefore: +(q0.out / 1e6).toFixed(4), quoteAfterOneNoBuy: +(qAfter.out / 1e6).toFixed(4) };

    // (a) poll staleness: two more live reads 15s apart.
    for (let i = 1; i <= 2; i++) {
      await sleep(15000);
      try {
        const acct = await readMarket(readClient, t.pda);
        const now = Math.floor(Date.now() / 1000);
        const st = marketState(acct, now);
        const q = quoteSwap(acct, "usdcToYes", AMOUNT, now);
        console.log(`  t+${i * 15}s yesPct=${(st.price * 100).toFixed(2)} quote10=${(q.out / 1e6).toFixed(3)} (Δ vs t0: ${((q.out - q0.out) / 1e6).toFixed(3)})`);
        sample.reads.push({ at: new Date().toISOString(), yesPct: +(st.price * 100).toFixed(3), quote10: +(q.out / 1e6).toFixed(4) });
      } catch (e) {
        console.log(`  t+${i * 15}s read failed:`, e.message);
        sample.reads.push({ at: new Date().toISOString(), error: String(e.message || e) });
      }
    }
    out.samples.push(sample);
  }

  // (e) trade frequency on the live round (signatures in the last 15 min).
  if (round) {
    try {
      const sigs = await conn.getSignaturesForAddress(new PublicKey(round.pda), { limit: 100 });
      const nowSec = Math.floor(Date.now() / 1000);
      const recent = sigs.filter((s) => s.blockTime && s.blockTime > nowSec - 900);
      console.log(`\nround signatures: ${sigs.length} fetched, ${recent.length} in the last 15 min`);
      out.roundTrades = { fetched: sigs.length, last15min: recent.length };
    } catch (e) {
      console.log("round signatures failed:", e.message);
      out.roundTrades = { error: String(e.message || e) };
    }
  }

  fs.writeFileSync(`${process.env.HOME}/workspace/goals/solana-perps-prediction-markets-hackathon/hidden_files/quote-investigation-36-2026-12-03.json`, JSON.stringify(out, null, 2));
  console.log("\nWrote hidden_files/quote-investigation-36-2026-12-03.json");
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
