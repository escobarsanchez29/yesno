// §37 regression test — round-page timing: first-load placeholder,
// rollover lag, and the frozen price feed.
// Run: node scripts/test-round-37.cjs
//
// What it proves (no network needed — pure logic + source shape):
//  1. resolveRoundPageState (lib/roundExpired.ts): the "being created"
//     gap state renders ONLY when the Worker answered (freshly) that
//     there is no current round. A live round is "live" even while the
//     first fetch is still running; a first fetch in flight, a failed
//     first fetch, or a stale last answer are all "checking" — the
//     §36 click-test's ~20s of wrong "being created" on a LIVE round.
//  2. nextRoundPollDelay (lib/useBtcRound.ts): the round hook re-fetches
//     every 3s while there is no live round to show (no round, or the
//     known round has ended) and every 15s while a round is live — the
//     §36 click-test's 1–2 min rollover lag, when the page sat on the
//     ended round while the home strip already showed the new one.
//     Plus deriveRoundExpiry/selectLastRound for the flip itself: the
//     new round is tradable as soon as the Worker serves it, and the
//     last-round card keeps showing the round that just ended.
//  3. The genuine gap renders the DESIGNED state: no current round +
//     a last round in history -> gap state, last-round card present,
//     "being created" message present (the §36 click-test NEVER saw
//     this state, because the Worker keeps serving the ended round as
//     `current` until the cron publishes the replacement — so the gap
//     also renders via the ended-round `roundGap` card in MarketClient,
//     checked here in source).
//  4. The poll loop self-heals (lib/usePolling.ts): withTimeout caps a
//     hung read; attemptWithRetries survives repeated failures and
//     recovers on the next success; nextPollDelay caps the backoff at
//     one poll interval and resets it on success — the §36 click-test's
//     ~9 min price freeze ("Live · updated 21:24:45" until 21:33:59),
//     when one hung RPC read killed the loop because web3.js has no
//     request timeout and the tick had no ceiling.
//  5. No "trading is closed" for a live round in any of these states.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

execSync(
  "npx esbuild lib/roundExpired.ts --bundle --platform=node --format=cjs --outfile=/tmp/re37.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/useBtcRound.ts --bundle --platform=node --format=cjs --outfile=/tmp/ubr37.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/usePolling.ts --bundle --platform=node --format=cjs --outfile=/tmp/up37.cjs --log-level=error",
  { stdio: "inherit" },
);
const {
  deriveRoundExpiry,
  resolveRoundPageState,
  ROUND_DATA_STALE_MS,
  ROUND_FAST_POLL_MS,
} = require("/tmp/re37.cjs");
const { selectLastRound, nextRoundPollDelay } = require("/tmp/ubr37.cjs");
const {
  attemptWithRetries,
  nextPollDelay,
  withTimeout,
  TICK_ATTEMPT_TIMEOUT_MS,
} = require("/tmp/up37.cjs");

const SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "market", "[id]", "MarketClient.tsx"),
  "utf8",
);

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fixed clock: 3 Dec 2026 ~20:51 WITA, round 136 live
// (endsAt 1796302649), round 135 ended 1796301569.
const NOW_MS = 1796302285 * 1000;
const NOW_SEC = 1796302285;
const LIVE_ENDS_AT = 1796302649; // round 136, ends in ~6 min
const ENDED_ENDS_AT = 1796301569; // round 135, ended ~12 min ago
// Rollover clock: round 137 ended 1796303754 (21:15:54 WITA, §36.4),
// round 138 live right after, ending 1796304654.
const ROLL_MS = 1796303800 * 1000;
const ROLL_SEC = 1796303800;
const R137_ENDS_AT = 1796303754;
const R138_ENDS_AT = 1796304654;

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

