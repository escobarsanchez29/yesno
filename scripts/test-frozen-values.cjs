// §25 + §26 + §28 regression: frozen values keyed by market PDA survive
// the round rollover (row id "btc-updown-15m" -> "btc-updown-15m#7"), AND
// (§26) what is frozen is the GROSS mark-to-market — not the net sell
// value, which collapses near expiry as the pm-AMM's liquidity decays
// (L_eff = L_0*sqrt(T-t)), AND (§28) a freeze is only recorded from a
// FRESH view (a view read minutes ago is not a fresh price — round 12
// froze 18.4 from a 50% view read before the buys that moved the price
// to 29%), a post-close read self-heals a stale freeze, and pages merge
// the shared map so they cannot disagree without a reload.
// Run: node scripts/test-frozen-values.cjs (exits 0 on PASS).
const { execSync } = require("child_process");
execSync("npx esbuild lib/frozenValues.ts --bundle --platform=node --format=cjs --outfile=/tmp/frozenValues.cjs --log-level=error", { stdio: "inherit" });
execSync("npx esbuild lib/pm-amm-helpers.ts --bundle --platform=node --format=cjs --outfile=/tmp/pmHelpers.cjs --log-level=error", { stdio: "inherit" });
execSync("npx esbuild lib/positionValue.ts --bundle --platform=node --format=cjs --outfile=/tmp/positionValue.cjs --log-level=error", { stdio: "inherit" });
// Minimal localStorage + window stub (the modules guard typeof window).
global.window = { localStorage: { _m: {}, getItem(k){return this._m[k]??null}, setItem(k,v){this._m[k]=v} } };
const { loadFrozen, saveFrozen, recordFrozenValue, recordCloseValue, mergeFrozen, isCloseFresh } = require("/tmp/frozenValues.cjs");
const { marketState, quoteSwapFromState } = require("/tmp/pmHelpers.cjs");
const { grossValue } = require("/tmp/positionValue.cjs");
const { capitalPhi } = require("@pm-amm/sdk/math");

function approx(actual, expected, tol, label) {
  if (Math.abs(actual - expected) > tol) {
    console.error(`FAIL: ${label}: got ${actual}, expected ${expected} ± ${tol}`);
    process.exit(1);
  }
  console.log(`ok: ${label}: ${typeof actual === "number" ? actual.toFixed(2) : actual} (expected ~${expected})`);
}

const PDA7 = "BL7wzhKUWwPzhFVtdNVB8RSLRca2vZu4nKdyeuYW4YGP"; // round 7 pda
// ---- Part A (§25): PDA-keyed lookup survives rollover ------------------
// 1. Record while round 7 is live (row id "btc-updown-15m"), value 9.6.
let m = loadFrozen();
m[PDA7] = { value: 9.6, at: Date.now() };
saveFrozen(m);
// 2. Simulate a reload AFTER rollover: row id is now "btc-updown-15m#7".
//    The page looks up by PDA, not by id.
const after = loadFrozen();
const foundByPda = after[PDA7];
console.log("lookup by PDA after rollover:", foundByPda ? foundByPda.value : "MISSING");
if (!foundByPda || foundByPda.value !== 9.6) { console.error("FAIL: frozen value lost across rollover"); process.exit(1); }
// 3. The old (§24) bug, reproduced for contrast: keying by row id loses it.
const oldMap = { "btc-updown-15m": { value: 9.6, at: Date.now() } };
console.log("old id-keyed lookup for 'btc-updown-15m#7':", oldMap["btc-updown-15m#7"] ?? "MISSING (the §24 bug)");
// 4. Reload persistence: a second loadFrozen still returns 9.6.
const again = loadFrozen();
console.log("second reload lookup:", again[PDA7].value);

// ---- Part B (§26): the frozen value is the GROSS, not the net ---------
// 5. The storage key is v3: a stale v2 entry (a NET value recorded by
//    the §25 build) must never be misread as a gross value.
global.window.localStorage._m["yesno-frozen-values-v2"] = JSON.stringify({
  [PDA7]: { value: 4.2, at: Date.now() },
});
const noV2 = loadFrozen();
if (noV2[PDA7] && noV2[PDA7].value === 4.2) {
  console.error("FAIL: stale v2 (net) entry was read as a frozen value");
  process.exit(1);
}
console.log("ok: stale v2 entry ignored (v3 key in use)");

