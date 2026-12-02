// Resolve the expired demo market (2+2=4 -> YES) and reclaim its LP seed,
// so the demo market is fully claimable in the app. Devnet only.
// Usage: node scripts/resolve-demo.cjs
// Writes to ../hidden_files/resolve-demo-2026-12-02.json

const fs = require("fs");
const path = require("path");
const { PublicKey } = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
} = require("@solana/spl-token");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "resolve-demo-2026-12-02.json");
const DEMO_PDA = "BVqwai6Jj7LPwYymvmSPAnDX8jh7SMe6cSTu9ikGYoh1";

async function tokenBal(conn, mint, owner) {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try {
    return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount);
  } catch {
    return 0;
  }
}

async function main() {
  const conn = H.getConnection();
  const kp = H.loadAutomationWallet();
  const client = H.getClient(conn, kp);
  const readClient = H.getReadClient(conn);
  const marketPda = new PublicKey(DEMO_PDA);
  const r = { pda: DEMO_PDA, steps: {}, startedAt: new Date().toISOString() };
  const usdcStart = await H.usdcBalance(conn, kp.publicKey);
  let m = await readClient.fetchMarket(marketPda);
  const st = H.marketState(m);
  console.log(`expired=${st.expired} resolved=${st.resolved} winner=${st.winner}`);
  if (!st.expired) throw new Error("demo market not expired yet");
  if (!st.resolved) {
    const sig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.resolveMarket({ signer: kp.publicKey, market: marketPda, side: "yes" })], "resolve yes");
    r.steps.resolve = { side: "yes", signature: sig, why: "2+2=4, demo question is true by definition" };
    console.log(`resolved YES: ${sig}`);
    m = await readClient.fetchMarket(marketPda);
  } else {
    r.steps.alreadyResolved = { winner: st.winner };
  }
  const accSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.accrue({ market: marketPda })], "accrue");
  r.steps.accrue = { signature: accSig };
  const yesMint = client.yesMint(marketPda);
  const noMint = client.noMint(marketPda);
  const ataIxs = [];
  for (const mint of [yesMint, noMint]) {
    const ata = getAssociatedTokenAddressSync(mint, kp.publicKey);
    if (!(await conn.getAccountInfo(ata))) {
      ataIxs.push(createAssociatedTokenAccountInstruction(kp.publicKey, ata, kp.publicKey, mint));
    }
  }
  const resSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), ...ataIxs, await client.ix.claimLpResiduals({ signer: kp.publicKey, market: marketPda })], "claimLpResiduals");
  r.steps.claimLpResiduals = { signature: resSig };
  console.log(`claimLpResiduals: ${resSig}`);
  let yesBal = await tokenBal(conn, yesMint, kp.publicKey);
  let noBal = await tokenBal(conn, noMint, kp.publicKey);
  console.log(`YES=${yesBal} NO=${noBal}`);
  const pairs = Math.floor(Math.min(yesBal, noBal) * 1_000_000) / 1_000_000;
  if (pairs >= 0.000001) {
    const before = await H.usdcBalance(conn, kp.publicKey);
    const redSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.redeemPair({ signer: kp.publicKey, market: marketPda, amount: Math.floor(pairs * 1_000_000), collateralMint: H.USDC_MINT })], `redeemPair ${pairs}`);
    const after = await H.usdcBalance(conn, kp.publicKey);
    r.steps.redeemPair = { signature: redSig, pairs, gained: +(after - before).toFixed(4) };
    console.log(`redeemPair ${pairs}: ${redSig} (+${(after - before).toFixed(4)})`);
    yesBal = await tokenBal(conn, yesMint, kp.publicKey);
    noBal = await tokenBal(conn, noMint, kp.publicKey);
  }
  const winBal = m.winningSide === 1 ? yesBal : noBal;
  if (winBal > 0.000001) {
    const before = await H.usdcBalance(conn, kp.publicKey);
    const claimSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.claimWinnings({ signer: kp.publicKey, market: marketPda, collateralMint: H.USDC_MINT })], "claimWinnings");
    const after = await H.usdcBalance(conn, kp.publicKey);
    r.steps.claimWinnings = { signature: claimSig, gained: +(after - before).toFixed(4) };
    console.log(`claimWinnings: ${claimSig} (+${(after - before).toFixed(4)})`);
  }
  const usdcEnd = await H.usdcBalance(conn, kp.publicKey);
  r.usdcBefore = usdcStart;
  r.usdcAfter = usdcEnd;
  r.reclaimed = +(usdcEnd - usdcStart).toFixed(4);
  r.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(r, null, 2));
  console.log(`\nDEMO RESOLVED YES, reclaimed +${r.reclaimed} mUSDC (${usdcStart} -> ${usdcEnd})`);
}

main().catch((e) => {
  console.error("RESOLVE-DEMO FAILED:", (e && e.stack) || e);
  process.exit(1);
});
