// Investigation for §19 finding #3 (preview "12.1 shares" vs actual 13.4)
// and #4 (post-trade price), plus the finding #5 latency baseline.
// Usage: node scripts/investigate-preview-19.cjs
// Writes: hidden_files/preview-investigation-19-2026-12-02.json
//
// DOES send two real devnet swaps with the builder wallet (buy 10 mUSDC YES
// on btc-65k, then sell it all back so the market ends where it started).
// Devnet play money only; round-trip cost is ~0.4 coins of fees+impact.
const fs = require("fs");
const { PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { capitalPhi, phi } = require("@pm-amm/sdk/math");
const H = require("./sol.cjs");

const BTC65K = new PublicKey("2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ");
const USDC_MINT = H.USDC_MINT;
const OUT = `${process.env.HOME}/workspace/goals/solana-perps-prediction-markets-hackathon/hidden_files/preview-investigation-19-2026-12-02.json`;
const out = { startedAt: new Date().toISOString() };

// ---- curve math (ported from lib/pm-amm-helpers.ts) for the post-trade state ----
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
const xFromY = (y, L) => y - L * solveU(baseFn, y / L, true);
const yFromX = (x, L) => {
  const u = solveU((v) => baseFn(v) - v, x / L, false);
  return x + u * L;
};
/** Post-trade YES price (%) for a swap, from the SAME state+quote the UI uses. */
function postTradePrice(m, direction, amountIn, now) {
  const s = H.marketState(m, now);
  const q = H.quoteSwap(m, direction, amountIn, now);
  const { x, y, lEff: L } = s;
  let xp, yp;
  const gross = q.out + q.fee;
  if (direction === "usdcToYes") { const dIn = amountIn - q.fee; xp = x + dIn - q.out; yp = y + dIn; }
  else if (direction === "usdcToNo") { const dIn = amountIn - q.fee; xp = x + dIn; yp = y + dIn - q.out; }
  else if (direction === "yesToUsdc") { xp = x + amountIn; yp = y - gross; }
  else if (direction === "noToUsdc") { xp = x - gross; yp = y + amountIn; }
  else if (direction === "yesToNo") { xp = x + amountIn; yp = y - q.out; }
  else { xp = x - q.out; yp = y + amountIn; }
  return { pricePct: capitalPhi((yp - xp) / L) * 100, xp, yp };
}
/** UI-style quote for a second buy on a post-trade state (plain numbers). */
function quoteOnState(x, y, L, direction, amountIn) {
  const feeIn = Math.floor((amountIn * 200) / 10_000);
  const dIn = amountIn - feeIn;
  const gross = Math.max(Math.floor(dIn + (x - xFromY(y + dIn, L))), 0);
  return gross / 1_000_000;
}

async function tokenBal(conn, mint, owner) {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try { return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount); } catch { return 0; }
}

