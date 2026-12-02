// Reclaim LP seed from expired test markets (devnet only).
// The first (buggy) seed run left an orphan 10-min btc-95k market (50 mUSDC),
// and E2E runs 2+3 each seeded a 600s test market (50 mUSDC each).
// For each: resolve if needed -> accrue -> claimLpResiduals -> redeem pairs
// -> claim winnings for leftover winning tokens. Frees ~120-140 mUSDC so
// batch-2 seeding (30 markets) can use 20 mUSDC seeds instead of 15.
// Usage: node scripts/reclaim-test-markets.cjs
// Writes results to ../hidden_files/reclaim-2026-12-02.json

const fs = require("fs");
const path = require("path");
const { PublicKey } = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
} = require("@solana/spl-token");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "reclaim-2026-12-02.json");

// PDA, side to resolve with, why that side is honest.
const MARKETS = [
  {
    id: "orphan-btc-95k",
    pda: "5zVhVRYrzHtBsGboqj3Y6C3QgamnvVXQz5t77ZmwqXr4",
    side: "no",
    why: "10-min market: BTC did not trade above $95k in the 10 minutes it lived (spot was below $95k all day Dec 1-2).",
  },
  {
    id: "e2e-run2",
    pda: "vLSY9pxVGjNFjEXmD16GxqoABZRtf9eKoDxwamwFCZ7",
    side: "yes",
    why: "Dummy E2E market, no trades; resolved YES by the same convention as E2E run 3.",
  },
  {
    id: "e2e-run3",
    pda: "462V4ssjPF8ZAhB92Mpr1zNLvTuktviiu5i78hoWZCaW",
    side: null, // already resolved YES by E2E run 3
    why: "Already resolved YES by E2E run 3; winnings already claimed.",
  },
];

const results = { startedAt: new Date().toISOString(), markets: {} };

async function tokenBal(conn, mint, owner) {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try {
    return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount);
  } catch {
    return 0;
  }
}

// claimLpResiduals expects the user's YES/NO token accounts to ALREADY
// exist (AccountNotInitialized 3012 otherwise) — create them if missing.
async function ensureAtaIx(conn, kp, mint, owner) {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  const info = await conn.getAccountInfo(ata);
  if (info) return null;
  return createAssociatedTokenAccountInstruction(kp.publicKey, ata, owner, mint);
}

