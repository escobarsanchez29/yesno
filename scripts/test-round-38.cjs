// §38 regression test — round-page stamp freeze, gap-card flash, and
// Activity entries dropped on a failed refresh.
// Run: node scripts/test-round-38.cjs
//
// What it proves (no network needed — pure logic + source shape):
//  1. The freshness stamp advances on EVERY successful price read, even
//     when the price is unchanged (lib/usePolling.ts applyTickResult):
//     the §37 click-test froze the round page's stamp for ~4.5 min at
//     the start of a new round ("Live · updated 23:33:36") while the
//     price sat at exactly 50% — hypothesis (a), "the stamp only
//     advances when the price changes", is NOT in the code: the stamp
//     rule is unconditional on success. The freeze was the TICK
//     failing: the poll load awaited the auxiliary position read
//     inside the same 20s-ceiling attempt as the market read, so one
//     slow position read vetoed the whole tick (two sequential RPC
//     calls, each able to burn ~16s in web3.js' own 429 retries, over
//     the 20s ceiling — while home, one call per tick, kept ticking).
//     The load now reads the market alone; the position rides detached
//     with its own ceiling. The three re-quote paths (doBuy, first-tap
//     confirm, doSell) also race the 20s ceiling now — a hung read
//     used to sit on "Checking the live price…" forever, because the
//     catch only runs when the read REJECTS.
//  2. The gap card persists through a rollover (lib/roundExpired.ts
//     isRoundGap): from the old round's end until the Worker serves a
//     new round — INCLUDING after the old round resolves on-chain. The
//     §37 click-test showed the gap card vanish the moment the old
//     round resolved, flashing "This market has ended — trading is
//     closed." until the next round appeared. Resolution is
//     deliberately NOT an input to the gap rule.
//  3. Activity keeps already-loaded entries across a failed refresh
//     (lib/activityFetch.ts mergeOnchainSigLists + nextActivityRetryDelay):
//     the old loadActivity reset the list to local-only at the start of
//     every refresh, so one failed RPC read ("Failed to fetch" right
//     after a claim in the §37 click-test) dropped every on-chain-only
//     entry — the 2 Dec trades — until a later refresh fully succeeded.
//     On-chain entries now accumulate in a kept union, a failed refresh
//     changes nothing except the error note, and a background retry
//     (15s → 30s → 60s cap) re-reads until it lands.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

execSync(
  "npx esbuild lib/usePolling.ts --bundle --platform=node --format=cjs --outfile=/tmp/up38.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/roundExpired.ts --bundle --platform=node --format=cjs --outfile=/tmp/re38.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/activityFetch.ts --bundle --platform=node --format=cjs --outfile=/tmp/af38.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/tradeLog.ts --bundle --platform=node --format=cjs --outfile=/tmp/tl38.cjs --log-level=error",
  { stdio: "inherit" },
);
const {
  applyTickResult,
  attemptWithRetries,
  withTimeout,
  TICK_ATTEMPT_TIMEOUT_MS,
} = require("/tmp/up38.cjs");
const { isRoundGap, deriveRoundExpiry } = require("/tmp/re38.cjs");
const {
  mergeOnchainSigLists,
  nextActivityRetryDelay,
  ACTIVITY_MAX_KEPT_ONCHAIN,
} = require("/tmp/af38.cjs");
const { mergeActivity } = require("/tmp/tl38.cjs");

const SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "market", "[id]", "MarketClient.tsx"),
  "utf8",
);
const POS_SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "positions", "page.tsx"),
  "utf8",
);

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // ---- 1. The stamp advances on every successful read -------------
  console.log("== 1. freshness stamp (applyTickResult) ==");
  const t1 = new Date("2026-12-03T15:33:36Z");
  const t2 = new Date("2026-12-03T15:33:51Z");
  const t3 = new Date("2026-12-03T15:34:06Z");
  // First success from no stamp: the stamp is set, failures 0.
  let s = applyTickResult({ failures: 0, lastUpdated: null }, true, t1);
  check("first success stamps now", s.lastUpdated === t1 && s.failures === 0);
  // The §37 scenario: four successful reads, price EXACTLY 50% every
  // time (a fresh round with no trades). The stamp must advance on
  // every one — an unchanged price is still a fresh read.
  s = applyTickResult(s, true, t2);
  check("success at unchanged 50% advances the stamp", s.lastUpdated === t2, `got ${s.lastUpdated}`);
  s = applyTickResult(s, true, t3);
  check("next success at unchanged 50% advances again", s.lastUpdated === t3);
  check("successes keep failures at 0", s.failures === 0);
  // A failed tick keeps the previous stamp and counts one failure.
  const f = applyTickResult(s, false, new Date("2026-12-03T15:34:21Z"));
  check("failed tick keeps the old stamp", f.lastUpdated === t3, `got ${f.lastUpdated}`);
  check("failed tick counts one failure", f.failures === 1);
  // A success after failures resets the ladder and stamps now.
  const t4 = new Date("2026-12-03T15:34:36Z");
  const r = applyTickResult(f, true, t4);
  check("success after failure stamps now + resets failures", r.lastUpdated === t4 && r.failures === 0);
  // attemptWithRetries: a load that succeeds while returning the same
  // price twice counts as success both times (the tick never depends
  // on the price moving).
  let price = 50;
  let reads = 0;
  const ok1 = await attemptWithRetries(async () => { reads++; price = 50; }, 3, 0);
  const ok2 = await attemptWithRetries(async () => { reads++; price = 50; }, 3, 0);
  check("unchanged-price reads both count as successful ticks", ok1 && ok2 && reads === 2 && price === 50);
  check("attempt ceiling is 20s", TICK_ATTEMPT_TIMEOUT_MS === 20_000);
  // A hung load still fails fast at the ceiling (the §36/§37 self-heal).
  const t0 = Date.now();
  const hung = await attemptWithRetries(
    () => new Promise(() => {}),
    1,
    0,
    () => false,
    () => false,
    50,
  );
  check("hung load fails fast instead of stalling the tick", hung === false && Date.now() - t0 < 5000, `${Date.now() - t0}ms`);

  console.log("== 1b. stamp source shape (MarketClient poll load) ==");
  const loadStart = SRC.indexOf("const load = useCallback(async () => {");
  const loadEnd = SRC.indexOf("}, [pda, publicKey, id, prevRoundPda, seqGuard]);", loadStart);
  const loadBody = SRC.slice(loadStart, loadEnd);
  check("poll load found", loadStart > 0 && loadEnd > loadStart);
  check("poll load reads the market", /fetchMarketViews\(pdas\)/.test(loadBody));
  check(
    "poll load does NOT await the position read (it cannot veto the tick)",
    !/await fetchPosition/.test(loadBody),
    loadBody.match(/await fetchPosition/g)?.join(",") ?? "",
  );
  check(
    "position read rides detached with its own ceiling + sequence guard",
    /withTimeout\(\s*fetchPosition\(pda, publicKey\),\s*TICK_ATTEMPT_TIMEOUT_MS/.test(loadBody) &&
      /seqGuard\.isCurrent\(seqAtLoad\)/.test(loadBody),
  );
  const requotes = SRC.match(/withTimeout\(\s*fetchMarketViews\(\[pda\]\)/g) ?? [];
  check("all three re-quote paths race the 20s ceiling", requotes.length === 3, `found ${requotes.length}`);
  check(
    "no bare (unceilinged) re-quote read left on the round page",
    !/await fetchMarketViews\(\[pda\]\)/.test(SRC),
  );

  // ---- 2. The gap card persists through a rollover ----------------
  console.log("== 2. gap persistence (isRoundGap) ==");
  check("live round is not a gap", isRoundGap({ isRound: true, hasRound: true, expired: false }) === false);
  check("ended + unresolved round IS a gap", isRoundGap({ isRound: true, hasRound: true, expired: true }) === true);
  check(
    "ended + RESOLVED round is STILL a gap (the fix)",
    isRoundGap({ isRound: true, hasRound: true, expired: true }) === true,
  );
  check("no round served is not the ended-round gap", isRoundGap({ isRound: true, hasRound: false, expired: true }) === false);
  check("non-round market never gaps", isRoundGap({ isRound: false, hasRound: true, expired: true }) === false);
  // Simulated rollover, round 145 → 146 (3 Dec 23:31–23:34 WITA):
  // live → ends (unresolved) → resolves on-chain → Worker publishes 146.
  // The gap must hold from the end until the new round's ticket renders,
  // and the page must never show the ended footer in between.
  const rollover = [
    { label: "145 live", hasRound: true, expired: false, gap: false },
    { label: "145 ended, awaiting resolution", hasRound: true, expired: true, gap: true },
    { label: "145 ended + RESOLVED, 146 not yet published", hasRound: true, expired: true, gap: true },
    { label: "146 published + live", hasRound: true, expired: false, gap: false },
  ];
  for (const step of rollover) {
    check(
      `rollover: ${step.label} → gap ${step.gap}`,
      isRoundGap({ isRound: true, hasRound: step.hasRound, expired: step.expired }) === step.gap,
    );
  }
  // deriveRoundExpiry still says "closed" for the resolved old round —
  // the gap rule, not the expiry rule, is what changed.
  check(
    "resolved old round still derives closed (expiry unchanged)",
    deriveRoundExpiry({ resolved: true, hasLiveView: true, viewExpired: true, roundFresh: true, endsAtSec: 1796311889, nowMs: 1796312000 * 1000 }) === "closed",
  );

  console.log("== 2b. gap source shape (MarketClient) ==");
  check("roundGap is the pure isRoundGap rule", /const roundGap = isRoundGap\(\{/.test(SRC));
  const gapDef = SRC.slice(SRC.indexOf("const roundGap = isRoundGap({"), SRC.indexOf("});", SRC.indexOf("const roundGap = isRoundGap({")) + 3);
  check("gap definition has no !resolved in it", !/!resolved/.test(gapDef), gapDef);
  check(
    "gap card section renders on roundGap, not only when unresolved",
    /\(roundGap \|\| \(\(expired \|\| resolved\) && !resolved\)\) && \(/.test(SRC),
  );
  const cardIdx = SRC.indexOf("The next round is being created");
  // The gap branch only: up to the `) : (` that opens the ended-market
  // else branch — a wider window would bleed into that branch and
  // false-fail on ITS "trading is closed".
  const cardEnd = SRC.indexOf(") : (", cardIdx);
  const cardWindow = SRC.slice(cardIdx, cardEnd);
  check(
    "gap card names the winner once the old round resolves",
    /has ended/.test(cardWindow) && /\$\{winner\.toUpperCase\(\)\} won/.test(cardWindow),
  );
  check(
    "gap card points winners at the claim path below",
    /claim your coins from Your position below/.test(cardWindow),
  );
  check(
    "gap card has no 'trading is closed' in it",
    !/trading is closed/i.test(cardWindow),
  );
  check(
    "footer still keys off roundGap (gap copy while the old round is current)",
    /roundGap \? \(/.test(SRC.slice(SRC.indexOf("This market has ended — trading is closed."))),
  );

  // ---- 3. Activity keeps entries across a failed refresh ----------
  console.log("== 3. Activity keeps entries (mergeOnchainSigLists) ==");
  const sig = (id, blockTime, marketPda = "PDA1") => ({ sig: id, blockTime, marketPda });
  const dec2a = sig("dec2-trade-A", 1796100000);
  const dec2b = sig("dec2-trade-B", 1796100100);
  const dec3 = sig("dec3-trade-C", 1796250000);
  // A failed refresh merges nothing new: the kept list is unchanged.
  const keptAfterFail = mergeOnchainSigLists([dec2a, dec2b], []);
  check(
    "failed refresh keeps the 2 Dec entries (merge with nothing new)",
    keptAfterFail.length === 2 && keptAfterFail.some((s) => s.sig === "dec2-trade-A") && keptAfterFail.some((s) => s.sig === "dec2-trade-B"),
    JSON.stringify(keptAfterFail.map((s) => s.sig)),
  );
  // A later successful refresh unions, deduplicates, newest first.
  const keptAfterOk = mergeOnchainSigLists([dec2a, dec2b], [dec2b, dec3]);
  check(
    "successful refresh unions without duplicating",
    keptAfterOk.length === 3 && keptAfterOk.map((s) => s.sig).join(",") === "dec3-trade-C,dec2-trade-B,dec2-trade-A",
    keptAfterOk.map((s) => s.sig).join(","),
  );
  // A fresh read of a known signature wins (attribution can improve).
  const reAttributed = mergeOnchainSigLists([sig("s1", 100, "OLD")], [sig("s1", 100, "NEW")]);
  check("fresh read of a known sig wins", reAttributed.length === 1 && reAttributed[0].marketPda === "NEW");
  // Null blockTime sorts last, never ahead of a timed entry.
  const withNull = mergeOnchainSigLists([], [sig("timed", 500), sig("untimed", null)]);
  check("untimed entries sort last", withNull.map((s) => s.sig).join(",") === "timed,untimed", withNull.map((s) => s.sig).join(","));
  // Cap: 150 entries collapse to the cap, newest kept.
  const many = Array.from({ length: 150 }, (_, i) => sig(`s${i}`, 1000 + i));
  const capped = mergeOnchainSigLists([], many);
  check(
    "kept list is capped",
    capped.length === ACTIVITY_MAX_KEPT_ONCHAIN && capped[0].sig === "s149",
    `len ${capped.length}`,
  );
  // End-to-end at the merge level: local log (1 recent claim) + kept
  // on-chain entries (2 Dec trades) survive a failed refresh.
  const local = [
    { sig: "claim-3dec", wallet: "W", marketId: "btc-updown-15m", pda: "PDA1", kind: "claim", side: null, amountIn: 13.1, amountOut: 13.1, at: 1796251000000 },
  ];
  const merged = mergeActivity(local, [dec2a, dec2b], "W", { PDA1: "btc-updown-15m" });
  check(
    "merged Activity still shows the 2 Dec on-chain trades after a failed refresh",
    merged.length === 3 && merged.some((e) => e.sig === "dec2-trade-A" && e.source === "chain") && merged.some((e) => e.sig === "dec2-trade-B" && e.source === "chain"),
    merged.map((e) => `${e.sig}:${e.source}`).join(","),
  );
  check(
    "merged Activity keeps the local claim first (newest)",
    merged[0].sig === "claim-3dec",
  );
  // Retry backoff: 15s, 30s, then 60s capped.
  check("retry delay: 1st failure 15s", nextActivityRetryDelay(1) === 15_000);
  check("retry delay: 2nd failure 30s", nextActivityRetryDelay(2) === 30_000);
  check("retry delay: 3rd failure 60s", nextActivityRetryDelay(3) === 60_000);
  check("retry delay: capped at 60s", nextActivityRetryDelay(10) === 60_000);

  console.log("== 3b. Activity source shape (positions page) ==");
  check(
    "no reset to local-only at refresh start",
    !/setActivity\(mergeActivity\(local, \[\],/.test(POS_SRC),
  );
  check(
    "refresh starts from the kept on-chain list",
    /setActivity\(mergeActivity\(local, onchainRef\.current, walletAddr, pdaToId\)\)/.test(POS_SRC),
  );
  check(
    "chunks accumulate into the kept union",
    /onchainRef\.current = mergeOnchainSigLists\(onchainRef\.current, fresh\)/.test(POS_SRC),
  );
  check(
    "failed load schedules a background retry",
    /scheduleActivityRetry\(\);/.test(POS_SRC) && /setTimeout\(\(\) => \{\s*activityRetryTimerRef\.current = null;/.test(POS_SRC),
  );
  check(
    "manual refresh cancels a pending retry",
    /clearTimeout\(activityRetryTimerRef\.current\)/.test(POS_SRC),
  );
  check(
    "background retry is cleared on unmount",
    (POS_SRC.match(/clearTimeout\(activityRetryTimerRef\.current\)/g) ?? []).length >= 2,
  );
  check(
    "kept entries reset when the wallet changes",
    /activityWalletRef\.current !== walletAddr/.test(POS_SRC) && /onchainRef\.current = \[\];/.test(POS_SRC),
  );
  check(
    "error note says the already-loaded trades stay (not just the browser log)",
    /showing the trades\s*already loaded\. Retrying in the background/.test(POS_SRC),
  );
  check(
    "pending retry counts as still loading (no false 'No trades yet')",
    /loaded: activityLoaded && !activityRetryPending/.test(POS_SRC),
  );
  check(
    "'still reading' note shows while a retry is pending",
    /\(activityLoading \|\| activityRetryPending\) && \(/.test(POS_SRC),
  );

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("TEST CRASHED:", (e && e.stack) || e);
  process.exit(1);
});
