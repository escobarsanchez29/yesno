// YesNo SELL test on devnet — the one feature with no on-chain proof yet.
// DEVNET ONLY. Usage: node scripts/test-sell.cjs
//   1. fresh wallet: 0.05 SOL transferred from the builder (fees) + 1,000
//      mUSDC from the pm-AMM faucet (exactly the path a real visitor's
//      burner wallet takes — the fresh wallet is NOT the market creator,
//      so this also exercises the creator-fee-ATA leg the UI uses).
//   2. buy YES 5 mUSDC on the live btc-65k market (PDA from lib/markets.ts)
//   3. sell ALL YES (yesToUsdc) with the exact quote — proves the SELL button
//   4. verify YES balance is 0 and mUSDC came back
//   Every step records its tx signature to ../hidden_files/sell-test-2026-12-02.json.

const fs = require("fs");
const path = require("path");
const { Keypair, PublicKey, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction: mkAta } = require("@solana/spl-token");
const { PROTOCOL_DAO } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "sell-test-2026-12-02.json");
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

const MARKET_PDA = new PublicKey("2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ"); // btc-65k

async function main() {
  const conn = H.getConnection();
  const builder = H.loadAutomationWallet();
  console.log(`builder ${builder.publicKey.toBase58()}`);
  const sol = await H.solBalance(conn, builder.publicKey);
  console.log(`builder SOL: ${sol}`);
  if (sol < 0.2) throw new Error(`builder only has ${sol} devnet SOL — need >= 0.2`);

  // 1. fresh wallet: SOL for fees + mUSDC from faucet (burner path)
  const fresh = Keypair.generate();
  console.log(`fresh wallet ${fresh.publicKey.toBase58()}`);
  const fundSolSig = await H.sendTx(conn, builder, [
    SystemProgram.transfer({
      fromPubkey: builder.publicKey,
      toPubkey: fresh.publicKey,
      lamports: 50_000_000, // 0.05 SOL — more than enough for 2 swaps
    }),
  ], "fund fresh wallet 0.05 SOL");
  step("fund_sol", { wallet: fresh.publicKey.toBase58(), signature: fundSolSig, sol: 0.05 });

  const fres = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: fresh.publicKey.toBase58(), role: "player" }),
  });
  const fbody = await fres.json();
  if (!fres.ok) throw new Error(`faucet ${fres.status}: ${JSON.stringify(fbody)}`);
  await H.pollConfirm(conn, fbody.signature);
  const freshUsdc = await H.usdcBalance(conn, fresh.publicKey);
  step("faucet_fresh_player", {
    wallet: fresh.publicKey.toBase58(), signature: fbody.signature,
    amount: fbody.amount, sol: fbody.sol ?? 0, solSkipped: fbody.solSkipped || null,
    usdcAfter: freshUsdc, ok: freshUsdc === 1000,
  });

  const client = H.getClient(conn, fresh);
  const readClient = H.getReadClient(conn);
  const fetchM = async () => {
    const m = await readClient.fetchMarket(MARKET_PDA);
    if (!m) throw new Error("btc-65k market not found on-chain");
    return m;
  };
  let m = await fetchM();
  step("read_market", {
    marketId: m.marketId ? Number(m.marketId) : null,
    priceYesPct: +(H.marketState(m).price * 100).toFixed(2),
    resolved: m.resolved, ok: !m.resolved,
  });

  // swap helper for the fresh (non-creator) wallet — mirrors the SDK's
  // send.swap: DAO ATA (off-curve owner!) + creator fee ATA, both created
  // by the swapper when missing. creatorAuthority = the market authority.
  async function swap(dir, amountRaw) {
    m = await fetchM();
    const q = H.quoteSwap(m, dir, amountRaw);
    const pre = [client.yesMint(MARKET_PDA), client.noMint(MARKET_PDA), H.USDC_MINT];
    const ixs = [H.computeBudgetIx(), ...await H.ataPreIxs(conn, fresh.publicKey, pre)];
    const daoAta = getAssociatedTokenAddressSync(H.USDC_MINT, PROTOCOL_DAO, true);
    if (!(await conn.getAccountInfo(daoAta))) ixs.push(mkAta(fresh.publicKey, daoAta, PROTOCOL_DAO, H.USDC_MINT));
    if (!m.authority.equals(fresh.publicKey)) {
      const creatorAta = getAssociatedTokenAddressSync(H.USDC_MINT, m.authority, true);
      if (!(await conn.getAccountInfo(creatorAta))) ixs.push(mkAta(fresh.publicKey, creatorAta, m.authority, H.USDC_MINT));
    }
    ixs.push(await client.ix.swap({
      signer: fresh.publicKey, market: MARKET_PDA, direction: dir,
      amountIn: amountRaw, minOutput: H.minOutput(q),
      creatorAuthority: m.authority, collateralMint: H.USDC_MINT,
    }));
    const sig = await H.sendTx(conn, fresh, ixs, `swap ${dir}`);
    return { sig, out: q.out / 1_000_000, fee: q.fee / 1_000_000 };
  }

  // 2. buy YES 5 mUSDC
  const usdcBeforeBuy = await H.usdcBalance(conn, fresh.publicKey);
  const buyYes = await swap("usdcToYes", 5_000_000);
  const yesAfter = await tokenBal(conn, client.yesMint(MARKET_PDA), fresh.publicKey);
  step("buy_yes", {
    ...buyYes, usdcBefore: usdcBeforeBuy, yesBalance: yesAfter,
    ok: yesAfter > 0,
  });

  // 3. SELL all YES (yesToUsdc) — the untested button
  const usdcBeforeSell = await H.usdcBalance(conn, fresh.publicKey);
  const sellYes = await swap("yesToUsdc", Math.floor(yesAfter * 1_000_000));
  const yesAfterSell = await tokenBal(conn, client.yesMint(MARKET_PDA), fresh.publicKey);
  const usdcAfterSell = await H.usdcBalance(conn, fresh.publicKey);
  step("sell_yes", {
    ...sellYes,
    soldShares: yesAfter, yesBalanceAfter: yesAfterSell,
    usdcBefore: usdcBeforeSell, usdcAfter: usdcAfterSell,
    gained: +(usdcAfterSell - usdcBeforeSell).toFixed(4),
    ok: yesAfterSell === 0 && usdcAfterSell > usdcBeforeSell,
  });

  // 4. market still healthy after the round trip
  m = await fetchM();
  step("read_market_after", {
    priceYesPct: +(H.marketState(m).price * 100).toFixed(2),
    resolved: m.resolved, ok: !m.resolved,
  });

  save();
  const failed = Object.entries(results.steps).filter(([, s]) => s.ok === false);
  if (failed.length) {
    console.error(`\nSELL TEST FAILED steps: ${failed.map(([k]) => k).join(", ")}`);
    process.exit(1);
  }
  console.log("\nSELL TEST ALL STEPS OK");
}

main().catch((e) => {
  console.error("SELL TEST FAILED:", (e && e.stack) || e);
  try { save(); } catch {}
  process.exit(1);
});
