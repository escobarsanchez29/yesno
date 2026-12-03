// §36 regression test — the stale-round "Trading closed" P0 bug.
// Run: node scripts/test-round-36.cjs
//
// What it proves (no network needed — pure logic):
//  1. isRoundDataStale (lib/roundExpired.ts): a round record is fresh
//     for 30s after a successful Worker fetch, stale after that; a
//     record that was never fetched is "loading", not stale.
//  2. deriveRoundExpiry (lib/roundExpired.ts): the round page's new
//     expired rule —
//       - fresh round + live view -> tradable;
//       - THE P0 CASE: stale round record whose endsAt has passed +
//         live view that says NOT expired -> tradable (the old rule
//         trusted the stale endsAt and closed live round 135 for
//         12 minutes while the home strip showed it live);
//       - stale round + no live view -> "loading", NEVER closed;
//       - ended round + resolved view -> closed (and claimable: the
//         resolved flag is what the claim path reads);
//       - fresh round + no view + endsAt passed -> closed (the §28
//         clock rule still applies when the record IS fresh).
//  3. selectLastRound (lib/useBtcRound.ts): no round served + recent
//     history -> the last-round card still has a round to show, so
//     the `isRound && !round` page never looks dead between rounds.
const { execSync } = require("child_process");

execSync(
  "npx esbuild lib/roundExpired.ts --bundle --platform=node --format=cjs --outfile=/tmp/re36.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/useBtcRound.ts --bundle --platform=node --format=cjs --outfile=/tmp/ubr36.cjs --log-level=error",
  { stdio: "inherit" },
);
const {
  deriveRoundExpiry,
  isRoundDataStale,
  ROUND_DATA_STALE_MS,
} = require("/tmp/re36.cjs");
const { selectLastRound } = require("/tmp/ubr36.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

// Fixed clock: 3 Dec 2026 ~20:51 WITA, round 136 live
// (endsAt 1796302649), round 135 ended 1796301569.
const NOW_MS = 1796302285 * 1000;
const NOW_SEC = 1796302285;
const LIVE_ENDS_AT = 1796302649; // round 136, ends in ~6 min
const ENDED_ENDS_AT = 1796301569; // round 135, ended ~12 min ago

function expiry(overrides) {
  return deriveRoundExpiry({
    resolved: false,
    hasLiveView: false,
    viewExpired: false,
    roundFresh: true,
    endsAtSec: LIVE_ENDS_AT,
    nowMs: NOW_MS,
    ...overrides,
  });
}

console.log("1. isRoundDataStale — the 30s freshness line");
{
  check("never fetched (null) is not stale — it is loading", isRoundDataStale(null, NOW_MS) === false);
  check("fetched just now is fresh", isRoundDataStale(NOW_MS, NOW_MS) === false);
  check("fetched 29s ago is fresh", isRoundDataStale(NOW_MS - 29_000, NOW_MS) === false);
  check("fetched 31s ago is stale", isRoundDataStale(NOW_MS - 31_000, NOW_MS) === true);
  check("fetched 12 min ago is stale (the P0 freeze length)", isRoundDataStale(NOW_MS - 12 * 60_000, NOW_MS) === true);
  check("threshold is 30s", ROUND_DATA_STALE_MS === 30_000);
}

console.log("2. deriveRoundExpiry — fresh round + live view -> tradable");
{
  const s = expiry({ hasLiveView: true, viewExpired: false });
  check("fresh round, live view, endsAt in future -> tradable", s === "tradable", `got ${s}`);
}

console.log("3. deriveRoundExpiry — THE P0 CASE: stale record must not close a live round");
{
  // Round 135's record (endsAt passed) stuck in state while round 136
  // is live; the live on-chain view for the CURRENT pda says not
  // expired. The old rule (clock vs stale endsAt) closed it.
  const s = expiry({
    hasLiveView: true,
    viewExpired: false,
    roundFresh: false,
    endsAtSec: ENDED_ENDS_AT,
  });
  check("stale record + live view not expired -> tradable, NOT closed", s === "tradable", `got ${s}`);
  const s2 = expiry({
    hasLiveView: true,
    viewExpired: true,
    roundFresh: false,
    endsAtSec: ENDED_ENDS_AT,
  });
  check("stale record + live view expired -> closed (the view decides)", s2 === "closed", `got ${s2}`);
}

console.log("4. deriveRoundExpiry — stale round + no view -> loading, never closed");
{
  const s = expiry({ hasLiveView: false, roundFresh: false, endsAtSec: ENDED_ENDS_AT });
  check("stale record, no view, endsAt passed -> loading", s === "loading", `got ${s}`);
  const s2 = expiry({ hasLiveView: false, roundFresh: false, endsAtSec: LIVE_ENDS_AT });
  check("stale record, no view, endsAt in future -> loading", s2 === "loading", `got ${s2}`);
  const s3 = expiry({ hasLiveView: false, roundFresh: false, endsAtSec: 0 });
  check("stale record, no view, no endsAt -> loading", s3 === "loading", `got ${s3}`);
}

console.log("5. deriveRoundExpiry — fresh record still closes by the clock (§28 kept)");
{
  const s = expiry({ hasLiveView: false, roundFresh: true, endsAtSec: ENDED_ENDS_AT });
  check("fresh record, no view, endsAt passed -> closed", s === "closed", `got ${s}`);
  const s2 = expiry({ hasLiveView: true, viewExpired: false, roundFresh: true, endsAtSec: ENDED_ENDS_AT });
  check("fresh record, live view, endsAt passed -> closed", s2 === "closed", `got ${s2}`);
  const s3 = expiry({ hasLiveView: false, roundFresh: true, endsAtSec: LIVE_ENDS_AT });
  check("fresh record, no view, endsAt in future -> tradable", s3 === "tradable", `got ${s3}`);
}

console.log("6. deriveRoundExpiry — resolved always wins -> closed + claimable");
{
  const s = expiry({ resolved: true, hasLiveView: true, viewExpired: false, roundFresh: false, endsAtSec: LIVE_ENDS_AT });
  check("resolved + live view not expired -> closed", s === "closed", `got ${s}`);
  const s2 = expiry({ resolved: true, hasLiveView: false, roundFresh: false, endsAtSec: 0 });
  check("resolved + stale + no view -> closed (resolved is permanent)", s2 === "closed", `got ${s2}`);
}

function round(n, endsAt, extra = {}) {
  return {
    round: n,
    marketId: 1000 + n,
    pda: `PDA${n}`,
    startPrice: 51895,
    startsAt: endsAt - 900,
    endsAt,
    createSig: `sig${n}`,
    ...extra,
  };
}

console.log("7. selectLastRound — no round + recent history -> last-round card present");
{
  const r135 = round(135, ENDED_ENDS_AT, { winner: "no", endPrice: 51895, resolved: true });
  const got = selectLastRound(null, [r135], NOW_SEC);
  check("no round + ended round 135 in history -> card shows 135", got !== null && got.round === 135, `got ${got && got.round}`);
  check("no round + empty history -> null (nothing to show)", selectLastRound(null, [], NOW_SEC) === null);
  check("no round + only unended history -> null", selectLastRound(null, [round(136, LIVE_ENDS_AT)], NOW_SEC) === null);
  const r136 = round(136, LIVE_ENDS_AT);
  check("live round 136 + ended 135 -> card still shows 135", (() => {
    const g = selectLastRound(r136, [r135], NOW_SEC);
    return g !== null && g.round === 135;
  })());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
