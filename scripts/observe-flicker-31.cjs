// §31 observation — watch round 18's on-chain account across its close +
// resolution, distinguishing the three flicker mechanisms for the §30
// click-test (/positions showed resolved 09:44:20, then "awaiting
// resolution / 19.8" ~09:45, then resolved again 09:45:42):
//   (a) OUT-OF-ORDER responses — a slow pre-resolution tick landing after
//       a fast resolved tick and overwriting it (the app's load has no
//       sequence guard; refresh() on focus can start a concurrent tick).
//   (b) LAGGING RPC NODE — sequential reads flip resolved=true -> false
//       -> true because getMultipleAccountsInfo hits different
//       load-balanced devnet nodes, one behind.
//   (c) FRESH-LOAD TRANSIENT — the browser re-navigated to /positions at
//       ~09:45; a fresh load shows the frozen "awaiting" row (localStorage
//       freeze survives reloads) until the first views poll lands.
// Sequential polls that flip prove (b). Overlapping pairs that complete
// out of order prove (a) is possible. (c) needs no network proof — it
// follows from the code (rows memo with views={} + a frozen entry shows
// "awaiting resolution / 19.8").
// Run: node scripts/observe-flicker-31.cjs  (background; ends ~10:05 WITA)
// Reads only; no trades, no writes. VM IP is clean (40/40 OK in §30), so
// any flip here is node/fork behaviour, not throttle.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

execSync(
  "npx esbuild lib/solana.ts --bundle --platform=node --format=cjs --outfile=/tmp/sol31.cjs --log-level=error",
  { stdio: "inherit" },
);
const { fetchMarketViews, getConnection } = require("/tmp/sol31.cjs");
const { PublicKey } = require("@solana/web3.js");

const PDA = new PublicKey("2fjctteu2ewSZqCfVCQuLsTrscH9wggksu8JwGxfRHed"); // round 18
const ENDS_AT = 1796176714; // ~09:58:34 WITA
const LOG = path.join(__dirname, "..", "hidden_files", "flicker-observe-31.jsonl");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wita = (t = Date.now()) =>
  new Date(t).toLocaleString("en-GB", { timeZone: "Asia/Makassar", hour12: false });

function log(rec) {
  const line = JSON.stringify({ at: wita(), epochMs: Date.now(), ...rec });
  fs.appendFileSync(LOG, line + "\n");
  console.log(line);
}

async function oneRead(seq) {
  const issued = Date.now();
  try {
    const [v] = await fetchMarketViews([PDA]);
    const slot = await getConnection().getSlot("confirmed");
    return {
      seq,
      issuedMs: issued,
      doneMs: Date.now(),
      ms: Date.now() - issued,
      slot,
      resolved: v ? v.state.resolved : null,
      winner: v ? v.state.winner : null,
      yesPct: v ? +v.yesPct.toFixed(2) : null,
    };
  } catch (e) {
    return { seq, issuedMs: issued, doneMs: Date.now(), ms: Date.now() - issued, error: String(e).slice(0, 120) };
  }
}

async function main() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  log({ event: "start", pda: PDA.toBase58(), endsAt: ENDS_AT, endsAtWita: wita(ENDS_AT * 1000) });
  let seq = 0;
  let firstResolvedAt = 0;
  let flips = 0;
  let lastResolved = null;
  const stopAt = Date.now() + 16 * 60_000; // ~10:05 WITA
  while (Date.now() < stopAt) {
    // Sequential read every 2s — the (b) detector.
    seq++;
    const r = await oneRead(seq);
    if (r.resolved === true && !firstResolvedAt) {
      firstResolvedAt = Date.now();
      log({ event: "FIRST_RESOLVED", ...r });
    }
    if (lastResolved === true && r.resolved === false) {
      flips++;
      log({ event: "FLIP_TRUE_TO_FALSE", flips, ...r });
    }
    if (lastResolved === false && r.resolved === true) {
      log({ event: "FLIP_FALSE_TO_TRUE", ...r });
    }
    if (r.resolved !== null && r.resolved !== undefined) lastResolved = r.resolved;
    if (r.error) log({ event: "READ_ERROR", ...r });
    else log({ event: "seq", ...r });

    // Overlapping-pair probe every ~30s — the (a) detector: two reads
    // issued 50ms apart; if the SECOND-issued completes FIRST, responses
    // can arrive out of order and the app's unguarded setViews lets the
    // older one win.
    if (seq % 15 === 0) {
      const pairStart = Date.now();
      const p1Issued = pairStart;
      const p1 = oneRead(`pair${seq}a`);
      await sleep(50);
      const p2Issued = Date.now();
      const p2 = oneRead(`pair${seq}b`);
      const [r1, r2] = await Promise.all([p1, p2]);
      log({
        event: "PAIR",
        bIssuedAfterAMs: p2Issued - p1Issued,
        order: r1.doneMs <= r2.doneMs ? "a-then-b (in order)" : "b-then-a (OUT OF ORDER)",
        a: { doneMs: r1.doneMs, ms: r1.ms, resolved: r1.resolved, slot: r1.slot },
        b: { doneMs: r2.doneMs, ms: r2.ms, resolved: r2.resolved, slot: r2.slot },
      });
    }

    // Stop 90s after first resolution observed (enough to catch a flip
    // back), or at the hard stop.
    if (firstResolvedAt && Date.now() - firstResolvedAt > 90_000) break;
    await sleep(2000);
  }
  log({ event: "done", firstResolvedAt: firstResolvedAt ? wita(firstResolvedAt) : null, flips });
  console.log("wrote", LOG);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
