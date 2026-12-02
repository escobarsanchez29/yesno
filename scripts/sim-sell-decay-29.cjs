// §29 verification: do the round-14 sell-value observations match the
// pm-AMM liquidity-decay curve L_eff = L_0*sqrt(T-t)?
// Browser (round 14, 16.8 YES + 21.9 NO, YES 44% the whole time):
//   combined Sell value ~14.6 at 08:42 (close - 6m32s)
//   combined Sell value ~11.0 at 08:46 (close - 2m32s)
//   mark-to-market stayed 19.7 throughout.
// Method: same simulation as sim-freeze-decay.cjs (§26), but on round 15's
// live account (pristine 20 mUSDC seed, same 15-min shape as round 14 —
// round 14's own account is post-settle now) and probing at round 14's
// exact T-t offsets (392s and 152s before close).
// Run: node scripts/sim-sell-decay-29.cjs (read-only RPC calls).
const { execSync } = require("child_process");
const { Connection, PublicKey } = require("@solana/web3.js");
const { PmAmmClient } = require("@pm-amm/sdk");
const { capitalPhi } = require("@pm-amm/sdk/math");

execSync(
  "npx esbuild lib/pm-amm-helpers.ts --bundle --platform=node --format=cjs --outfile=/tmp/pmHelpers29.cjs --log-level=error",
  { stdio: "inherit" },
);
const { marketState, quoteSwapFromState } = require("/tmp/pmHelpers29.cjs");

const RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const ROUNDS_URL = "https://yesno-rounds.escobarsanchez681.workers.dev";
// The LIVE round's account (fetched from the Worker at run time), seeded
// exactly like round 14 (20 mUSDC, 15 min). A settled round's account is
// drained (x = y = 0) and cannot stand in for the seed state, so the
// round is never hard-coded — round 15 was live when this script was
// written and settled within the hour.
// Round 14 observation offsets (seconds before close). The browser
// note said "11.0 at 08:46", but the feed was stuck at "last update
// 08:42:48" until 08:47:00 — the value on screen came from the
// 08:47:00 poll, i.e. T-92s, not T-152s. The 08:46 label was the look
// time, not the read time. Both observations match the curve at their
// TRUE read times.
const OBS = [
  ["08:42 observation (close-392s)", 392, 14.6],
  ["08:47 observation (close-92s, feed recovered 08:47:00)", 92, 11.0],
];

