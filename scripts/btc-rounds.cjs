// BTC up/down 15-minute rounds — one full cycle per invocation.
// DEVNET ONLY. Usage: node scripts/btc-rounds.cjs
//   The parent schedules this every 5 minutes (cron). One invocation:
//     1. Fetch the BTC price (CoinGecko, retried; ABORT if unavailable —
//        a round is never resolved on a missing price).
//     2. If the current round is still live -> exit, nothing to do
//        (idempotent: a second run inside the same round is a no-op).
//     3. If the previous round expired and is unresolved -> resolve it
//        (YES if end price > start price, else NO — a tie goes to NO),
//        then settle it: accrue, claimLpResiduals, redeemPair leftovers,
//        claimWinnings leftovers. The 20 mUSDC seed CYCLES BACK to the
//        builder wallet — it is not burned (minus trader winnings + fees).
//     4. Create the next round market (900s, 20 mUSDC @ 50%), with the
//        fetched price as its start price.
//     5. Publish the new round to the Worker KV (publish-round.py) so
//        the app shows it WITHOUT a redeploy.
//     6. Record everything in ../hidden_files/btc-rounds-state.json.
//   Needs: builder SOL (>= 0.3) + mUSDC (>= 25). If mUSDC is short, the
//   pm-AMM faucet is claimed once (1/hour/wallet), like seed-markets.cjs.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { Connection, PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountInstruction } = require("@solana/spl-token");
const { getMint } = require("@solana/spl-token");
const { randomU48 } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const STATE_JSON = path.join(ROOT, "..", "hidden_files", "btc-rounds-state.json");
const ROUND_JSON = path.join(ROOT, "..", "hidden_files", "btc-round-current.json");
const HISTORY_JSON = path.join(ROOT, "..", "hidden_files", "btc-rounds-history.json");
const ROUND_SECONDS = 900; // 15 minutes
const SEED_USDC = 20;
const ROUND_NAME = "BTC up or down in 15 min?";
// §24: one cycle at a time. At a 5-minute cadence a slow cycle (slow
// RPC, 90s KV-verify poll) can still be running when the next cron run
// fires; two concurrent runs would both resolve the same round (one
// fails, harmless) and then BOTH create a "next" round — one market
// orphaned with its 20 mUSDC seed stuck, never resolved. The lock
// makes the second run exit cleanly instead. A lock whose pid is dead
// (or an unknown-pid manual guard older than 5 min) is stale and the
// run takes over; a live holder blocks for at most LOCK_TTL_S.
const LOCK_PATH = path.join(ROOT, "..", "hidden_files", "btc-rounds.lock");
const LOCK_TTL_S = 15 * 60;
const MANUAL_LOCK_TTL_S = 5 * 60;

function acquireLock() {
  const now = Math.floor(Date.now() / 1000);
  try {
    const fd = fs.openSync(LOCK_PATH, "wx");
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: now }));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let holder = null;
    try {
      holder = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    } catch {
      // Lock vanished between open and read — retry once.
    }
    if (holder) {
      const age = now - (holder.startedAt || 0);
      const ttl = holder.pid ? LOCK_TTL_S : MANUAL_LOCK_TTL_S;
      let alive = false;
      if (holder.pid && holder.pid > 0) {
        try {
          process.kill(holder.pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if ((alive || !holder.pid) && age < ttl) {
        console.log(`another cycle is running (pid ${holder.pid || "unknown"}, age ${age}s) — exiting, it will do the cycle.`);
        return false;
      }
      console.log(`stale lock (pid ${holder.pid}, age ${age}s, alive=${alive}) — taking over.`);
    }
    try {
      fs.unlinkSync(LOCK_PATH);
    } catch {}
    return acquireLock();
  }
}

function releaseLock() {
  try {
    const holder = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    if (holder.pid === process.pid) fs.unlinkSync(LOCK_PATH);
  } catch {
    // Already gone (or never ours) — nothing to release.
  }
}

async function btcPrice(tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(
        "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd",
        { headers: { "User-Agent": "YesNoBot/1.0 (devnet demo)" } },
      );
      if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
      const d = await res.json();
      const p = d?.bitcoin?.usd;
      if (typeof p !== "number" || !Number.isFinite(p) || p <= 0) throw new Error(`bad price payload: ${JSON.stringify(d)}`);
      return p;
    } catch (e) {
      console.log(`  price attempt ${i + 1}/${tries} failed: ${e.message}`);
      if (i < tries - 1) await H.sleep(5000);
    }
  }
  throw new Error("CoinGecko BTC price unavailable after retries — aborting, no round resolved or created");
}