// 6. Deterministic decay fixture: round 10's pristine seed account,
//    fetched on-chain 2 Dec 2026 07:3x WITA (20.0/20.0 mUSDC reserves,
//    15-min round). Round 9's own account is post-settle now, so the
//    identical seed stands in. Reproduce the §25 browser test exactly:
//    buy YES 10 + NO 10 ~5 min into the round, then quote the position
//    at several times before the close.
const SCALE48 = 2n ** 48n;
const rawI80 = (v) => (BigInt(Math.round(v * 1e6)) * SCALE48) / 1000000n;
const fakeAcct = {
  reserveYes: rawI80(19999999.93716736),
  reserveNo: rawI80(20000000.000000004),
  lZero: rawI80(1672014.6690044494),
  lastAccrualTs: { toNumber: () => 1796167504 },
  endTs: { toNumber: () => 1796168403 },
  resolved: false,
  winningSide: 0,
};
const START_TS = 1796167506;
const END_TS = 1796168403;
const s0 = marketState(fakeAcct, START_TS);
const lZero = s0.lEff / Math.sqrt(Math.max(END_TS - START_TS, 1));
const lEffAt = (t) => lZero * Math.sqrt(Math.max(END_TS - t, 1));
const stateAt = (xx, yy, LL) => ({
  x: xx, y: yy, lEff: LL,
  price: capitalPhi((yy - xx) / LL),
  secondsLeft: 0, expired: false, resolved: false, winner: null,
});
// Buys at t1 = start + 300s (browser bought ~5 min into round 9).
const t1 = START_TS + 300;
const scale1 = lEffAt(t1) / lEffAt(START_TS);
let x = s0.x * scale1;
let y = s0.y * scale1;
const L = lEffAt(t1);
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
approx(yesShares, 16.86, 0.1, "simulated YES shares for 10 coins (browser: 16.9)");
approx(noShares, 22.07, 0.1, "simulated NO shares for 10 coins (browser: 22.0)");
approx(stateAt(x, y, L).price * 100, 44.9, 0.5, "YES price after both buys (browser: 44%)");
// 7. Net sell value collapses toward the close while gross stays flat.
const probes = [
  ["close-9min", END_TS - 540, 15.5, 0.6],
  ["close-3min", END_TS - 188, 13.1, 0.6],
  ["close-30s", END_TS - 30, 7.1, 0.6],
  ["close-8s", END_TS - 8, 3.7, 1.0],
];
for (const [label, tp, expectedNet, tol] of probes) {
  const scale = lEffAt(tp) / lEffAt(t1);
  const st = stateAt(x * scale, y * scale, lEffAt(tp));
  const net =
    (quoteSwapFromState(st, "yesToUsdc", Math.floor(yesShares * 1e6)).out +
      quoteSwapFromState(st, "noToUsdc", Math.floor(noShares * 1e6)).out) / 1e6;
  const gross = grossValue(yesShares, noShares, st.price);
  approx(net, expectedNet, tol, `net sell value at ${label} (browser: 15.5 / 12.8 / 4.2)`);
  approx(gross, 19.73, 0.05, `gross value at ${label} (must NOT move)`);
}
// 8. recordFrozenValue stores the gross value, keyed by PDA, and a
//    second identical record is a no-op.
const PDA9 = "5EYiBbEG3BEwp5CvqLCkyabMHAAbQUAhahQiTWzsxLkx"; // round 9 pda
const frozenGross = grossValue(yesShares, noShares, 0.449);
if (!recordFrozenValue(PDA9, frozenGross)) {
  console.error("FAIL: recordFrozenValue did not store the gross value");
  process.exit(1);
}
const stored = loadFrozen()[PDA9];
approx(stored.value, 19.73, 0.05, "frozen value recorded for round 9 (gross, not net 4.2)");
if (recordFrozenValue(PDA9, frozenGross)) {
  console.error("FAIL: identical re-record should be a no-op");
  process.exit(1);
}
console.log("ok: identical re-record is a no-op");