async function main() {
  const conn = H.getConnection();
  const kp = H.loadAutomationWallet();
  const client = H.getClient(conn, kp);
  const readClient = H.getReadClient(conn);
  console.log(`builder ${kp.publicKey.toBase58()}`);
  const usdcStart = await H.usdcBalance(conn, kp.publicKey);
  console.log(`mUSDC before: ${usdcStart}`);

  for (const tm of MARKETS) {
    const marketPda = new PublicKey(tm.pda);
    const r = { pda: tm.pda, steps: {} };
    console.log(`\n== ${tm.id} ==`);
    let m = await readClient.fetchMarket(marketPda);
    if (!m) {
      console.log("  market not found on-chain, skipping");
      r.steps.notFound = true;
      results.markets[tm.id] = r;
      continue;
    }
    const st = H.marketState(m);
    console.log(`  expired=${st.expired} resolved=${st.resolved} winner=${st.winner}`);
    if (!st.resolved) {
      if (!st.expired) {
        console.log("  NOT expired yet — cannot resolve; skipping (retry later)");
        r.steps.notExpired = true;
        results.markets[tm.id] = r;
        continue;
      }
      const sig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.resolveMarket({ signer: kp.publicKey, market: marketPda, side: tm.side })], `resolve ${tm.side}`);
      console.log(`  resolved ${tm.side}: ${sig}`);
      r.steps.resolve = { side: tm.side, signature: sig, why: tm.why };
      m = await readClient.fetchMarket(marketPda);
    } else {
      r.steps.alreadyResolved = { winner: st.winner };
    }
    const winningSide = m.winningSide; // 1 = yes, 2 = no
    // accrue first so residuals are computed on fresh reserves
    try {
      const accSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.accrue({ market: marketPda })], "accrue");
      r.steps.accrue = { signature: accSig };
      console.log(`  accrued: ${accSig}`);
    } catch (e) {
      console.log(`  accrue failed (continuing): ${e.message}`);
      r.steps.accrue = { error: e.message };
    }
    // claim LP residuals -> YES/NO tokens to builder (ATAs must exist first)
    const yesMint = client.yesMint(marketPda);
    const noMint = client.noMint(marketPda);
    const ataIxs = [];
    for (const mint of [yesMint, noMint]) {
      const ix = await ensureAtaIx(conn, kp, mint, kp.publicKey);
      if (ix) ataIxs.push(ix);
    }
    const resSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), ...ataIxs, await client.ix.claimLpResiduals({ signer: kp.publicKey, market: marketPda })], "claimLpResiduals");
    r.steps.claimLpResiduals = { signature: resSig, atasCreated: ataIxs.length };
    console.log(`  claimLpResiduals: ${resSig} (ATAs created: ${ataIxs.length})`);
    let yesBal = await tokenBal(conn, yesMint, kp.publicKey);
    let noBal = await tokenBal(conn, noMint, kp.publicKey);
    console.log(`  YES=${yesBal} NO=${noBal} after residuals`);
    // redeem pairs 1:1 -> USDC
    const pairs = Math.floor(Math.min(yesBal, noBal) * 1_000_000) / 1_000_000;
    if (pairs >= 0.000001) {
      const usdcBefore = await H.usdcBalance(conn, kp.publicKey);
      const redSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.redeemPair({ signer: kp.publicKey, market: marketPda, amount: Math.floor(pairs * 1_000_000), collateralMint: H.USDC_MINT })], `redeemPair ${pairs}`);
      const usdcAfter = await H.usdcBalance(conn, kp.publicKey);
      r.steps.redeemPair = { signature: redSig, pairs, gained: +(usdcAfter - usdcBefore).toFixed(4) };
      console.log(`  redeemPair ${pairs}: ${redSig} (+${(usdcAfter - usdcBefore).toFixed(4)} mUSDC)`);
      yesBal = await tokenBal(conn, yesMint, kp.publicKey);
      noBal = await tokenBal(conn, noMint, kp.publicKey);
    }
    // claim winnings for leftover winning-side tokens
    const winBal = winningSide === 1 ? yesBal : noBal;
    if (winBal > 0.000001) {
      const usdcBefore = await H.usdcBalance(conn, kp.publicKey);
      const claimSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.claimWinnings({ signer: kp.publicKey, market: marketPda, collateralMint: H.USDC_MINT })], "claimWinnings");
      const usdcAfter = await H.usdcBalance(conn, kp.publicKey);
      r.steps.claimWinnings = { signature: claimSig, gained: +(usdcAfter - usdcBefore).toFixed(4) };
      console.log(`  claimWinnings: ${claimSig} (+${(usdcAfter - usdcBefore).toFixed(4)} mUSDC)`);
    } else {
      console.log(`  no leftover winning tokens to claim (YES=${yesBal} NO=${noBal})`);
    }
    r.steps.usdcAfterMarket = await H.usdcBalance(conn, kp.publicKey);
    results.markets[tm.id] = r;
  }

  const usdcEnd = await H.usdcBalance(conn, kp.publicKey);
  results.usdcBefore = usdcStart;
  results.usdcAfter = usdcEnd;
  results.reclaimed = +(usdcEnd - usdcStart).toFixed(4);
  results.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(results, null, 2));
  console.log(`\nRECLAIMED: +${results.reclaimed} mUSDC (${usdcStart} -> ${usdcEnd})`);
  console.log(`wrote ${OUT_JSON}`);
}

main().catch((e) => {
  console.error("RECLAIM FAILED:", (e && e.stack) || e);
  try {
    results.finishedAt = new Date().toISOString();
    results.error = String((e && e.message) || e);
    fs.writeFileSync(OUT_JSON, JSON.stringify(results, null, 2));
  } catch {}
  process.exit(1);
});