async function coinbasePrice() {
  // Independent second source, used ONLY to cross-check a suspicious
  // CoinGecko jump (§25). Unauthenticated; returns null on any failure
  // (a failed cross-check aborts the cycle — safe direction).
  try {
    const res = await fetch(
      "https://api.coinbase.com/v2/prices/BTC-USD/spot",
      { headers: { "User-Agent": "YesNoBot/1.0 (devnet demo)" } },
    );
    if (!res.ok) return null;
    const d = await res.json();
    const p = Number(d?.data?.amount);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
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

async function settleRound(conn, client, kp, marketPda) {
  // Mirror resolve-demo.cjs: accrue, claim LP residuals, redeem leftover
  // pairs, claim leftover winnings. Returns the mUSDC reclaimed.
  const usdcBefore = await H.usdcBalance(conn, kp.publicKey);
  const steps = {};
  const accSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.accrue({ market: marketPda })], "accrue");
  steps.accrue = { signature: accSig };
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
  steps.claimLpResiduals = { signature: resSig };
  let yesBal = await tokenBal(conn, yesMint, kp.publicKey);
  let noBal = await tokenBal(conn, noMint, kp.publicKey);
  const pairs = Math.floor(Math.min(yesBal, noBal) * 1_000_000) / 1_000_000;
  if (pairs >= 0.000001) {
    const before = await H.usdcBalance(conn, kp.publicKey);
    const redSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.redeemPair({ signer: kp.publicKey, market: marketPda, amount: Math.floor(pairs * 1_000_000), collateralMint: H.USDC_MINT })], `redeemPair ${pairs}`);
    const after = await H.usdcBalance(conn, kp.publicKey);
    steps.redeemPair = { signature: redSig, pairs, gained: +(after - before).toFixed(4) };
    yesBal = await tokenBal(conn, yesMint, kp.publicKey);
    noBal = await tokenBal(conn, noMint, kp.publicKey);
  }
  const m = await H.getReadClient(conn).fetchMarket(marketPda);
  const winBal = m.winningSide === 1 ? yesBal : noBal;
  if (winBal > 0.000001) {
    const before = await H.usdcBalance(conn, kp.publicKey);
    const claimSig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.claimWinnings({ signer: kp.publicKey, market: marketPda, collateralMint: H.USDC_MINT })], "claimWinnings");
    const after = await H.usdcBalance(conn, kp.publicKey);
    steps.claimWinnings = { signature: claimSig, gained: +(after - before).toFixed(4) };
  }
  const usdcAfter = await H.usdcBalance(conn, kp.publicKey);
  return { steps, reclaimed: +(usdcAfter - usdcBefore).toFixed(4) };
}

async function createRound(conn, client, kp, roundNo, startPrice) {
  const marketId = randomU48();
  const marketPda = client.marketPda(marketId);
  const endTs = Math.floor(Date.now() / 1000) + ROUND_SECONDS;
  const ixs = [H.computeBudgetIx()];
  ixs.push(await client.ix.initializeMarket({
    authority: kp.publicKey, marketId, endTs, name: ROUND_NAME,
    initialPriceBps: 5000, collateralMint: H.USDC_MINT,
  }));
  const decimals = (await getMint(conn, H.USDC_MINT)).decimals;
  ixs.push(...await H.ataPreIxs(conn, kp.publicKey, [H.USDC_MINT]));
  ixs.push(await client.ix.depositLiquidity({
    signer: kp.publicKey, market: marketPda,
    amount: SEED_USDC * 10 ** decimals, collateralMint: H.USDC_MINT,
  }));
  const sig = await H.sendTx(conn, kp, ixs, `create round ${roundNo}`);
  return {
    round: roundNo,
    marketId: Number(marketId),
    pda: marketPda.toBase58(),
    startPrice,
    startsAt: Math.floor(Date.now() / 1000),
    endsAt: endTs,
    createSig: sig,
  };
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_JSON, "utf8"));
  } catch {
    return { rounds: [], current: null };
  }
}