async function main() {
  const conn = H.getConnection();
  const readClient = H.getReadClient(conn);
  const builder = H.loadAutomationWallet();
  console.log("builder:", builder.publicKey.toBase58());
  const sol = await H.solBalance(conn, builder.publicKey);
  const usdc = await H.usdcBalance(conn, builder.publicKey);
  console.log(`builder SOL ${sol} mUSDC ${usdc}`);
  if (sol < 0.05 || usdc < 11) throw new Error(`builder needs SOL>=0.05 and mUSDC>=11 (has ${sol} / ${usdc})`);

  // ---- 1. Current state + UI-style quote (exactly how MarketClient quotes) ----
  const [acct0] = await readClient.program.account.market.fetchMultiple([BTC65K]);
  if (!acct0) throw new Error("btc-65k market account not found");
  const now0 = Math.floor(Date.now() / 1000);
  const st0 = H.marketState(acct0, now0);
  const q0 = H.quoteSwap(acct0, "usdcToYes", 10_000_000, now0);
  const ptp = postTradePrice(acct0, "usdcToYes", 10_000_000, now0);
  // Clock-skew hypothesis: what would the UI preview say if the browser
  // clock were ahead (marketState rescales reserves by now)?
  const skew = {};
  for (const h of [12, 24, 36]) {
    skew[`+${h}h`] = H.quoteSwap(acct0, "usdcToYes", 10_000_000, now0 + h * 3600).out / 1_000_000;
  }
  // Post-trade-preview hypothesis: quote for a SECOND 10-coin buy on the
  // state after this buy (price ~78%).
  const secondBuyQuote = quoteOnState(ptp.xp, ptp.yp, st0.lEff, "usdcToYes", 10_000_000);
  out.before = {
    fetchedAt: new Date().toISOString(),
    pricePct: st0.price * 100,
    uiQuote10: q0.out / 1_000_000,
    quoteFee: q0.fee / 1_000_000,
    postTradePricePct: ptp.pricePct,
    secondBuyQuote10: secondBuyQuote,
    clockSkewQuotes: skew,
  };
  console.log("\n== before ==", JSON.stringify(out.before, null, 2));

  // ---- 2. REAL buy: 10 mUSDC YES, minOutput from the UI-style quote ----
  const yesMint = readClient.yesMint(BTC65K);
  const noMint = readClient.noMint(BTC65K);
  const yesBefore = await tokenBal(conn, yesMint, builder.publicKey);
  const usdcBefore = await tokenBal(conn, USDC_MINT, builder.publicKey);
  const minOut = H.minOutput(q0);
  const preIxs = await H.ataPreIxs(conn, builder.publicKey, [yesMint, noMint, USDC_MINT]);
  const swapIx = await readClient.ix.swap({ signer: builder.publicKey, market: BTC65K, direction: "usdcToYes", amountIn: 10_000_000, minOutput: minOut });
  const buySig = await H.sendTx(conn, builder, [H.computeBudgetIx(), ...preIxs, swapIx], "buy YES 10");
  const yesAfter = await tokenBal(conn, yesMint, builder.publicKey);
  const usdcAfter = await tokenBal(conn, USDC_MINT, builder.publicKey);
  const [acct1] = await readClient.program.account.market.fetchMultiple([BTC65K]);
  const st1 = H.marketState(acct1);
  out.buy = {
    sig: buySig,
    uiQuote10: q0.out / 1_000_000,
    actualYesReceived: yesAfter - yesBefore,
    usdcSpent: usdcBefore - usdcAfter,
    priceAfterPct: st1.price * 100,
    predictedPostTradePricePct: ptp.pricePct,
    quoteVsActualDiffPct: ((yesAfter - yesBefore) / (q0.out / 1_000_000) - 1) * 100,
  };
  console.log("\n== buy ==", JSON.stringify(out.buy, null, 2));

  // ---- 3. Quote for a second buy on the ACTUAL post-trade state ----
  const q1 = H.quoteSwap(acct1, "usdcToYes", 10_000_000);
  out.afterBuy = {
    pricePct: st1.price * 100,
    secondBuyQuote10: q1.out / 1_000_000,
    predictedSecondBuyQuote10: secondBuyQuote,
  };
  console.log("\n== after buy ==", JSON.stringify(out.afterBuy, null, 2));

  // ---- 4. Sell it all back (restore the market to ~69%) ----
  const heldRaw = Math.floor((yesAfter - yesBefore) * 1_000_000);
  // Re-read YES balance fresh (the buy's position).
  const heldNow = await tokenBal(conn, yesMint, builder.publicKey);
  const heldRawNow = Math.floor(heldNow * 1_000_000);
  const qSell = H.quoteSwap(acct1, "yesToUsdc", heldRawNow);
  const sellIx = await readClient.ix.swap({ signer: builder.publicKey, market: BTC65K, direction: "yesToUsdc", amountIn: heldRawNow, minOutput: H.minOutput(qSell) });
  const sellSig = await H.sendTx(conn, builder, [H.computeBudgetIx(), sellIx], "sell all YES");
  const yesFinal = await tokenBal(conn, yesMint, builder.publicKey);
  const usdcFinal = await tokenBal(conn, USDC_MINT, builder.publicKey);
  const [acct2] = await readClient.program.account.market.fetchMultiple([BTC65K]);
  const st2 = H.marketState(acct2);
  out.sellBack = {
    sig: sellSig,
    yesSold: heldNow,
    sellQuoteCoins: qSell.out / 1_000_000,
    usdcAfterSell: usdcFinal,
    roundTripCostCoins: usdcBefore - usdcFinal,
    yesRemaining: yesFinal,
    priceAfterPct: st2.price * 100,
  };
  console.log("\n== sell back ==", JSON.stringify(out.sellBack, null, 2));

  // ---- 5. Finding #5 baseline: getBalances latency over the public RPC ----
  const lat = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const ata = getAssociatedTokenAddressSync(USDC_MINT, builder.publicKey);
    await Promise.all([
      conn.getBalance(builder.publicKey),
      conn.getTokenAccountBalance(ata).catch(() => null),
    ]);
    lat.push(Date.now() - t0);
  }
  out.walletLatencyMs = { getBalancesParallel: lat };
  console.log("\n== wallet latency (ms) ==", JSON.stringify(lat));

  out.finishedAt = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${OUT}`);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
