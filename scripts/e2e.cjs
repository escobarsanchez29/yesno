// YesNo end-to-end test on devnet — full market lifecycle with a real wallet.
// DEVNET ONLY. Usage: node scripts/e2e.cjs
//   1. faucet: fresh wallet claims 1,000 mUSDC (proves the burner funding path)
//   2. builder creates a 600s market, seeds 50 mUSDC
//   NOTE: duration must be 600s, not 300s — the program enforces a minimum
//   duration (~300s) measured on-chain at execution time, so a 300s endTs
//   computed before signing lands a few seconds short and fails with
//   InvalidDuration (6012). 600s leaves comfortable margin.
//   3. builder buys YES 5 mUSDC (exact quote via quoteSwap)
//   4. builder buys NO 5 mUSDC
//   5. builder redeems 1 YES+NO pair -> +1 mUSDC (proves redeemPair)
//   6. wait for expiry, resolve YES
//   7. claim winnings -> mUSDC back (proves claimWinnings)
//   8. read-only checks: fetchMarket + fetchAllMarkets list the market
//   Every step records its tx signature to ../hidden_files/e2e-2026-12-02.json.
//   NOTE: buys on both sides use the builder wallet because the disposable
//   wallet has 0 SOL and every free SOL source needs a human (faucet.solana.com
//   = GitHub login + captcha). Burner-wallet (browser) trading is tested
//   separately once the app is deployed.