function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_JSON), { recursive: true });
  fs.writeFileSync(STATE_JSON, JSON.stringify(s, null, 2));
}

function publish(round, state) {
  fs.writeFileSync(ROUND_JSON, JSON.stringify(round, null, 2));
  // The Worker also serves the recent-round history (last 10, newest
  // first) so /positions can still show and claim rounds that have
  // already been replaced by a newer round. The local state file is
  // the source of truth — never read history back from the Worker
  // (KV reads can lag a fresh PUT by ~60s and would drop rounds).
  const history = [...state.rounds].reverse().slice(0, 10);
  fs.writeFileSync(HISTORY_JSON, JSON.stringify(history, null, 2));
  const r = spawnSync("python3", [path.join(__dirname, "publish-round.py"), ROUND_JSON, "--history", HISTORY_JSON], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`publish-round.py failed: ${(r.stdout || "") + (r.stderr || "")}`);
  console.log("  published to Worker KV");
}

async function main() {
  if (!acquireLock()) return;
  try {
  const conn = H.getConnection();
  const kp = H.loadAutomationWallet();
  const client = H.getClient(conn, kp);
  const readClient = H.getReadClient(conn);
  console.log(`builder ${kp.publicKey.toBase58()} (devnet)`);
  const sol = await H.solBalance(conn, kp.publicKey);
  console.log(`SOL: ${sol}`);
  if (sol < 0.3) throw new Error(`builder SOL ${sol} < 0.3 — refill devnet SOL before running rounds`);
  let usdc = await H.usdcBalance(conn, kp.publicKey);
  console.log(`mUSDC: ${usdc} (need ${SEED_USDC} + buffer)`);
  if (usdc < SEED_USDC + 5) {
    console.log("claiming 1,000 mUSDC from the pm-AMM faucet…");
    const res = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: kp.publicKey.toBase58() }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`faucet ${res.status}: ${JSON.stringify(body)}`);
    await H.pollConfirm(conn, body.signature);
    usdc = await H.usdcBalance(conn, kp.publicKey);
    console.log(`mUSDC after faucet: ${usdc}`);
  }
  if (usdc < SEED_USDC + 5) throw new Error(`mUSDC ${usdc} still short of ${SEED_USDC + 5} — aborting`);

  const state = loadState();
  const now = Math.floor(Date.now() / 1000);
  const prev = state.rounds.find((r) => r.round === state.current) || null;

  // 1. Price first — the same price ends the old round and starts the new one.
  console.log("fetching BTC price from CoinGecko…");
  let price = await btcPrice();
  console.log(`BTC: $${price}`);
  // §25 — sanity rail: a >10% BTC move inside 15 minutes is
  // essentially impossible (the largest real 15-min moves are a few
  // percent). If the fetched price is that far from the current
  // round's start price, the feed is wrong (bad payload, wrong coin,
  // stale cache) — cross-check against Coinbase, an independent
  // source. Only if the two agree within 2% is the move genuine and
  // the cycle proceeds; otherwise abort — a stalled round is always
  // safer than a round resolved on a wrong price. The next cron run
  // (≤5 min) refetches.
  if (prev && typeof prev.startPrice === "number" && prev.startPrice > 0) {
    const move = Math.abs(price - prev.startPrice) / prev.startPrice;
    if (move > 0.10) {
      console.log(`  suspicious jump: $${price} vs round start $${prev.startPrice} (${(move * 100).toFixed(1)}%) — cross-checking Coinbase…`);
      const cb = await coinbasePrice();
      if (typeof cb === "number" && Math.abs(cb - price) / price <= 0.02) {
        console.log(`  Coinbase agrees ($${cb}) — genuine move, proceeding.`);
      } else {
        throw new Error(`BTC price sanity check failed: CoinGecko $${price} vs round start $${prev.startPrice} (${(move * 100).toFixed(1)}% move); Coinbase ${cb ?? "unavailable"} does not confirm — aborting, no round resolved or created`);
      }
    }
  }

  // 2. Previous round still live? Then this run is a no-op (idempotent).
  if (prev && !prev.resolved && prev.endsAt > now) {
    console.log(`round ${prev.round} still live (ends in ${prev.endsAt - now}s) — nothing to do.`);
    return;
  }

  // 3. Previous round expired: resolve + settle it (seed cycles back).
  if (prev && !prev.resolved) {
    const pda = new PublicKey(prev.pda);
    const m = await readClient.fetchMarket(pda);
    const st = H.marketState(m);
    console.log(`round ${prev.round}: expired=${st.expired} resolved=${st.resolved}`);
    if (!st.expired) {
      console.log("previous round not expired on-chain yet — waiting for the next run.");
      return;
    }
    const side = price > prev.startPrice ? "yes" : "no";
    if (st.resolved) {
      // Already resolved on-chain (a previous run resolved it, then died
      // before saving state / settling) — adopt chain truth, settle, move on.
      // Without this branch the next run retries resolveMarket and dies on
      // MarketAlreadyResolved forever, leaving no live round.
      console.log(`round ${prev.round} already resolved on-chain (winner ${st.winner}) — adopting chain state, settling.`);
      prev.resolved = true;
      prev.endPrice = price;
      prev.winner = st.winner;
      prev.resolveSig = "already-resolved-on-chain";
    } else {
      console.log(`resolving round ${prev.round} ${side.toUpperCase()} (start $${prev.startPrice} -> end $${price})`);
      const sig = await H.sendTx(conn, kp, [H.computeBudgetIx(), await client.ix.resolveMarket({ signer: kp.publicKey, market: pda, side })], `resolve round ${prev.round} ${side}`);
      prev.resolved = true;
      prev.endPrice = price;
      prev.winner = side;
      prev.resolveSig = sig;
      console.log(`  resolved ${side}: ${sig}`);
    }
    const settled = await settleRound(conn, client, kp, pda);
    prev.settle = settled;
    console.log(`  settled: reclaimed +${settled.reclaimed} mUSDC`);
    saveState(state);
  }

  // 4. Create the next round.
  const roundNo = (state.rounds.length > 0 ? Math.max(...state.rounds.map((r) => r.round)) : 0) + 1;
  console.log(`creating round ${roundNo} (start $${price}, ends +${ROUND_SECONDS}s)…`);
  const round = await createRound(conn, client, kp, roundNo, price);
  console.log(`  round ${roundNo}: marketId=${round.marketId} pda=${round.pda} endsAt=${new Date(round.endsAt * 1000).toISOString()}`);
  state.rounds.push(round);
  state.current = roundNo;
  saveState(state);

  // 5. Publish so the app shows it without a redeploy.
  publish(round, state);
  // 6. Verify the Worker serves it. KV writes take up to ~60s to reach
  // every edge (observed 2 Dec 2026: the first GETs after a PUT still
  // returned the old value), so poll for up to 90s instead of one shot.
  let verified = false;
  for (let i = 0; i < 9 && !verified; i++) {
    await H.sleep(10_000);
    try {
      const res = await fetch("https://yesno-rounds.escobarsanchez681.workers.dev/", { cache: "no-store" });
      const data = await res.json();
      verified = data.round?.round === roundNo;
    } catch {
      // Retry — the Worker may be briefly unreachable.
    }
  }
  if (!verified) throw new Error(`Worker verification failed after 90s: does not serve round ${roundNo} yet (the KV value may still be propagating — check the Worker URL manually)`);
  console.log(`\nDONE — round ${roundNo} live (verified via Worker). Next run in ~5 min.`);
  } finally {
    releaseLock();
  }
}

main().catch((e) => {
  console.error("BTC-ROUNDS FAILED:", (e && e.stack) || e);
  process.exit(1);
});
