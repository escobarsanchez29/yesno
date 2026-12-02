// §31 regression test — the /positions resolved-state flicker.
// Run: node scripts/test-resolved-latch-31.cjs
//
// What it proves (no network needed — pure logic):
//  1. resolvedLatch (lib/resolvedLatch.ts): once a market's on-chain
//     account has been observed resolved with a winner, the latch
//     preserves it — a later unresolved view (slow tick landing late,
//     lagging RPC node, missing view after the row id flips at
//     rollover, or a fresh load before the first poll) can never flip
//     the display back to "awaiting resolution". The latch never
//     invents a resolution for a market that was never observed
//     resolved. It is keyed by market PDA, not row id (§25), and it
//     persists across a reload (localStorage).
//  2. createSeqGuard (lib/useSeqGuard.ts): an older tick's response is
//     recognised as stale once a newer tick has started — the §30
//     flicker replay (round 17: resolved 09:44:20 → awaiting ~09:45
//     → resolved 09:45:42) cannot happen through the guarded path.
const { execSync } = require("child_process");

execSync(
  "npx esbuild lib/resolvedLatch.ts --bundle --platform=node --format=cjs --outfile=/tmp/rl31.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/useSeqGuard.ts --bundle --platform=node --format=cjs --outfile=/tmp/sg31.cjs --log-level=error",
  { stdio: "inherit" },
);
const latch = require("/tmp/rl31.cjs");
const { createSeqGuard } = require("/tmp/sg31.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

const PDA17 = "FsecDeBN1PwuGeAcRDFw73wDNHk4zxXU88kKgnmWRczq"; // round 17
const PDA18 = "2fjctteu2ewSZqCfVCQuLsTrscH9wggksu8JwGxfRHed"; // round 18
const PDA_NEVER = "11111111111111111111111111111111";

console.log("== resolvedLatch basics ==");
check("unknown PDA latches nothing", latch.getLatchedWinner(PDA_NEVER) === null);
check("record YES returns true (changed)", latch.recordResolved(PDA17, "yes") === true);
check("latched winner is YES", latch.getLatchedWinner(PDA17) === "yes");
check("recording the same winner again is a no-op", latch.recordResolved(PDA17, "yes") === false);
check("empty PDA is refused", latch.recordResolved("", "yes") === false);
check("null winner is refused", latch.recordResolved(PDA18, null) === false);
check("bogus winner is refused", latch.recordResolved(PDA18, "maybe") === false);
check("refused records latch nothing", latch.getLatchedWinner(PDA18) === null);

console.log("== effectiveOutcome ==");
let out = latch.effectiveOutcome(false, null, PDA17);
check("latched win stands in for a regressed view", out.resolved === true && out.winner === "yes");
out = latch.effectiveOutcome(false, null, PDA_NEVER);
check("latch never invents a resolution", out.resolved === false && out.winner === null);
out = latch.effectiveOutcome(true, "no", PDA17);
check("a live resolved view wins over the latch", out.resolved === true && out.winner === "no");
out = latch.effectiveOutcome(true, null, PDA_NEVER);
check("resolved view with no winner still counts as resolved", out.resolved === true && out.winner === null);
out = latch.effectiveOutcome(false, null, "");
check("empty PDA never resolves", out.resolved === false && out.winner === null);

console.log("== §30 flicker replay (round 17, real timestamps) ==");
// 09:44:20 — /positions tick returns the resolved view; the page latches it.
// (The latch was already recorded above; this replays the display side.)
out = latch.effectiveOutcome(true, "yes", PDA17);
check("09:44:20 tick shows the win", out.resolved === true && out.winner === "yes");
// ~09:45 — a later tick returns the PRE-resolution view (slow tick landing
// late, or a lagging node). Before §31 the row flipped to "awaiting".
out = latch.effectiveOutcome(false, null, PDA17);
check("~09:45 regressed view still shows the win", out.resolved === true && out.winner === "yes");
// Fresh load / reload before the first views poll: no view at all, but
// the latch (persisted) is already there.
out = latch.effectiveOutcome(false, null, PDA17);
check("fresh load shows the win before any poll lands", out.resolved === true && out.winner === "yes");
// Rollover: the row id flips to btc-updown-15m#17 and the view map has no
// entry for the new id yet — the latch is keyed by PDA, not row id, so
// the outcome is identical (same call, PDA-keyed).
out = latch.effectiveOutcome(false, null, PDA17);
check("row-id flip does not drop the win (PDA-keyed)", out.resolved === true && out.winner === "yes");
// The losing side: a resolved NO win latches as a loss for a YES holder.
// (Display uses winningBalance = 0 → "lost"; the latch only fixes the
// resolved flag + winner, the pages compute won/lost from shares.)
latch.recordResolved(PDA18, "no");
out = latch.effectiveOutcome(false, null, PDA18);
check("latched NO win survives a regressed view", out.resolved === true && out.winner === "no");

console.log("== createSeqGuard ==");
const g = createSeqGuard();
const s1 = g.begin();
const s2 = g.begin();
check("seq ids increase", s1 === 1 && s2 === 2);
check("older seq is stale once a newer tick began", g.isCurrent(s1) === false);
check("newest seq is current", g.isCurrent(s2) === true);
const s3 = g.begin();
check("third begin invalidates the second", g.isCurrent(s2) === false && g.isCurrent(s3) === true);
check("unknown seq is not current", g.isCurrent(99) === false);
// Two overlapping loads, arrival order reversed (the flicker mechanism):
// tick A (issued first, slow) lands AFTER tick B (issued second, fast).
const g2 = createSeqGuard();
const a = g2.begin(); // tick A starts
const b = g2.begin(); // tick B starts (focus refresh while A in flight)
// Tick B's response lands first and is applied:
check("B applies while current", g2.isCurrent(b) === true);
// Tick A's slow response lands afterwards:
check("A is ignored when it lands late", g2.isCurrent(a) === false);
// Fresh guard, single tick, normal path:
const g3 = createSeqGuard();
const only = g3.begin();
check("single tick applies", g3.isCurrent(only) === true);

console.log("== latch persistence across a reload (localStorage shim) ==");
// A fresh module instance must reload the latch from storage — this is
// what makes a reloaded page show the win from its first render.
const store = {};
global.window = {
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
};
delete require.cache[require.resolve("/tmp/rl31.cjs")];
const latch2 = require("/tmp/rl31.cjs");
const PDA_PERSIST = "HBd6YQGutegAXSTT4ytw133LTdvNKNaPoJf4Pkrt9Qh2"; // round 16
check("fresh instance starts empty", latch2.getLatchedWinner(PDA_PERSIST) === null);
check("record writes through to storage", latch2.recordResolved(PDA_PERSIST, "no") === true);
check("storage holds the entry", JSON.parse(store["yesno-resolved-v1"])[PDA_PERSIST].winner === "no");
delete require.cache[require.resolve("/tmp/rl31.cjs")];
const latch3 = require("/tmp/rl31.cjs");
check(
  "reloaded instance restores the win from storage",
  latch3.getLatchedWinner(PDA_PERSIST) === "no",
);
const outP = latch3.effectiveOutcome(false, null, PDA_PERSIST);
check("reloaded page derives resolved from the latch", outP.resolved === true && outP.winner === "no");
delete global.window;

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
