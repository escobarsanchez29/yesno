// §36 real-trade proof — buy 5 coins of YES on the CURRENT live BTC
// round through the same code path the round page uses (Worker round ->
// on-chain view -> client swap), and read the position back.
// DEVNET ONLY. Usage: node scripts/test-round-trade-36.cjs
//   - Fetches the live round from the Worker (10s timeout).
//   - If the round has <180s left, waits for the next live round
//     (polls the Worker up to ~12 min) and trades on that one instead.
//   - Buys YES 5 as the automation (builder) wallet — the same wallet
//     that created the round, so the e2e.cjs swapper==creator pattern
//     applies (no creator fee ATA; creatorAuthority = the swapper).
//   - Swap ix via client.ix.swap + manual sendTx (sol.cjs): the
//     sandbox's wss confirm is broken, so provider.sendAndConfirm
//     would time out even when the tx lands.
//   - Records sig + shares to ../hidden_files/round-trade-36.json.
//   - NEVER prints the key — only the public key. Does not resolve
//     anything, does not touch any other market, the drip worker, the
//     funder keystore, the cron, or the Helius proxy.
const fs = require("fs");
const path = require("path");
const { PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction: mkAta } = require("@solana/spl-token");
const { PROTOCOL_DAO } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROUNDS_URL = "https://yesno-rounds.escobarsanchez681.workers.dev";
const OUT_JSON = path.join(__dirname, "..", "..", "hidden_files", "round-trade-36.json");
const AMOUNT_USDC = 5;
const SIDE = "usdcToYes";

async function fetchRound() {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(ROUNDS_URL, { cache: "no-store", signal: ctrl.signal });
    if (!res.ok) throw new Error(`rounds ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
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
  console.log(`wallet (public key only): ${kp.publicKey.toBase58()}`);
  console.log(`balances before: SOL ${await H.solBalance(conn, kp.publicKey)}, mUSDC ${await H.usdcBalance(conn, kp.publicKey)}`);

  // 1. current live round, with rollover handling.
  let data = await fetchRound();
  let round = data.round;
  let waited = 0;
  while ((!round || round.endsAt - Math.floor(Date.now() / 1000) < 180) && waited < 12 * 60) {
    console.log(`round ${round ? round.round : "none"} has <180s left (or none) — waiting for the next live round…`);
    await H.sleep(20_000);
    waited += 20;
    data = await fetchRound();
    round = data.round;
  }
  if (!round) throw new Error("no live round published after ~12 min of waiting");
  const secondsLeft = round.endsAt - Math.floor(Date.now() / 1000);
  if (secondsLeft < 120) throw new Error(`round ${round.round} ends in ${secondsLeft}s — too late to trade safely`);
  console.log(`round ${round.round}: marketId=${round.marketId} pda=${round.pda} start=$${round.startPrice} endsAt=${new Date(round.endsAt * 1000).toISOString()} (${secondsLeft}s left)`);

  // 2. on-chain view — the same read the page's poll does.
  const marketPda = new PublicKey(round.pda);
  const readClient = H.getReadClient(conn);
  const m = await readClient.fetchMarket(marketPda);
  if (!m) throw new Error("round market not found on-chain");
  const st = H.marketState(m);
  console.log(`on-chain view: priceYesPct=${(st.price * 100).toFixed(2)} expired=${st.expired} resolved=${st.resolved} secondsLeft=${st.secondsLeft} endTs=${m.endTs.toNumber()}`);
  if (st.expired || st.resolved) throw new Error("round market is expired/resolved on-chain — aborting (do not trade a dead round)");
  if (m.endTs.toNumber() !== round.endsAt) throw new Error(`Worker endsAt ${round.endsAt} != on-chain endTs ${m.endTs.toNumber()}`);

  // 3. buy YES 5 (e2e.cjs pattern; swapper == creator).
  const client = H.getClient(conn, kp);
  const q = H.quoteSwap(m, SIDE, AMOUNT_USDC * 1_000_000);
  console.log(`quote: ${AMOUNT_USDC} coins -> ~${(q.out / 1_000_000).toFixed(4)} YES (fee ${(q.fee / 1_000_000).toFixed(4)})`);
  const yesBefore = await tokenBal(conn, client.yesMint(marketPda), kp.publicKey);
  const usdcBefore = await H.usdcBalance(conn, kp.publicKey);
  const pre = [client.yesMint(marketPda), client.noMint(marketPda), H.USDC_MINT];
  const ixs = [H.computeBudgetIx(), ...await H.ataPreIxs(conn, kp.publicKey, pre)];
  const daoAta = getAssociatedTokenAddressSync(H.USDC_MINT, PROTOCOL_DAO, true);
  if (!(await conn.getAccountInfo(daoAta))) ixs.push(mkAta(kp.publicKey, daoAta, PROTOCOL_DAO, H.USDC_MINT));
  // swapper IS the creator: no creator fee ATA (program takes creatorUsdc=None).
  ixs.push(await client.ix.swap({
    signer: kp.publicKey, market: marketPda, direction: SIDE,
    amountIn: AMOUNT_USDC * 1_000_000, minOutput: H.minOutput(q), creatorAuthority: kp.publicKey,
    collateralMint: H.USDC_MINT,
  }));
  const sig = await H.sendTx(conn, kp, ixs, `swap ${SIDE} ${AMOUNT_USDC}`);

  // 4. read the position back.
  const yesAfter = await tokenBal(conn, client.yesMint(marketPda), kp.publicKey);
  const usdcAfter = await H.usdcBalance(conn, kp.publicKey);
  const mAfter = await readClient.fetchMarket(marketPda);
  const proof = {
    section: 36,
    at: new Date().toISOString(),
    wallet: kp.publicKey.toBase58(),
    round: round.round,
    marketId: round.marketId,
    pda: round.pda,
    startPrice: round.startPrice,
    endsAt: round.endsAt,
    side: "yes",
    amountCoins: AMOUNT_USDC,
    signature: sig,
    quoteOutShares: q.out / 1_000_000,
    quoteFeeCoins: q.fee / 1_000_000,
    yesBalanceBefore: yesBefore,
    yesBalanceAfter: yesAfter,
    sharesReceived: +(yesAfter - yesBefore).toFixed(6),
    usdcBefore,
    usdcAfter,
    priceYesPctBefore: +(st.price * 100).toFixed(4),
    priceYesPctAfter: +(H.marketState(mAfter).price * 100).toFixed(4),
    ok: yesAfter - yesBefore > 0,
  };
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(proof, null, 2));
  console.log(`\nproof written to ${OUT_JSON}`);
  console.log(JSON.stringify(proof, null, 2));
  if (!proof.ok) throw new Error("position read-back shows no YES shares received");
  console.log("\nROUND TRADE 36 OK — bought YES 5 on the live round, position verified on-chain.");
}

main().catch((e) => {
  console.error("ROUND TRADE 36 FAILED:", (e && e.stack) || e);
  process.exit(1);
});