// ---- Part C (§28): fresh-view gate + close self-heal + merge --------
// Round 12 replay: both pages froze 18.4 from a 50% view read ~2 min
// before the close; the true close value at the final 29% is 19.73.
const PDA12 = "R12FixturePDAxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; // fixture key
let m12 = loadFrozen();
m12[PDA12] = { value: 18.4, at: (END_TS - 120) * 1000 };
saveFrozen(m12);
// C1 — a live recording from a view read 120s ago is REJECTED (the
// round-12 bug: the view in state was the last successful poll, minutes
// old, pre-dating the user's own trades). The stored 18.4 must survive.
if (recordFrozenValue(PDA12, 19.9, Date.now() - 120_000)) {
  console.error("FAIL: recordFrozenValue accepted a 120s-old view");
  process.exit(1);
}
if (loadFrozen()[PDA12].value !== 18.4) {
  console.error("FAIL: stale-view record overwrote the stored value");
  process.exit(1);
}
console.log("ok: live record from a 120s-old view rejected (18.4 kept)");
// C5 — the same record from a FRESH view is still accepted (the gate
// must not be so strict that live recording stops working). On a
// separate fixture PDA so it cannot disturb the C4 self-heal setup.
const PDA12B = "C5FixturePDAxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
if (!recordFrozenValue(PDA12B, 18.4, Date.now())) {
  console.error("FAIL: recordFrozenValue rejected a fresh view");
  process.exit(1);
}
if (loadFrozen()[PDA12B].value !== 18.4) {
  console.error("FAIL: fresh-view record did not store the value");
  process.exit(1);
}
console.log("ok: live record from a fresh view accepted");
// C3 — isCloseFresh boundaries (entry recorded N seconds before close).
const closeFreshCases = [
  [30, true, "entry 30s before close is close-fresh"],
  [60, true, "entry exactly 60s before close is close-fresh"],
  [61, false, "entry 61s before close is NOT close-fresh"],
  [90, false, "entry 90s before close is NOT close-fresh"],
  [-30, true, "entry 30s AFTER the close is close-fresh"],
];
for (const [secsBefore, expected, label] of closeFreshCases) {
  const got = isCloseFresh({ value: 1, at: (END_TS - secsBefore) * 1000 }, END_TS);
  if (got !== expected) {
    console.error(`FAIL: ${label}: got ${got}, expected ${expected}`);
    process.exit(1);
  }
  console.log(`ok: ${label}`);
}
// C2 — mergeFrozen: the newest `at` wins per PDA; an older disk entry
// never overwrites; identical maps return the SAME reference (so a
// merge inside a React effect cannot loop); a disk-only PDA is added.
const base = { [PDA12]: { value: 18.4, at: 1000 } };
const mergedNewer = mergeFrozen(base, { [PDA12]: { value: 19.9, at: 2000 } });
if (mergedNewer[PDA12].value !== 19.9) {
  console.error("FAIL: mergeFrozen did not take the newer disk value");
  process.exit(1);
}
const mergedOlder = mergeFrozen(mergedNewer, { [PDA12]: { value: 17.0, at: 500 } });
if (mergedOlder[PDA12].value !== 19.9) {
  console.error("FAIL: mergeFrozen let an older disk value overwrite");
  process.exit(1);
}
if (mergeFrozen(mergedOlder, { [PDA12]: { value: 19.9, at: 2000 } }) !== mergedOlder) {
  console.error("FAIL: mergeFrozen with no differences must return the same reference");
  process.exit(1);
}
const mergedExtra = mergeFrozen(mergedOlder, { OTHERPDA: { value: 1, at: 1 } });
if (!mergedExtra.OTHERPDA || mergedExtra[PDA12].value !== 19.9) {
  console.error("FAIL: mergeFrozen did not add the disk-only PDA");
  process.exit(1);
}
console.log("ok: mergeFrozen (newer wins, older ignored, identical = same ref, disk-only added)");
// C4 — self-heal end-to-end: the stale 18.4 (recorded 120s before the
// close) is repaired by a post-close read at the final 29% (gross
// 19.73 from the §26 fixture); a pre-close view can never heal it, and
// a second post-close call is a no-op once the entry is close-fresh.
if (recordCloseValue(PDA12, 19.9, END_TS, (END_TS - 10) * 1000)) {
  console.error("FAIL: recordCloseValue accepted a PRE-close view");
  process.exit(1);
}
if (loadFrozen()[PDA12].value !== 18.4) {
  console.error("FAIL: pre-close self-heal attempt changed the value");
  process.exit(1);
}
console.log("ok: pre-close view cannot self-heal (18.4 kept)");
if (!recordCloseValue(PDA12, 19.73, END_TS, (END_TS + 30) * 1000)) {
  console.error("FAIL: recordCloseValue did not repair the stale freeze");
  process.exit(1);
}
approx(loadFrozen()[PDA12].value, 19.73, 0.05, "stale 18.4 self-healed to the true close gross 19.73");
if (recordCloseValue(PDA12, 19.9, END_TS, (END_TS + 60) * 1000)) {
  console.error("FAIL: second post-close self-heal should be a no-op");
  process.exit(1);
}
console.log("ok: second post-close self-heal is a no-op (entry already close-fresh)");
console.log("FROZEN-REGRESSION PASS (§25 + §26 + §28)");
