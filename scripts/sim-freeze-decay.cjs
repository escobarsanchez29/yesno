// §26 investigation: does the pm-AMM net sell value of a two-sided round
// position collapse as the market nears its end (liquidity decay
// L_eff = L_0*sqrt(T-t))? The §25 browser test saw:
//   slip net ~15.5 at ~07:11 (9 min before close)
//   market-page sell buttons 5.01 + 7.80 = 12.81 at 07:17 (3 min before)
//   frozen value 4.2 at the last tick before close (07:20:08)
// ANSWER: yes — this script reproduces 15.54 / 13.12 / 3.73 from the real
// quote math, while the gross value stays 19.73 the whole time. So the
// frozen 4.2 was the CORRECT net sell value at the last tick — and the
// bug was the DEFINITION (net sell value is the wrong thing to freeze),
// not the recording. §26 freezes the gross value instead. The numbers
// are locked into scripts/test-frozen-values.cjs as a deterministic
// (offline, fixture-based) regression test.
// Run: node scripts/sim-freeze-decay.cjs (read-only RPC calls).
const { execSync } = require("child_process");
const { Connection, PublicKey } = require("@solana/web3.js");
const { PmAmmClient } = require("@pm-amm/sdk");
const { capitalPhi } = require("@pm-amm/sdk/math");

execSync(
  "npx esbuild lib/pm-amm-helpers.ts --bundle --platform=node --format=cjs --outfile=/tmp/pmHelpers.cjs --log-level=error",
  { stdio: "inherit" },
);
const { marketState, quoteSwapFromState } = require("/tmp/pmHelpers.cjs");

const RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
// Round 10 (live, seeded like round 9: 20 mUSDC, 15 min). Round 9's own
// account is post-settle now, so round 10's pristine seed state stands in.
const PDA10 = new PublicKey("AGCTod5eFfxkUxrohepTzjtdtticS8d9jPC6dcFN9fUp");
const END_TS = 1796168403; // round 10 endsAt
const START_TS = 1796167506; // round 10 startsAt

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const client = PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
  const acct = await client.fetchMarket(PDA10);
  if (!acct) throw new Error("round 10 market not found");
  const lZero = Number(acct.lZero.toString().split(".")[0]) || null;
  // lZero is I80F48; use marketState to recover it via lEff at a known time.
  const sNow = marketState(acct, START_TS);
  console.log("round 10 account: price at start =", (sNow.price * 100).toFixed(2) + "%",
    "| lEff(start) =", sNow.lEff.toFixed(0),
    "| x =", (sNow.x / 1e6).toFixed(2), "y =", (sNow.y / 1e6).toFixed(2));
  const lZeroEff = sNow.lEff / Math.sqrt(Math.max(END_TS - START_TS, 1));
  console.log("implied lZero =", lZeroEff.toFixed(1), "(lZero raw field present:", lZero !== null, ")");
  const lEffAt = (t) => lZeroEff * Math.sqrt(Math.max(END_TS - t, 1));

  // --- Simulate round 9's trades on this seed state -------------------
  // Buys at t1 = start + 300s (browser bought ~5 min into round 9).
  const t1 = START_TS + 300;
  const scale1 = lEffAt(t1) / lEffAt(START_TS);
  let x = sNow.x * scale1;
  let y = sNow.y * scale1;
  let L = lEffAt(t1);
  const stateAt = (xx, yy, LL) => ({
    x: xx, y: yy, lEff: LL,
    price: capitalPhi((yy - xx) / LL),
    secondsLeft: 0, expired: false, resolved: false, winner: null,
  });
  // Buy YES 10 coins.
  let s = stateAt(x, y, L);
  const q1 = quoteSwapFromState(s, "usdcToYes", 10_000_000);
  const yesShares = q1.out / 1e6;
  const dIn1 = 10_000_000 - q1.fee;
  x = x + dIn1 - q1.out;
  y = y + dIn1;
  // Buy NO 10 coins (same tick).
  s = stateAt(x, y, L);
  const q2 = quoteSwapFromState(s, "usdcToNo", 10_000_000);
  const noShares = q2.out / 1e6;
  const dIn2 = 10_000_000 - q2.fee;
  x = x + dIn2;
  y = y + dIn2 - q2.out;
  console.log(`simulated buys: YES 10 -> ${yesShares.toFixed(3)} shares, NO 10 -> ${noShares.toFixed(3)} shares`);
  console.log(`(browser round 9 actual: 16.9 YES, 22.0 NO)`);
  console.log(`price after both buys: ${(stateAt(x, y, L).price * 100).toFixed(1)}% YES (browser: 44%)`);

  // --- Net sell value + gross value at probe times before the close ---
  const probes = [
    ["close-9min (07:11 equiv)", END_TS - 540],
    ["close-3min (07:17 equiv)", END_TS - 188],
    ["close-30s", END_TS - 30],
    ["close-8s (last tick)", END_TS - 8],
  ];
  for (const [label, tp] of probes) {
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
    console.log(`${label}: YES ${(st.price * 100).toFixed(1)}% | net sell = ${typeof net === "number" ? net.toFixed(2) : net} | gross = ${gross.toFixed(2)}`);
  }
}

main().catch((e) => { console.error("SIM FAILED:", e.message); process.exit(1); });