const fs = require("fs");
const path = require("path");
const { Keypair, PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { randomU48 } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "e2e-2026-12-02.json");
const results = { startedAt: new Date().toISOString(), steps: {} };
function step(name, data) {
  results.steps[name] = { at: new Date().toISOString(), ...data };
  console.log(`\n== ${name} ==`, JSON.stringify(data));
}
function save() {
  results.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(results, null, 2));
  console.log(`\nwrote ${OUT_JSON}`);
}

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
  console.log(`builder ${kp.publicKey.toBase58()}`);
  const sol = await H.solBalance(conn, kp.publicKey);
  console.log(`SOL: ${sol}`);
  if (sol < 0.2) throw new Error(`only ${sol} devnet SOL — need >= 0.2. Claim 5 SOL at https://faucet.solana.com for ${kp.publicKey.toBase58()}.`);

  // 0. fund check
  let usdc = await H.usdcBalance(conn, kp.publicKey);
  console.log(`mUSDC: ${usdc}`);
  if (usdc < 100) {
    console.log("claiming faucet mUSDC for builder…");
    const res = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: kp.publicKey.toBase58() }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`faucet ${res.status}: ${JSON.stringify(body)}`);
    await H.pollConfirm(conn, body.signature);
    step("faucet_builder", { signature: body.signature, amount: body.amount, sol: body.sol ?? 0, solSkipped: body.solSkipped || null });
    usdc = await H.usdcBalance(conn, kp.publicKey);
  }
  console.log(`mUSDC ready: ${usdc}`);

  // 1. fresh wallet faucet claim (burner funding path, mUSDC leg)
  const fresh = Keypair.generate();
  const fres = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: fresh.publicKey.toBase58(), role: "player" }),
  });
  const fbody = await fres.json();
  if (!fres.ok) throw new Error(`fresh-wallet faucet ${fres.status}: ${JSON.stringify(fbody)}`);
  await H.pollConfirm(conn, fbody.signature);
  const freshUsdc = await H.usdcBalance(conn, fresh.publicKey);
  step("faucet_fresh_player", {
    wallet: fresh.publicKey.toBase58(), signature: fbody.signature,
    amount: fbody.amount, sol: fbody.sol ?? 0, solSkipped: fbody.solSkipped || null,
    usdcAfter: freshUsdc, ok: freshUsdc === 1000,
  });

  const client = H.getClient(conn, kp);
  const readClient = H.getReadClient(conn);

  // 2. create 600s market (see NOTE above — 300s fails InvalidDuration)
  const marketId = randomU48();
  const marketPda = client.marketPda(marketId);
  const endTs = Math.floor(Date.now() / 1000) + 600;
  const name = `YesNo E2E ${new Date().toISOString().slice(0, 16)}`;
  const createIxs = [H.computeBudgetIx()];
  createIxs.push(await client.ix.initializeMarket({
    authority: kp.publicKey, marketId, endTs, name,
    initialPriceBps: 5000, collateralMint: H.USDC_MINT,
  }));
  createIxs.push(...await H.ataPreIxs(conn, kp.publicKey, [H.USDC_MINT]));
  createIxs.push(await client.ix.depositLiquidity({
    signer: kp.publicKey, market: marketPda, amount: 50_000_000, collateralMint: H.USDC_MINT,
  }));
  const createSig = await H.sendTx(conn, kp, createIxs, "create market");
  step("create_market", {
    marketId: Number(marketId), marketPda: marketPda.toBase58(), name,
    endTs, signature: createSig,
    url: `https://pm-amm-devnet.vercel.app/market/${Number(marketId)}`,
  });

  const fetchM = async () => {
    const m = await readClient.fetchMarket(marketPda);
    if (!m) throw new Error("market not found on-chain after create");
    return m;
  };
  let m = await fetchM();
  step("read_market", { priceYesPct: +(H.marketState(m).price * 100).toFixed(2), ok: true });

  // helper: buy side with exact quote
  async function buy(dir, amountUsdc) {
    m = await fetchM();
    const q = H.quoteSwap(m, dir, amountUsdc * 1_000_000);
    const pre = [client.yesMint(marketPda), client.noMint(marketPda), H.USDC_MINT];
    const ixs = [H.computeBudgetIx(), ...await H.ataPreIxs(conn, kp.publicKey, pre)];
    // DAO + creator fee ATAs: mirror the SDK's send.swap exactly.
    // (1) PROTOCOL_DAO is a PDA (off-curve) — ATA derivation MUST pass
    // allowOwnerOffCurve=true, otherwise getAssociatedTokenAddressSync throws
    // TokenOwnerOffCurveError (which has an EMPTY message — this killed E2E
    // run 2 with a blank "E2E FAILED:" line).
    // (2) Creator fee ATA only when the swapper is NOT the creator: when
    // the swapper IS the creator the program takes creatorUsdc=None (the
    // IDL marks it optional), and a creator ATA would duplicate
    // user_collateral. In E2E the builder is the creator, so it is skipped.
    const { getAssociatedTokenAddressSync: ata } = require("@solana/spl-token");
    const { createAssociatedTokenAccountIdempotentInstruction: mkAta } = require("@solana/spl-token");
    const { PROTOCOL_DAO } = require("@pm-amm/sdk");
    const daoAta = ata(H.USDC_MINT, PROTOCOL_DAO, true);
    if (!(await conn.getAccountInfo(daoAta))) ixs.push(mkAta(kp.publicKey, daoAta, PROTOCOL_DAO, H.USDC_MINT));
    if (!m.authority.equals(kp.publicKey)) {
      const creatorAta = ata(H.USDC_MINT, m.authority, true);
      if (!(await conn.getAccountInfo(creatorAta))) ixs.push(mkAta(kp.publicKey, creatorAta, m.authority, H.USDC_MINT));
    }
    ixs.push(await client.ix.swap({
      signer: kp.publicKey, market: marketPda, direction: dir,
      amountIn: amountUsdc * 1_000_000, minOutput: H.minOutput(q), creatorAuthority: kp.publicKey,
      collateralMint: H.USDC_MINT,
    }));
    const sig = await H.sendTx(conn, kp, ixs, `swap ${dir}`);
    return { sig, out: q.out / 1_000_000, fee: q.fee / 1_000_000 };
  }

  // 3. buy YES 5
  const buyYes = await buy("usdcToYes", 5);
  const yesAfter = await tokenBal(conn, client.yesMint(marketPda), kp.publicKey);
  step("buy_yes", { ...buyYes, yesBalance: yesAfter, ok: yesAfter > 0 });

  // 4. buy NO 5
  const buyNo = await buy("usdcToNo", 5);
  const noAfter = await tokenBal(conn, client.noMint(marketPda), kp.publicKey);
  m = await fetchM();
  step("buy_no", { ...buyNo, noBalance: noAfter, priceYesPct: +(H.marketState(m).price * 100).toFixed(2), ok: noAfter > 0 });

  // 5. redeem 1 pair -> +1 mUSDC
  const usdcBeforeRedeem = await H.usdcBalance(conn, kp.publicKey);
  const redeemIxs = [H.computeBudgetIx()];
  redeemIxs.push(await client.ix.redeemPair({
    signer: kp.publicKey, market: marketPda, amount: 1_000_000, collateralMint: H.USDC_MINT,
  }));
  const redeemSig = await H.sendTx(conn, kp, redeemIxs, "redeemPair 1");
  const usdcAfterRedeem = await H.usdcBalance(conn, kp.publicKey);
  step("redeem_pair", {
    signature: redeemSig, usdcBefore: usdcBeforeRedeem, usdcAfter: usdcAfterRedeem,
    gained: +(usdcAfterRedeem - usdcBeforeRedeem).toFixed(4), ok: usdcAfterRedeem - usdcBeforeRedeem > 0.9,
  });

  // 6. wait for expiry
  const waitSecs = endTs - Math.floor(Date.now() / 1000) + 5;
  console.log(`\nwaiting ${waitSecs}s for market expiry…`);
  await H.sleep(waitSecs * 1000);
  m = await fetchM();
  step("expired", { expired: H.marketState(m).expired, ok: H.marketState(m).expired });

  // 7. resolve YES
  const resolveIxs = [H.computeBudgetIx()];
  resolveIxs.push(await client.ix.resolveMarket({ signer: kp.publicKey, market: marketPda, side: "yes" }));
  const resolveSig = await H.sendTx(conn, kp, resolveIxs, "resolve YES");
  m = await fetchM();
  step("resolve_yes", { signature: resolveSig, winningSide: m.winningSide, ok: m.winningSide === 1 });

  // 8. claim winnings
  const yesBefore = await tokenBal(conn, client.yesMint(marketPda), kp.publicKey);
  const usdcBeforeClaim = await H.usdcBalance(conn, kp.publicKey);
  const claimIxs = [H.computeBudgetIx()];
  claimIxs.push(await client.ix.claimWinnings({ signer: kp.publicKey, market: marketPda, collateralMint: H.USDC_MINT }));
  const claimSig = await H.sendTx(conn, kp, claimIxs, "claimWinnings");
  const yesAfterClaim = await tokenBal(conn, client.yesMint(marketPda), kp.publicKey);
  const usdcAfterClaim = await H.usdcBalance(conn, kp.publicKey);
  step("claim_winnings", {
    signature: claimSig, yesBefore, yesAfter: yesAfterClaim,
    usdcBefore: usdcBeforeClaim, usdcAfter: usdcAfterClaim,
    gained: +(usdcAfterClaim - usdcBeforeClaim).toFixed(4),
    ok: usdcAfterClaim > usdcBeforeClaim && yesAfterClaim < yesBefore,
  });

  // 9. listing: market shows up in fetchAllMarkets
  const all = await readClient.fetchAllMarkets(443);
  const found = all.some((x) => x.publicKey.equals(marketPda));
  step("list_markets", { totalOnChain: all.length, e2eMarketListed: found, ok: found });

  save();
  const failed = Object.entries(results.steps).filter(([, s]) => s.ok === false);
  if (failed.length) {
    console.error(`\nE2E FAILED steps: ${failed.map(([k]) => k).join(", ")}`);
    process.exit(1);
  }
  console.log("\nE2E ALL STEPS OK");
}

main().catch((e) => {
  console.error("E2E FAILED:", (e && e.stack) || e);
  try { save(); } catch {}
  process.exit(1);
});
