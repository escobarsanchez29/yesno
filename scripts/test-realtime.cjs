// YesNo REALTIME test on devnet — proves a trade in one session is visible
// to another session on the next poll.
// DEVNET ONLY. Usage: node scripts/test-realtime.cjs
//   Session A (reader): read the btc-65k YES price via the same read path
//     the app uses (readClient.fetchMarket + marketState).
//   Session B (trader): a fresh wallet (0.05 SOL from the builder + 1,000
//     mUSDC from the faucet, exactly like a visitor's burner wallet) buys
//     YES 5 mUSDC on btc-65k.
//   Session A reads again right after the buy confirms: the price MUST have
//   moved. That is what the app's 15s poll sees — a trade is never hidden
//   from other users for longer than one poll interval.
//   Records priceBefore / priceAfter / delta / timings to
//   ../hidden_files/realtime-test-2026-12-02.json.

const fs = require("fs");
const path = require("path");
const { Keypair, PublicKey, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction: mkAta } = require("@solana/spl-token");
const { PROTOCOL_DAO } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "realtime-test-2026-12-02.json");
const results = { startedAt: new Date().toISOString(), pollIntervalSecs: 15, steps: {} };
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

const MARKET_PDA = new PublicKey("2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ"); // btc-65k

async function main() {
  const conn = H.getConnection();
  const builder = H.loadAutomationWallet();
  const readClient = H.getReadClient(conn);

  // Session A — read #1 (before the trade)
  const t0 = Date.now();
  const mBefore = await readClient.fetchMarket(MARKET_PDA);
  const priceBefore = +(H.marketState(mBefore).price * 100).toFixed(4);
  step("sessionA_read_before", { priceYesPct: priceBefore, ms: Date.now() - t0, ok: true });

  // Session B — fresh wallet, fund + faucet (burner path)
  const fresh = Keypair.generate();
  const fundSig = await H.sendTx(conn, builder, [
    SystemProgram.transfer({ fromPubkey: builder.publicKey, toPubkey: fresh.publicKey, lamports: 50_000_000 }),
  ], "fund fresh wallet 0.05 SOL");
  const fres = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: fresh.publicKey.toBase58(), role: "player" }),
  });
  const fbody = await fres.json();
  if (!fres.ok) throw new Error(`faucet ${fres.status}: ${JSON.stringify(fbody)}`);
  await H.pollConfirm(conn, fbody.signature);
  step("sessionB_funded", { wallet: fresh.publicKey.toBase58(), fundSig, faucetSig: fbody.signature, ok: true });

  // Session B — buy YES 5 (mirrors the app's trade path)
  const client = H.getClient(conn, fresh);
  let m = await readClient.fetchMarket(MARKET_PDA);
  const q = H.quoteSwap(m, "usdcToYes", 5_000_000);
  const pre = [client.yesMint(MARKET_PDA), client.noMint(MARKET_PDA), H.USDC_MINT];
  const ixs = [H.computeBudgetIx(), ...await H.ataPreIxs(conn, fresh.publicKey, pre)];
  const daoAta = getAssociatedTokenAddressSync(H.USDC_MINT, PROTOCOL_DAO, true);
  if (!(await conn.getAccountInfo(daoAta))) ixs.push(mkAta(fresh.publicKey, daoAta, PROTOCOL_DAO, H.USDC_MINT));
  if (!m.authority.equals(fresh.publicKey)) {
    const creatorAta = getAssociatedTokenAddressSync(H.USDC_MINT, m.authority, true);
    if (!(await conn.getAccountInfo(creatorAta))) ixs.push(mkAta(fresh.publicKey, creatorAta, m.authority, H.USDC_MINT));
  }
  ixs.push(await client.ix.swap({
    signer: fresh.publicKey, market: MARKET_PDA, direction: "usdcToYes",
    amountIn: 5_000_000, minOutput: H.minOutput(q),
    creatorAuthority: m.authority, collateralMint: H.USDC_MINT,
  }));
  const buySig = await H.sendTx(conn, fresh, ixs, "sessionB buy YES 5");
  const buyConfirmedAt = Date.now();
  step("sessionB_buy_yes", { signature: buySig, outYes: +(q.out / 1_000_000).toFixed(4), ok: true });

  // Session A — read #2 immediately after the buy confirms.
  // This is what the app's next 15s poll sees.
  const t1 = Date.now();
  const mAfter = await readClient.fetchMarket(MARKET_PDA);
  const priceAfter = +(H.marketState(mAfter).price * 100).toFixed(4);
  const visibleMs = Date.now() - buyConfirmedAt;
  step("sessionA_read_after", {
    priceYesPct: priceAfter,
    readMs: Date.now() - t1,
    msAfterBuyConfirmed: visibleMs,
    ok: priceAfter !== priceBefore,
  });

  const delta = +(priceAfter - priceBefore).toFixed(4);
  step("verdict", {
    priceBefore, priceAfter, deltaPctPoints: delta,
    moved: priceAfter !== priceBefore,
    visibleWithinMs: visibleMs,
    withinOnePollInterval: visibleMs < 15_000,
    ok: priceAfter !== priceBefore && visibleMs < 15_000,
  });

  save();
  const failed = Object.entries(results.steps).filter(([, s]) => s.ok === false);
  if (failed.length) {
    console.error(`\nREALTIME TEST FAILED steps: ${failed.map(([k]) => k).join(", ")}`);
    process.exit(1);
  }
  console.log("\nREALTIME TEST ALL STEPS OK");
}

main().catch((e) => {
  console.error("REALTIME TEST FAILED:", (e && e.stack) || e);
  try { save(); } catch {}
  process.exit(1);
});
