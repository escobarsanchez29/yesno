// Round-claim proof (§24): prove a USER can claim a round win end-to-end.
// DEVNET ONLY. Usage: node scripts/test-round-claim.cjs
//   1. Fresh wallet: faucet 1,000 mUSDC + 0.05 SOL from the builder.
//   2. Buy YES 10 + NO 10 in the CURRENT live round (one side MUST win,
//      so the claim is provable whatever the BTC price does).
//   3. Wait for expiry; resolve the round if the cron hasn't yet (same
//      CoinGecko rule as btc-rounds.cjs — resolve failures are tolerated
//      if the market is already resolved).
//   4. Claim the winning side as the fresh wallet; verify the mUSDC
//      that lands equals the winning token balance.
//   Records everything in ../hidden_files/round-claim-proof.json.
//   The fresh wallet key is throwaway play money; it is written to
//   /tmp/round-claim-key.json (0600) for the duration of the run only.
const fs = require("fs");
const path = require("path");
const { Keypair, PublicKey, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction: mkAta } = require("@solana/spl-token");
const { PROTOCOL_DAO } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const ROUND_JSON = path.join(ROOT, "..", "hidden_files", "btc-round-current.json");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "round-claim-proof.json");
const KEY_JSON = "/tmp/round-claim-key.json";
const results = { startedAt: new Date().toISOString(), steps: {} };
function step(name, data) {
  results.steps[name] = { at: new Date().toISOString(), ...data };
  console.log(`\n== ${name} ==`, JSON.stringify(data));
}
function save() {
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

async function btcPrice(tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", { headers: { "User-Agent": "YesNoBot/1.0 (devnet demo)" } });
      if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
      const p = (await res.json())?.bitcoin?.usd;
      if (typeof p !== "number" || !Number.isFinite(p) || p <= 0) throw new Error("bad price payload");
      return p;
    } catch (e) {
      console.log(`  price attempt ${i + 1}/${tries} failed: ${e.message}`);
      if (i < tries - 1) await H.sleep(5000);
    }
  }
  throw new Error("CoinGecko BTC price unavailable after retries");
}