async function main() {
  console.log("1. First load with a live round -> ticket state, never 'being created'");
  {
    check(
      "live round + first fetch still running -> live (ticket), not gap",
      resolveRoundPageState({ hasRound: true, loading: true, lastUpdatedMs: null, nowMs: NOW_MS }) === "live",
    );
    check(
      "live round + never fetched successfully -> live",
      resolveRoundPageState({ hasRound: true, loading: false, lastUpdatedMs: null, nowMs: NOW_MS }) === "live",
    );
    check(
      "no round + first fetch still running -> checking, not gap",
      resolveRoundPageState({ hasRound: false, loading: true, lastUpdatedMs: null, nowMs: NOW_MS }) === "checking",
    );
    check(
      "no round + first fetch FAILED (never answered) -> checking, not gap",
      resolveRoundPageState({ hasRound: false, loading: false, lastUpdatedMs: null, nowMs: NOW_MS }) === "checking",
    );
    check(
      "live round is tradable by the expiry rule too",
      expiry({ hasLiveView: true, viewExpired: false }) === "tradable",
    );
    check(
      "fast poll interval is 3s",
      ROUND_FAST_POLL_MS === 3_000,
    );
    check(
      "no bare `if (isRound && !round)` early return left in MarketClient",
      !SRC.includes("if (isRound && !round) {"),
    );
    check(
      "early return is gated on roundPageState checking/gap",
      SRC.includes('roundPageState === "checking"') && SRC.includes('roundPageState === "gap"'),
    );
  }

  console.log("2. Rollover: stale ended-round record + Worker serving a new round -> flips fast");
  {
    const r137 = round(137, R137_ENDS_AT, { winner: "no", endPrice: 51895, resolved: true });
    const r138 = round(138, R138_ENDS_AT);
    check(
      "known round has ended -> re-fetch in 3s (rollover watch)",
      nextRoundPollDelay({ round: r137, pollMs: 15_000, nowMs: ROLL_MS }) === 3_000,
    );
    check(
      "known round ended exactly at now -> re-fetch in 3s (boundary)",
      nextRoundPollDelay({ round: r137, pollMs: 15_000, nowMs: R137_ENDS_AT * 1000 }) === 3_000,
    );
    check(
      "no round known -> re-fetch in 3s (first load / gap)",
      nextRoundPollDelay({ round: null, pollMs: 15_000, nowMs: ROLL_MS }) === 3_000,
    );
    check(
      "live round -> normal 15s heartbeat (no hammering)",
      nextRoundPollDelay({ round: r138, pollMs: 15_000, nowMs: ROLL_MS }) === 15_000,
    );
    check(
      "live round ending in 1s -> still 15s (not ended yet)",
      nextRoundPollDelay({ round: r138, pollMs: 15_000, nowMs: (R138_ENDS_AT - 1) * 1000 }) === 15_000,
    );
    check(
      "new round served, no view yet -> tradable (the flip)",
      deriveRoundExpiry({
        resolved: false, hasLiveView: false, viewExpired: false,
        roundFresh: true, endsAtSec: R138_ENDS_AT, nowMs: ROLL_MS,
      }) === "tradable",
    );
    check(
      "new round served, live view not expired -> tradable",
      deriveRoundExpiry({
        resolved: false, hasLiveView: true, viewExpired: false,
        roundFresh: true, endsAtSec: R138_ENDS_AT, nowMs: ROLL_MS,
      }) === "tradable",
    );
    check(
      "last-round card still shows ended 137 while 138 trades",
      (() => {
        const g = selectLastRound(r138, [r137], ROLL_SEC);
        return g !== null && g.round === 137;
      })(),
    );
    // §39 — the re-poll now passes the fast first-read plan
    // (FIRST_READ_*, lib/usePolling.ts): the §38 click-test showed
    // the new round's first price taking ~1 min to land because the
    // rollover tick was the normal 3 × 20s plan. The behaviour this
    // check pins — reset the view + re-poll the moment the pda
    // changes — is unchanged; only the attempt plan changed, so the
    // check now asserts the fast-plan call instead of the bare one.
    check(
      "page resets view + re-polls the moment the round pda changes",
      SRC.includes("if (pda) void pollRefresh({") &&
        SRC.includes("timeoutMs: FIRST_READ_ATTEMPT_TIMEOUT_MS") &&
        SRC.includes("attempts: FIRST_READ_ATTEMPTS") &&
        SRC.includes("gapMs: FIRST_READ_RETRY_GAP_MS"),
    );
  }

  console.log("3. Genuine gap (no current round, last round in history) -> designed gap state");
  {
    const r135 = round(135, ENDED_ENDS_AT, { winner: "no", endPrice: 51895, resolved: true });
    check(
      "Worker answered (fresh) with no round -> gap",
      resolveRoundPageState({ hasRound: false, loading: false, lastUpdatedMs: NOW_MS, nowMs: NOW_MS }) === "gap",
    );
    check(
      "Worker answer 31s old -> checking, not gap (knowledge expired)",
      resolveRoundPageState({ hasRound: false, loading: false, lastUpdatedMs: NOW_MS - 31_000, nowMs: NOW_MS }) === "checking",
    );
    check(
      "stale threshold is 30s",
      ROUND_DATA_STALE_MS === 30_000,
    );
    check(
      "no round + ended 135 in history -> last-round card shows 135",
      (() => {
        const g = selectLastRound(null, [r135], NOW_SEC);
        return g !== null && g.round === 135;
      })(),
    );
    const gapIdx = SRC.indexOf('roundPageState === "gap"');
    const gapBlock = SRC.slice(gapIdx, gapIdx + 1200);
    check(
      "gap early return renders the last-round card",
      gapBlock.includes("LastRoundCard"),
    );
    check(
      "gap early return renders the 'being created' message",
      gapBlock.includes("being created"),
    );
    check(
      "main render always shows the last-round card for rounds",
      SRC.includes("{isRound && <LastRoundCard"),
    );
    check(
      "ended-round gap card exists ('The next round is being created')",
      SRC.includes("The next round is being created"),
    );
    const gapCardIdx = SRC.indexOf("The next round is being created");
    const gapCard = SRC.slice(gapCardIdx, gapCardIdx + 350);
    check(
      "ended-round gap card names the ended round + auto-switch",
      gapCard.includes("Round #{") && gapCard.includes("switch to it automatically"),
    );
  }

  console.log("4. Poll loop survives repeated failures, then recovers; timestamp advances");
  {
    check("per-attempt timeout ceiling is 20s", TICK_ATTEMPT_TIMEOUT_MS === 20_000);
    check(
      "withTimeout resolves a slow-but-alive load",
      (await withTimeout(sleep(20).then(() => "ok"), 500)) === "ok",
    );
    {
      const t0 = Date.now();
      let rejected = false;
      try {
        await withTimeout(new Promise(() => {}), 50);
      } catch (e) {
        rejected = true;
      }
      const elapsed = Date.now() - t0;
      check("withTimeout rejects a hung load promptly", rejected && elapsed < 500, `elapsed ${elapsed}ms`);
    }
    {
      // A load that hangs forever on every attempt: the tick must
      // return false in ~3x timeout + gaps, NOT hang forever (the
      // §36 freeze: the loop died because the tick never returned).
      let calls = 0;
      const hang = async () => {
        calls += 1;
        await new Promise(() => {});
      };
      const t0 = Date.now();
      const ok = await Promise.race([
        attemptWithRetries(hang, 3, 10, () => false, () => false, 100),
        sleep(5000).then(() => "GUARD"),
      ]);
      const elapsed = Date.now() - t0;
      check(
        "hung load on all attempts -> tick fails fast, loop survives",
        ok === false && calls === 3 && elapsed < 2000,
        `ok=${ok} calls=${calls} elapsed=${elapsed}ms`,
      );
    }
    {
      let calls = 0;
      const flaky = async () => {
        calls += 1;
        if (calls < 3) throw new Error("429");
      };
      const ok = await attemptWithRetries(flaky, 3, 10, () => false, () => false, 1000);
      check("load failing twice then succeeding -> tick succeeds", ok === true && calls === 3, `calls=${calls}`);
    }
    {
      let calls = 0;
      const alwaysFail = async () => {
        calls += 1;
        throw new Error("429");
      };
      const ok = await attemptWithRetries(alwaysFail, 3, 10, () => false, () => false, 1000);
      check("load always failing -> tick fails after 3 attempts (one failure)", ok === false && calls === 3, `calls=${calls}`);
    }
    check("success restarts the normal interval (backoff resets)", nextPollDelay({ ok: true, failures: 0, awaiting: false, intervalMs: 15_000 }) === 15_000);
    check("first failure retries fast (3s)", nextPollDelay({ ok: false, failures: 1, awaiting: false, intervalMs: 15_000 }) === 3_000);
    check(
      "backoff capped at one poll interval, not 2^failures",
      nextPollDelay({ ok: false, failures: 5, awaiting: false, intervalMs: 15_000 }) === 15_000 &&
        nextPollDelay({ ok: false, failures: 20, awaiting: false, intervalMs: 15_000 }) === 15_000,
    );
    check("awaiting a resolution: failures 2-8 keep retrying in 3s", nextPollDelay({ ok: false, failures: 5, awaiting: true, intervalMs: 15_000 }) === 3_000);
    check(
      "awaiting a resolution: backoff capped at 10s after 8 failures",
      nextPollDelay({ ok: false, failures: 9, awaiting: true, intervalMs: 15_000 }) === 10_000 &&
        nextPollDelay({ ok: false, failures: 50, awaiting: true, intervalMs: 15_000 }) === 10_000,
    );
    {
      // Model of the hook's stamp rule (`if (ok) setLastUpdated(new
      // Date())` in usePolling.tick): failed ticks must not stamp,
      // the recovery tick must stamp with a later time.
      let stamp = null;
      const failLoad = async () => { throw new Error("429"); };
      const okLoad = async () => {};
      for (let t = 0; t < 2; t++) {
        const ok = await attemptWithRetries(failLoad, 3, 10, () => false, () => false, 200);
        if (ok) stamp = Date.now();
      }
      check("repeated failed ticks do not advance the freshness stamp", stamp === null);
      const before = Date.now();
      const ok3 = await attemptWithRetries(okLoad, 3, 10, () => false, () => false, 200);
      if (ok3) stamp = Date.now();
      check(
        "recovery tick succeeds and the freshness stamp advances",
        ok3 === true && stamp !== null && stamp >= before,
      );
    }
  }

  console.log("5. No 'trading is closed' for a live round in any of these states");
  {
    check("live round, fresh record + live view -> tradable", expiry({ hasLiveView: true, viewExpired: false }) === "tradable");
    check("live round, stale record + live view -> tradable", expiry({ hasLiveView: true, viewExpired: false, roundFresh: false, endsAtSec: ENDED_ENDS_AT }) === "tradable");
    check("live round, fresh record, no view yet -> tradable", expiry({ hasLiveView: false, roundFresh: true, endsAtSec: LIVE_ENDS_AT }) === "tradable");
    check(
      "live round resolves to page state 'live' AND expiry 'tradable' (ticket shows)",
      resolveRoundPageState({ hasRound: true, loading: false, lastUpdatedMs: NOW_MS, nowMs: NOW_MS }) === "live" &&
        expiry({ hasLiveView: true, viewExpired: false }) === "tradable",
    );
    // Count UI strings only: strip block comments ({/* */}) and drop
    // //-comment lines first — the file's own §36/§37 comments mention
    // "Trading closed" when describing the bug, and those are not UI.
    const codeLines = SRC.replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"));
    const codeOnly = codeLines.join("\n");
    const tradingClosed = (codeOnly.match(/Trading is closed/g) || []).length;
    const tradingClosedLower = (codeOnly.match(/trading is closed/g) || []).length;
    check(
      "'Trading is closed' appears exactly once (non-round ended card only)",
      tradingClosed === 1,
      `found ${tradingClosed}`,
    );
    check(
      "'trading is closed' (footer) appears exactly once (non-round path only)",
      tradingClosedLower === 1,
      `found ${tradingClosedLower}`,
    );
    const gapIdx = SRC.indexOf("The next one is being created");
    const gapWindow = SRC.slice(gapIdx - 600, gapIdx + 250);
    check(
      "gap early return has no 'trading is closed' anywhere near it",
      !/trading is closed/i.test(gapWindow),
    );
    const cardIdx = SRC.indexOf("The next round is being created");
    const cardWindow = SRC.slice(cardIdx, cardIdx + 220);
    check(
      "ended-round gap card has no 'trading is closed' in it",
      !/trading is closed/i.test(cardWindow),
    );
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("TEST CRASHED:", (e && e.stack) || e);
  process.exit(1);
});