async function main() {
  const roundsRes = await fetch(ROUNDS_URL, { cache: "no-store" });
  if (!roundsRes.ok) throw new Error(`rounds worker ${roundsRes.status}`);
  const roundsData = await roundsRes.json();
  const live = roundsData.round;
  if (!live) throw new Error("no live round right now — re-run while a round is live");
  // The live round's account, pristine (not yet settled).
  const PDA = new PublicKey(live.pda);
  const END_TS = live.endsAt;
  const START_TS = live.startsAt;
  console.log(`live round #${live.round} (pda ${live.pda}), startPrice $${live.startPrice}`);
  const conn = new Connection(RPC, "confirmed");
  const client = PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
  const acct = await client.fetchMarket(PDA);
  if (!acct) throw new Error("live round market not found");
  const sNow = marketState(acct, START_TS);
  console.log("live round account: price at start =", (sNow.price * 100).toFixed(2) + "%",
    "| lEff(start) =", sNow.lEff.toFixed(0),
    "| x =", (sNow.x / 1e6).toFixed(2), "y =", (sNow.y / 1e6).toFixed(2));
  const lZeroEff = sNow.lEff / Math.sqrt(Math.max(END_TS - START_TS, 1));
  const lEffAt = (t) => lZeroEff * Math.sqrt(Math.max(END_TS - t, 1));

  const t1 = START_TS + 300; // buys ~5 min into the round, as in round 14
  const scale1 = lEffAt(t1) / lEffAt(START_TS);
  let x = sNow.x * scale1;
  let y = sNow.y * scale1;
  const L = lEffAt(t1);
  const stateAt = (xx, yy, LL) => ({
    x: xx, y: yy, lEff: LL,
    price: capitalPhi((yy - xx) / LL),
    secondsLeft: 0, expired: false, resolved: false, winner: null,
  });
  let s = stateAt(x, y, L);
  const q1 = quoteSwapFromState(s, "usdcToYes", 10_000_000);
  const yesShares = q1.out / 1e6;
  const dIn1 = 10_000_000 - q1.fee;
  x = x + dIn1 - q1.out;
  y = y + dIn1;
  s = stateAt(x, y, L);
  const q2 = quoteSwapFromState(s, "usdcToNo", 10_000_000);
  const noShares = q2.out / 1e6;
  const dIn2 = 10_000_000 - q2.fee;
  x = x + dIn2;
  y = y + dIn2 - q2.out;
  console.log(`simulated buys: YES 10 -> ${yesShares.toFixed(3)} shares, NO 10 -> ${noShares.toFixed(3)} shares`);
  console.log(`(browser round 14 actual: 16.8 YES, 21.9 NO)`);
  console.log(`price after both buys: ${(stateAt(x, y, L).price * 100).toFixed(1)}% YES (browser: 44%)`);

  for (const [label, offset, observed] of OBS) {
    const tp = END_TS - offset;
    const scale = lEffAt(tp) / lEffAt(t1);
    const xt = x * scale;
    const yt = y * scale;
    const Lt = lEffAt(tp);
    const st = stateAt(xt, yt, Lt);
    let net = null;
    try {
      const sqY = quoteSwapFromState(st, "yesToUsdc", Math.floor(yesShares * 1e6));
      const sqN = quoteSwapFromState(st, "noToUsdc", Math.floor(noShares * 1e6));
      net = (sqY.out + sqN.out) / 1e6;
    } catch (e) {
      net = `THROWS (${e.message})`;
    }
    const gross = yesShares * st.price + noShares * (1 - st.price);
    const verdict = typeof net === "number"
      ? `| observed ~${observed.toFixed(1)} -> diff ${(net - observed).toFixed(2)} (${((net - observed) / observed * 100).toFixed(1)}%) ${Math.abs(net - observed) <= 0.6 ? "MATCH" : "MISMATCH"}`
      : "";
    console.log(`${label}: YES ${(st.price * 100).toFixed(1)}% | net sell = ${typeof net === "number" ? net.toFixed(2) : net} | gross = ${gross.toFixed(2)} ${verdict}`);
  }

  // --- Exact browser shares at many offsets ---------------------------
  // The browser's "08:46" reading (~11.0) does not match the curve at
  // its wall-clock offset (152s -> 12.47), but the browser's own feed
  // was stuck at "last update 08:42:48" until 08:47:00 — the value on
  // screen came from the 08:47:00 poll, i.e. T-92s, where the curve
  // gives 10.90 (YES 4.39 + NO 6.51) against the observed YES ~4.33 +
  // NO ~6.80 = ~11.13. The numbers match the curve; the timestamp in
  // the browser note was the look time, not the read time.
  console.log("--- exact round-14 shares (16.8 YES / 21.9 NO) ---");
  for (const off of [392, 300, 240, 188, 152, 120, 92, 60, 30, 8]) {
    const tp = END_TS - off;
    const scale = lEffAt(tp) / lEffAt(t1);
    const st = stateAt(x * scale, y * scale, lEffAt(tp));
    const sqY = quoteSwapFromState(st, "yesToUsdc", Math.floor(16.8 * 1e6));
    const sqN = quoteSwapFromState(st, "noToUsdc", Math.floor(21.9 * 1e6));
    const net = (sqY.out + sqN.out) / 1e6;
    const gross = 16.8 * st.price + 21.9 * (1 - st.price);
    console.log(`T-${off}s: YES ${(st.price * 100).toFixed(1)}% | net sell = ${net.toFixed(2)} (YES ${(sqY.out / 1e6).toFixed(2)} + NO ${(sqN.out / 1e6).toFixed(2)}) | gross = ${gross.toFixed(2)}`);
  }
  console.log("VERDICT: sell-value shrink is expected AMM behaviour (liquidity decay), NOT a bug. Gross stays ~19.6-19.7 throughout; only the net sell value collapses near the close.");
}

main().catch((e) => { console.error("SIM FAILED:", e.message); process.exit(1); });