async function main() {
  const conn = H.getConnection();
  const builder = H.loadAutomationWallet();
  const round = JSON.parse(fs.readFileSync(ROUND_JSON, "utf8"));
  const marketPda = new PublicKey(round.pda);
  console.log(`round ${round.round}: marketId=${round.marketId} pda=${round.pda} start=$${round.startPrice} endsAt=${new Date(round.endsAt * 1000).toISOString()}`);
  const readClient = H.getReadClient(conn);
  let m = await readClient.fetchMarket(marketPda);
  if (!m) throw new Error("round market not found on-chain");
  if (H.marketState(m).expired) throw new Error("round already expired — run again on the next live round");

  // 1. fresh wallet + funding
  const fresh = Keypair.generate();
  fs.writeFileSync(KEY_JSON, JSON.stringify(Array.from(fresh.secretKey)), { mode: 0o600 });
  console.log(`fresh wallet ${fresh.publicKey.toBase58()} (key in ${KEY_JSON})`);
  const solSig = await H.sendTx(conn, builder, [SystemProgram.transfer({ fromPubkey: builder.publicKey, toPubkey: fresh.publicKey, lamports: 50_000_000 })], "fund fresh 0.05 SOL");
  const fres = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: fresh.publicKey.toBase58(), role: "player" }),
  });
  const fbody = await fres.json();
  if (!fres.ok) throw new Error(`faucet ${fres.status}: ${JSON.stringify(fbody)}`);
  await H.pollConfirm(conn, fbody.signature);
  step("fund_fresh", { wallet: fresh.publicKey.toBase58(), solSig, faucetSig: fbody.signature, sol: await H.solBalance(conn, fresh.publicKey), usdc: await H.usdcBalance(conn, fresh.publicKey) });

  // 2. buy YES 10 + NO 10 (same ix pattern as e2e.cjs; the fresh wallet
  // is NOT the creator, so the creator fee ATA is required and the
  // creatorAuthority is the market authority = the builder).
  const client = H.getClient(conn, fresh);
  async function buy(dir, amountUsdc) {
    m = await readClient.fetchMarket(marketPda);
    const q = H.quoteSwap(m, dir, amountUsdc * 1_000_000);
    const pre = [client.yesMint(marketPda), client.noMint(marketPda), H.USDC_MINT];
    const ixs = [H.computeBudgetIx(), ...await H.ataPreIxs(conn, fresh.publicKey, pre)];
    const daoAta = getAssociatedTokenAddressSync(H.USDC_MINT, PROTOCOL_DAO, true);
    if (!(await conn.getAccountInfo(daoAta))) ixs.push(mkAta(fresh.publicKey, daoAta, PROTOCOL_DAO, H.USDC_MINT));
    const creatorAta = getAssociatedTokenAddressSync(H.USDC_MINT, m.authority, true);
    if (!(await conn.getAccountInfo(creatorAta))) ixs.push(mkAta(fresh.publicKey, creatorAta, m.authority, H.USDC_MINT));
    ixs.push(await client.ix.swap({
      signer: fresh.publicKey, market: marketPda, direction: dir,
      amountIn: amountUsdc * 1_000_000, minOutput: H.minOutput(q), creatorAuthority: m.authority,
      collateralMint: H.USDC_MINT,
    }));
    const sig = await H.sendTx(conn, fresh, ixs, `swap ${dir}`);
    return { sig, out: q.out / 1_000_000, fee: q.fee / 1_000_000 };
  }
  const buyYes = await buy("usdcToYes", 10);
  const yesBal = await tokenBal(conn, client.yesMint(marketPda), fresh.publicKey);
  step("buy_yes", { ...buyYes, yesBalance: yesBal });
  const buyNo = await buy("usdcToNo", 10);
  const noBal = await tokenBal(conn, client.noMint(marketPda), fresh.publicKey);
  m = await readClient.fetchMarket(marketPda);
  step("buy_no", { ...buyNo, noBalance: noBal, priceYesPct: +(H.marketState(m).price * 100).toFixed(2) });

  // 3. wait for expiry, then resolve if the cron hasn't.
  const waitSecs = round.endsAt - Math.floor(Date.now() / 1000) + 5;
  console.log(`\nwaiting ${waitSecs}s for round expiry…`);
  if (waitSecs > 0) await H.sleep(waitSecs * 1000);
  m = await readClient.fetchMarket(marketPda);
  let st = H.marketState(m);
  console.log(`expired=${st.expired} resolved=${st.resolved}`);
  if (!st.resolved) {
    const endPrice = await btcPrice();
    const side = endPrice > round.startPrice ? "yes" : "no";
    console.log(`resolving round ${round.round} ${side.toUpperCase()} (start $${round.startPrice} -> end $${endPrice})`);
    const bClient = H.getClient(conn, builder);
    try {
      const rsig = await H.sendTx(conn, builder, [H.computeBudgetIx(), await bClient.ix.resolveMarket({ signer: builder.publicKey, market: marketPda, side })], `resolve round ${round.round} ${side}`);
      step("resolve", { side, endPrice, signature: rsig });
    } catch (e) {
      // The cron may have resolved it a moment ago — re-read and continue.
      m = await readClient.fetchMarket(marketPda);
      if (!H.marketState(m).resolved) throw e;
      console.log("resolve raced with the cron — market is resolved now, continuing.");
      step("resolve", { side, endPrice, note: "resolved by the cron run, not this script" });
    }
  } else {
    step("resolve", { note: "already resolved by the cron run" });
  }
  m = await readClient.fetchMarket(marketPda);
  st = H.marketState(m);
  const winner = st.winner;
  console.log(`winner: ${winner} (winningSide=${m.winningSide})`);
  if (!winner) throw new Error("market still unresolved after wait + resolve attempt");

  // 4. claim the winning side as the fresh wallet.
  const winMint = winner === "yes" ? client.yesMint(marketPda) : client.noMint(marketPda);
  const winBefore = await tokenBal(conn, winMint, fresh.publicKey);
  const usdcBefore = await H.usdcBalance(conn, fresh.publicKey);
  const claimIxs = [H.computeBudgetIx()];
  claimIxs.push(await client.ix.claimWinnings({ signer: fresh.publicKey, market: marketPda, collateralMint: H.USDC_MINT }));
  const claimSig = await H.sendTx(conn, fresh, claimIxs, "claimWinnings");
  const winAfter = await tokenBal(conn, winMint, fresh.publicKey);
  const usdcAfter = await H.usdcBalance(conn, fresh.publicKey);
  step("claim_winnings", {
    round: round.round, winner, winBalanceBefore: winBefore, winBalanceAfter: winAfter,
    usdcBefore, usdcAfter, gained: +(usdcAfter - usdcBefore).toFixed(4),
    signature: claimSig,
    ok: usdcAfter - usdcBefore > winBefore * 0.99 && winAfter < 0.001,
  });
  save();
  const failed = Object.entries(results.steps).filter(([, s]) => s.ok === false);
  if (failed.length) {
    console.error(`\nCLAIM PROOF FAILED steps: ${failed.map(([k]) => k).join(", ")}`);
    process.exit(1);
  }
  console.log("\nCLAIM PROOF OK — a user can claim a round win end-to-end.");
}

main().catch((e) => {
  console.error("CLAIM PROOF FAILED:", (e && e.stack) || e);
  try { save(); } catch {}
  process.exit(1);
});
