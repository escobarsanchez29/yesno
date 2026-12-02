// §30 regression test — the "Last round" card lag + in-tick poll retries.
// Run: node scripts/test-last-round-30.cjs
//
// What it proves (no network needed — pure logic):
//  1. selectLastRound (lib/useBtcRound.ts): the card shows the most
//     recently ENDED round, INCLUDING the current round itself once it
//     has ended. §29: round 16 resolved on-chain at 09:27:36 WITA but
//     the card still showed round 15 at 09:27:44 and only switched at
//     09:28:52 — because the Worker `current` flips only after the
//     cron settles + creates + publishes the next round. With the
//     current round itself as a candidate, the card shows round 16
//     the moment its close has passed, and its on-chain view (already
//     in the page's batched read) supplies the winner on the same tick
//     /positions shows it.
//  2. attemptWithRetries (lib/usePolling.ts): a tick gets 3 attempts
//     before it counts as failed. §29: the market page's stamp sat
//     09:21:51 → 09:23:57 (8 consecutive failed ticks) while
//     /positions' own requests succeeded in the same storm — each
//     attempt is an independent ticket against the shared-IP throttle.
const { execSync } = require("child_process");

execSync(
  "npx esbuild lib/useBtcRound.ts --bundle --platform=node --format=cjs --outfile=/tmp/ubr30.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/usePolling.ts --bundle --platform=node --format=cjs --outfile=/tmp/up30.cjs --log-level=error",
  { stdio: "inherit" },
);
const { selectLastRound } = require("/tmp/ubr30.cjs");
const { attemptWithRetries } = require("/tmp/up30.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

function round(n, endsAt, extra = {}) {
  return {
    round: n,
    marketId: 1000 + n,
    pda: `PDA${n}`,
    startPrice: 59703,
    startsAt: endsAt - 900,
    endsAt,
    createSig: `sig${n}`,
    ...extra,
  };
}

async function main() {
  console.log("1. selectLastRound — the §29 round-16 case, real timestamps");
  {
    // Round 16 closed 09:24:27 WITA (= 01:24:27 UTC, epoch 1796174667);
    // the resolve was visible in /positions ~09:27:36 (epoch 1796174856)
    // but the card still showed round 15 at 09:27:44 and only switched
    // at 09:28:52 (epoch 1796174932).
    const r16 = round(16, 1796174667);
    const r15 = round(15, 1796173767, { winner: "yes", endPrice: 59703, resolved: true });
    const got = selectLastRound(r16, [r15], 1796174856);
    check("ended current round 16 is the last round (not 15)", got !== null && got.round === 16, `got ${got && got.round}`);
    // And at the moment the card actually switched (09:28:52), the
    // answer is still 16 — the fix moves the switch ~76s earlier.
    const got2 = selectLastRound(r16, [r15], 1796174932);
    check("still round 16 at 09:28:52", got2 !== null && got2.round === 16, `got ${got2 && got2.round}`);
  }

  console.log("2. selectLastRound — live round still shows the previous one");
  {
    const r16 = round(16, 1796175567); // ends 09:39:27, still live
    const r15 = round(15, 1796174667, { winner: "no", endPrice: 59679, resolved: true });
    const got = selectLastRound(r16, [r15], 1796174856);
    check("live round 16 -> last round is 15", got !== null && got.round === 15, `got ${got && got.round}`);
  }

  console.log("3. selectLastRound — next round published, ended round stays");
  {
    const r17 = round(17, 1796176467); // live
    const r16 = round(16, 1796174667, { winner: "no", endPrice: 59679, resolved: true });
    const r15 = round(15, 1796173767, { winner: "yes", endPrice: 59703, resolved: true });
    const got = selectLastRound(r17, [r16, r15], 1796175600);
    check("round 17 live -> last round is 16", got !== null && got.round === 16, `got ${got && got.round}`);
  }

  console.log("4. selectLastRound — edge cases");
  {
    check("no round + history -> newest ended entry", (() => {
      const got = selectLastRound(null, [round(15, 1796174667)], 1796174856);
      return got !== null && got.round === 15;
    })());
    check("live round + empty history -> null", selectLastRound(round(16, 1796175567), [], 1796174856) === null);
    check("round with endsAt 0 falls back to history", (() => {
      const r = round(16, 0);
      const got = selectLastRound(r, [round(15, 1796174667)], 1796174856);
      return got !== null && got.round === 15;
    })());
    check("history entry not yet ended is skipped", (() => {
      const got = selectLastRound(null, [round(15, 1796175567)], 1796174856);
      return got === null;
    })());
    check("ended round exactly at now counts as ended", (() => {
      const got = selectLastRound(round(16, 1796174856), [], 1796174856);
      return got !== null && got.round === 16;
    })());
  }

  console.log("5. attemptWithRetries — flaky loader (the §29 storm shape)");
  {
    let attempts = 0;
    const loader = async () => {
      attempts++;
      if (attempts < 3) throw new Error("429");
    };
    const ok = await attemptWithRetries(loader, 3, 10);
    check("fails twice then succeeds -> true", ok === true, `got ${ok}`);
    check("took 3 attempts", attempts === 3, `got ${attempts}`);
  }

  console.log("6. attemptWithRetries — loader that never succeeds");
  {
    let attempts = 0;
    const loader = async () => { attempts++; throw new Error("429"); };
    const ok = await attemptWithRetries(loader, 3, 10);
    check("always failing -> false", ok === false, `got ${ok}`);
    check("stops after 3 attempts (does not hammer)", attempts === 3, `got ${attempts}`);
  }

  console.log("7. attemptWithRetries — happy path + gaps + early stops");
  {
    let attempts = 0;
    const ok = await attemptWithRetries(async () => { attempts++; }, 3, 10);
    check("first-try success -> true, 1 attempt", ok === true && attempts === 1, `ok=${ok} attempts=${attempts}`);
  }
  {
    let attempts = 0;
    const t0 = Date.now();
    await attemptWithRetries(async () => { attempts++; throw new Error("429"); }, 3, 50);
    const dt = Date.now() - t0;
    check("gaps respected (2 x 50ms)", dt >= 100, `only ${dt}ms`);
    check("3 attempts made", attempts === 3, `got ${attempts}`);
  }
  {
    let attempts = 0;
    let stopped = false;
    const ok = await attemptWithRetries(
      async () => { attempts++; stopped = true; throw new Error("429"); },
      3, 10, () => stopped,
    );
    check("stops as soon as the hook is stopped", ok === false && attempts === 1, `ok=${ok} attempts=${attempts}`);
  }
  {
    let attempts = 0;
    const ok = await attemptWithRetries(
      async () => { attempts++; throw new Error("429"); },
      3, 10, () => false, () => true,
    );
    check("stops retrying while the tab is hidden", ok === false && attempts === 1, `ok=${ok} attempts=${attempts}`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
