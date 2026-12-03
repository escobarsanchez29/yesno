// Investigation for §17 finding #1 (payoff preview 13.4 vs actual 15.5 YES)
// and #4 (double drip 0.04 SOL). READ-ONLY except one SIMULATION (no send).
// Usage: node scripts/investigate-quote.cjs
// Output: hidden_files/quote-investigation-2026-12-02.json
const fs = require("fs");
const { Connection, PublicKey, Transaction, ComputeBudgetProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } = require("@solana/spl-token");
const { capitalPhi, phi } = require("@pm-amm/sdk/math");

// ---- numeric replica of the helper's quote math (plain numbers, no BN) ----
function stateFromNumbers(xStored, yStored, lZero, lastAccrualTs, endTs, now) {
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - lastAccrualTs, 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = xStored * scale;
  const y = yStored * scale;
  const price = lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return { x, y, lEff, price, secondsLeft };
}
const baseFn = (u) => u * capitalPhi(u) + phi(u);
function solveUNum(f, target, increasing) {
  let lo = -40, hi = 40;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
function quoteFromNumbers(xStored, yStored, lZero, lastAccrualTs, endTs, now, direction, amountIn) {
  const s = stateFromNumbers(xStored, yStored, lZero, lastAccrualTs, endTs, now);
  const { x, y, lEff: L } = s;
  const feeIn = Math.floor((amountIn * 200) / 10_000);
  const dIn = amountIn - feeIn;
  const xFromY = (yy) => yy - L * solveUNum(baseFn, yy / L, true);
  // usdcToYes only (the audit direction)
  const gross = Math.max(Math.floor(dIn + (x - xFromY(y + dIn))), 0);
  return { out: gross, fee: feeIn, state: s };
}
const {
  getConnection, getReadClient, loadAutomationWallet,
  marketState, quoteSwap, sleep,
} = require("./sol.cjs");
const { i80f48ToNumber } = require("@pm-amm/sdk/math");
const { PmAmmClient } = require("@pm-amm/sdk");

const BTC65K = new PublicKey("2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ");
const FUNDER = new PublicKey("EbK16o7NreeYK2THsjv4EuwmRWLnfGE9aKW7oZkQjs19");
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
// Audit trade window: 2 Des 02:49-02:52 WITA = 1 Des 18:49-18:52 UTC.
const AUDIT_FROM = Math.floor(new Date("2026-12-01T18:45:00Z").getTime() / 1000);
const AUDIT_TO = Math.floor(new Date("2026-12-01T18:56:00Z").getTime() / 1000);

const out = { startedAt: new Date().toISOString(), auditTrade: null, current: null, simulation: null, funderTransfers: [] };

async function main() {
  const conn = getConnection();
  const readClient = getReadClient(conn);
  const auto = loadAutomationWallet();
  console.log("automation wallet:", auto.publicKey.toBase58());

  // ---- 1. Find the audit trade on the market PDA ----
  console.log("\n== signatures on btc-65k market ==");
  const sigs = await conn.getSignaturesForAddress(BTC65K, { limit: 30 });
  console.log(`got ${sigs.length} signatures`);
  for (const s of sigs) {
    if (!s.blockTime || s.blockTime < AUDIT_FROM || s.blockTime > AUDIT_TO) continue;
    const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    await sleep(400);
    if (!tx || tx.meta?.err) continue;
    const keys = tx.transaction.message.getAccountKeys().staticAccountKeys.map((k) => k.toBase58());
    const pre = tx.meta.preTokenBalances || [];
    const post = tx.meta.postTokenBalances || [];
    const yesMint = readClient.yesMint(BTC65K).toBase58();
    const noMint = readClient.noMint(BTC65K).toBase58();
    const diff = (mint) => {
      const b = pre.filter((x) => x.mint === mint);
      const a = post.filter((x) => x.mint === mint);
      const byOwner = {};
      for (const x of b) byOwner[x.owner] = (byOwner[x.owner] || 0) - Number(x.uiTokenAmount.uiAmount || 0);
      for (const x of a) byOwner[x.owner] = (byOwner[x.owner] || 0) + Number(x.uiTokenAmount.uiAmount || 0);
      return byOwner;
    };
    const yesDiff = diff(yesMint);
    const noDiff = diff(noMint);
    const usdcDiff = diff(USDC_MINT.toBase58());
    const moved = Object.entries(yesDiff).filter(([, v]) => Math.abs(v) > 0.01);
    const movedNo = Object.entries(noDiff).filter(([, v]) => Math.abs(v) > 0.01);
    const movedUsdc = Object.entries(usdcDiff).filter(([, v]) => Math.abs(v) > 0.01);
    console.log(`\n${new Date(s.blockTime * 1000).toISOString()} sig=${s.signature}`);
    console.log("  feePayer:", keys[0], "err:", tx.meta.err);
    console.log("  YES Δ:", JSON.stringify(moved), " NO Δ:", JSON.stringify(movedNo), " mUSDC Δ:", JSON.stringify(movedUsdc));
    // Candidate: YES +~15.5 and mUSDC -10 for the same owner.
    for (const [owner, v] of moved) {
      const u = movedUsdc.find(([o]) => o === owner);
      if (v > 10 && u && u[1] < -9 && u[1] > -11) {
        out.auditTrade = { sig: s.signature, at: new Date(s.blockTime * 1000).toISOString(), wallet: owner, yesReceived: v, usdcSpent: u[1], feePayer: keys[0] };
        console.log("  >>> AUDIT TRADE CANDIDATE:", JSON.stringify(out.auditTrade));
      }
    }
  }

  // ---- 2. Current market state + helper quote ----
  console.log("\n== current market state ==");
  const [acct] = await readClient.program.account.market.fetchMultiple([BTC65K]);
  if (!acct) throw new Error("market account not found");
  const st = marketState(acct);
  const q = quoteSwap(acct, "usdcToYes", 10_000_000);
  out.current = {
    fetchedAt: new Date().toISOString(),
    yesPct: st.price * 100,
    reserveYes: i80f48ToNumber(acct.reserveYes),
    reserveNo: i80f48ToNumber(acct.reserveNo),
    lZero: i80f48ToNumber(acct.lZero),
    lastAccrualTs: acct.lastAccrualTs.toNumber(),
    endTs: acct.endTs.toNumber(),
    lEff: st.lEff,
    helperQuoteOut10: q.out / 1_000_000,
    helperQuoteFee: q.fee / 1_000_000,
  };
  console.log(JSON.stringify(out.current, null, 2));

  // ---- 3. Simulate the same 10-coin swap via the PROGRAM (no send) ----
  console.log("\n== simulate 10 mUSDC usdcToYes via program ==");
  const signer = auto.publicKey;
  const yesMint = readClient.yesMint(BTC65K);
  const userYes = getAssociatedTokenAddressSync(yesMint, signer);
  const userUsdc = getAssociatedTokenAddressSync(USDC_MINT, signer);
  const preYes = await conn.getTokenAccountBalance(userYes).catch(() => null);
  const preUsdc = await conn.getTokenAccountBalance(userUsdc).catch(() => null);
  console.log("automation YES before:", preYes?.value.uiAmount ?? "(no ATA)", "mUSDC before:", preUsdc?.value.uiAmount ?? "(no ATA)");
  const ix = await readClient.ix.swap({ signer, market: BTC65K, direction: "usdcToYes", amountIn: 10_000_000, minOutput: 0 });
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signer, blockhash, lastValidBlockHeight: 0 });
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
  // The program requires BOTH user ATAs to be initialized (it checks
  // user_no even for a YES buy — error 3012 otherwise). Create them
  // idempotently inside the SIMULATED tx only (never persists).
  const noMint = readClient.noMint(BTC65K);
  const userNo = getAssociatedTokenAddressSync(noMint, signer);
  const preNo = await conn.getAccountInfo(userNo).catch(() => null);
  if (!preYes) {
    tx.add(createAssociatedTokenAccountIdempotentInstruction(signer, userYes, signer, yesMint));
    console.log("added create-YES-ATA ix to the simulated tx");
  }
  if (!preNo) {
    tx.add(createAssociatedTokenAccountIdempotentInstruction(signer, userNo, signer, noMint));
    console.log("added create-NO-ATA ix to the simulated tx");
  }
  tx.add(ix);
  // web3.js 1.x legacy signature: simulateTransaction(tx, signers?, includeAccounts?)
  const sim = await conn.simulateTransaction(tx, undefined, [BTC65K, userYes]);
  console.log("sim err:", JSON.stringify(sim.value.err));
  console.log("sim logs tail:", (sim.value.logs || []).slice(-6));
  const simYesAfter = sim.value.accounts?.[1]?.data?.[0]
    ? (() => {
        const buf = Buffer.from(sim.value.accounts[1].data[0], "base64");
        return Number(buf.readBigUInt64LE(64)) / 1_000_000;
      })()
    : null;
  const simMarketAfter = sim.value.accounts?.[0]?.data?.[0]
    ? readClient.program.coder.accounts.decode("market", Buffer.from(sim.value.accounts[0].data[0], "base64"))
    : null;
  const yesBefore = preYes ? Number(preYes.value.uiAmount) : 0;
  out.simulation = {
    err: sim.value.err ? JSON.stringify(sim.value.err) : null,
    yesBefore,
    yesAfterSim: simYesAfter,
    programOut10: simYesAfter !== null ? simYesAfter - yesBefore : null,
    helperQuoteOut10: q.out / 1_000_000,
    marketReserveYesAfter: simMarketAfter ? i80f48ToNumber(simMarketAfter.reserveYes) : null,
    marketReserveNoAfter: simMarketAfter ? i80f48ToNumber(simMarketAfter.reserveNo) : null,
    marketLastAccrualAfter: simMarketAfter ? simMarketAfter.lastAccrualTs.toNumber() : null,
  };
  console.log(JSON.stringify(out.simulation, null, 2));

  // ---- 3b. Reconstruct the PRE-audit-trade state and re-quote it ----
  // Current stored reserves are post-trade as of lastAccrualTs (= audit
  // trade time). Invert the trade: x0 = x1 + out - dIn, y0 = y1 - dIn.
  console.log("\n== reconstruct pre-audit-trade state ==");
  const allSigs = await conn.getSignaturesForAddress(BTC65K, { limit: 30 });
  const times = allSigs.filter((s) => s.blockTime).map((s) => ({ sig: s.signature.slice(0, 12), at: s.blockTime }));
  console.log("all market signatures:", JSON.stringify(times));
  const audit = out.auditTrade;
  const tradeTime = audit ? Math.floor(new Date(audit.at).getTime() / 1000) : null;
  const prevAccrual = times.filter((t) => t.at < tradeTime).sort((a, b) => b.at - a.at)[0]?.at ?? null;
  console.log("audit trade time:", tradeTime, "prev accrual (last swap before audit):", prevAccrual);
  if (audit && tradeTime) {
    const x1 = out.current.reserveYes;
    const y1 = out.current.reserveNo;
    const lZero = out.current.lZero;
    const endTs = out.current.endTs;
    const dIn = 9_800_000; // 10 mUSDC net of the 2% fee
    const outAmt = audit.yesReceived * 1_000_000;
    const x0 = x1 + outAmt - dIn;
    const y0 = y1 - dIn;
    // Helper quote as the UI computed it at trade time (lastAccrualTs = prev swap).
    const qPrev = quoteFromNumbers(x0, y0, lZero, prevAccrual ?? tradeTime, endTs, tradeTime, "usdcToYes", 10_000_000);
    // Same quote with lastAccrualTs = trade time (scale = 1, pure curve).
    const qPure = quoteFromNumbers(x0, y0, lZero, tradeTime, endTs, tradeTime, "usdcToYes", 10_000_000);
    out.reconstruction = {
      tradeTime, prevAccrual,
      x0, y0,
      pricePreTrade: qPrev.state.price * 100,
      helperQuoteAtTradeTime: qPrev.out / 1_000_000,
      helperQuotePureCurve: qPure.out / 1_000_000,
      actualReceived: audit.yesReceived,
      accrualScaleEffect: (qPure.out - qPrev.out) / 1_000_000,
    };
    console.log(JSON.stringify(out.reconstruction, null, 2));
  }

  // ---- 4. Funder transfers: who got how many 0.02 drips? ----
  console.log("\n== funder transfers ==");
  const fsigs = await conn.getSignaturesForAddress(FUNDER, { limit: 50 });
  for (const s of fsigs) {
    const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    await sleep(300);
    if (!tx || tx.meta?.err) continue;
    const preBal = tx.meta.preBalances;
    const postBal = tx.meta.postBalances;
    const keys = tx.transaction.message.getAccountKeys().staticAccountKeys.map((k) => k.toBase58());
    // transfers FROM funder: account index of funder loses ~0.02 SOL, someone gains
    const fIdx = keys.indexOf(FUNDER.toBase58());
    if (fIdx < 0) continue;
    const lost = (preBal[fIdx] - postBal[fIdx]) / 1e9;
    const gains = keys.map((k, i) => ({ addr: k, gain: (postBal[i] - preBal[i]) / 1e9 })).filter((g) => g.gain > 0.015 && g.gain < 0.025);
    if (gains.length) {
      console.log(`${new Date((s.blockTime || 0) * 1000).toISOString()} sig=${s.signature.slice(0, 16)}… funder lost ${lost.toFixed(6)} →`, JSON.stringify(gains));
      out.funderTransfers.push({ sig: s.signature, at: new Date((s.blockTime || 0) * 1000).toISOString(), funderLostSol: lost, gains });
    }
  }
  const byAddr = {};
  for (const t of out.funderTransfers) for (const g of t.gains) byAddr[g.addr] = (byAddr[g.addr] || 0) + 1;
  console.log("drips per recipient:", JSON.stringify(byAddr));
  out.dripsPerRecipient = byAddr;

  fs.writeFileSync(`${process.env.HOME}/workspace/goals/solana-perps-prediction-markets-hackathon/hidden_files/quote-investigation-2026-12-02.json`, JSON.stringify(out, null, 2));
  console.log("\nWrote hidden_files/quote-investigation-2026-12-02.json");
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
