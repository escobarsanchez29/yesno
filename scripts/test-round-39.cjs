// §39 regression test — background poll on /positions must never wipe
// loaded state, and the new round's first price must land within seconds.
// Run: node scripts/test-round-39.cjs
//
// What it proves (no network needed — pure logic + source shape):
//  1. /positions poll load no longer awaits the positions read: the §38
//     click-test froze the /positions stamp ~5 min (00:10:03 → 00:15:04)
//     even though the market reads were succeeding, because each tick
//     awaited loadPositions() inside the same 20s-ceiling attempt —
//     one hung positions read vetoed the whole tick (the §38 veto
//     pattern, fixed on the round page in §38 and now here too, the
//     same way as home's `void loadPicks()`). The market read alone
//     decides the tick; the positions ride detached with their own
//     20s ceiling and a sequence guard.
//  2. A failed positions REFRESH never wipes rows already loaded: the
//     §38 click-test showed a failed background refresh replacing the
//     whole positions list with "Couldn't load your positions" even
//     though the shares were safe on-chain and the rows returned on
//     their own ~40s later. Only a read that never succeeded goes to
//     the error card; a refresh failure keeps the last good rows and
//     shows a small honest note instead.
//  3. Activity entries stay on screen while a background retry is
//     pending: §38 fixed the MANUAL refresh path, but the §38
//     click-test showed a failed BACKGROUND refresh replacing all 6
//     Activity entries with "Loading activity…" (the retry-pending
//     flag forced the loading branch even though the entries were
//     still in state) — while the note above claimed they were
//     "already loaded", which was false at that moment. The loading
//     branch now renders only when there is nothing to show, and the
//     note only claims "already loaded" when entries are on screen.
//  4. The new round's first price lands within seconds: the §38
//     click-test showed round #148 published 00:09 and still
//     "Loading live price…" at 00:10 with the stamp frozen since
//     00:08:40 — the rollover tick was the normal 3 × 20s plan
//     (~64s worst case in a 429 storm) and the pda-change refresh
//     ran a SECOND tick concurrently with the scheduled one. The
//     pda-change refresh now uses the fast first-read plan (5
//     attempts × 8s, 1s gaps: 44s worst case, typically the first
//     attempt in under a second), and polling is single-flight, so
//     two ticks can never run concurrently and `refreshing` can
//     never flip false while a read is still in flight.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

execSync(
  "npx esbuild lib/usePolling.ts --bundle --platform=node --format=cjs --outfile=/tmp/up39.cjs --log-level=error",
  { stdio: "inherit" },
);
const {
  applyTickResult,
  attemptWithRetries,
  createTickCoalescer,
  tickAttemptBudgetMs,
  firstReadAttemptBudgetMs,
  FIRST_READ_ATTEMPT_TIMEOUT_MS,
  FIRST_READ_ATTEMPTS,
  FIRST_READ_RETRY_GAP_MS,
  TICK_ATTEMPT_TIMEOUT_MS,
} = require("/tmp/up39.cjs");

const SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "market", "[id]", "MarketClient.tsx"),
  "utf8",
);
const POS_SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "positions", "page.tsx"),
  "utf8",
);
const POLL_SRC = fs.readFileSync(
  path.join(__dirname, "..", "lib", "usePolling.ts"),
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
  // ---- 1. The fast first-read plan (pure) -------------------------
  console.log("== 1. fast first-read attempt plan ==");
  check("fast ceiling is 8s", FIRST_READ_ATTEMPT_TIMEOUT_MS === 8_000);
  check("fast plan uses 5 attempts", FIRST_READ_ATTEMPTS === 5);
  check("fast gap is 1s", FIRST_READ_RETRY_GAP_MS === 1_000);
  check("normal ceiling is still 20s", TICK_ATTEMPT_TIMEOUT_MS === 20_000);
  check(
    "fast first-read budget is 44s (5x8s + 4x1s)",
    firstReadAttemptBudgetMs() === 44_000,
    `${firstReadAttemptBudgetMs()}ms`,
  );
  check(
    "normal tick budget is 64s (3x20s + 2x2s)",
    tickAttemptBudgetMs() === 64_000,
    `${tickAttemptBudgetMs()}ms`,
  );
  check(
    "fast budget is under the normal budget",
    firstReadAttemptBudgetMs() < tickAttemptBudgetMs(),
  );
  check(
    "fast budget is under the observed ~1 min freeze",
    firstReadAttemptBudgetMs() < 60_000,
  );
  check(
    "fast plan buys more lottery tickets per minute than the normal plan",
    FIRST_READ_ATTEMPTS / firstReadAttemptBudgetMs() > 3 / tickAttemptBudgetMs(),
  );
  check(
    "tickAttemptBudgetMs honours an explicit plan",
    tickAttemptBudgetMs({ timeoutMs: 5_000, attempts: 2, gapMs: 500 }) === 10_500,
  );
  // attemptWithRetries honours the fast plan: a load that 429s twice
  // then answers succeeds on attempt 3, inside the fast budget.
  let tries = 0;
  const t0 = Date.now();
  const ok = await attemptWithRetries(
    async () => {
      tries++;
      if (tries < 3) throw new Error("429");
    },
    FIRST_READ_ATTEMPTS,
    0,
    () => false,
    () => false,
    FIRST_READ_ATTEMPT_TIMEOUT_MS,
  );
  check(
    "fast plan retries a 429ing load and succeeds on attempt 3",
    ok === true && tries === 3 && Date.now() - t0 < FIRST_READ_ATTEMPT_TIMEOUT_MS,
    `tries=${tries}`,
  );
  // A hung load fails at the fast ceiling, not the 20s one.
  const h0 = Date.now();
  const hung = await attemptWithRetries(
    () => new Promise(() => {}),
    1,
    0,
    () => false,
    () => false,
    50,
  );
  check(
    "hung load fails fast at the ceiling instead of stalling the tick",
    hung === false && Date.now() - h0 < 5000,
    `${Date.now() - h0}ms`,
  );
  // The stamp still advances on every successful read (§38 rule,
  // unchanged): an unchanged 50% price is still a fresh read.
  const t1 = new Date("2026-12-04T00:08:40Z");
  const t2 = new Date("2026-12-04T00:08:55Z");
  const s = applyTickResult({ failures: 0, lastUpdated: t1 }, true, t2);
  check(
    "success at unchanged 50% still advances the stamp",
    s.lastUpdated === t2 && s.failures === 0,
  );

  // ---- 2. Single-flight ticks (pure coalescer) --------------------
  console.log("== 2. single-flight ticks (createTickCoalescer) ==");
  {
    // An idle request runs immediately, with its options.
    const runs = [];
    const c = createTickCoalescer(async (opts) => {
      runs.push(opts ?? null);
    });
    await c.request({ timeoutMs: 1, tag: "idle" });
    check(
      "idle request runs immediately with its options",
      runs.length === 1 && runs[0].tag === "idle",
      JSON.stringify(runs),
    );
    // A request after the chain settles starts a new run.
    await c.request({ tag: "next" });
    check(
      "sequential requests each run",
      runs.length === 2 && runs[1].tag === "next",
      JSON.stringify(runs),
    );
  }
  {
    // Concurrent requests coalesce to exactly one follow-up run, and
    // the follow-up uses the LATEST options (the §38 rollover
    // double-tick: pda-change refresh + scheduled tick at once).
    const runs = [];
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const c = createTickCoalescer(async (opts) => {
      runs.push(opts?.tag ?? null);
      await gate;
    });
    const p1 = c.request({ tag: "scheduled" });
    await sleep(0);
    const p2 = c.request({ tag: "pda-change-fast" });
    const p3 = c.request({ tag: "focus-refresh" });
    check(
      "requests while a tick runs start no second tick",
      runs.length === 1,
      `runs=${runs.length}`,
    );
    release();
    await Promise.all([p1, p2, p3]);
    check(
      "concurrent requests coalesce to exactly one follow-up run",
      runs.length === 2,
      JSON.stringify(runs),
    );
    check(
      "follow-up run uses the LATEST options",
      runs[1] === "focus-refresh",
      JSON.stringify(runs),
    );
    // And the chain is reusable afterwards.
    await c.request({ tag: "after" });
    check(
      "coalescer still runs after a coalesced chain",
      runs.length === 3 && runs[2] === "after",
      JSON.stringify(runs),
    );
  }
  {
    // A throwing run never strands the queue: the tick reports its
    // own failure via poll state, the coalescer only schedules.
    const runs = [];
    let failNext = true;
    const c = createTickCoalescer(async (opts) => {
      runs.push(opts?.tag ?? null);
      if (failNext) {
        failNext = false;
        throw new Error("boom");
      }
    });
    await c.request({ tag: "throws" });
    check("throwing run still resolves its request", runs.length === 1);
    await c.request({ tag: "after-throw" });
    check(
      "queue still works after a throw",
      runs.length === 2 && runs[1] === "after-throw",
      JSON.stringify(runs),
    );
  }
  {
    // A throwing FOLLOW-UP also resolves its requester.
    const runs = [];
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const c = createTickCoalescer(async (opts) => {
      runs.push(opts?.tag ?? null);
      if (opts?.tag === "followup-throws") throw new Error("boom");
      await gate;
    });
    const p1 = c.request({ tag: "first" });
    const p2 = c.request({ tag: "followup-throws" });
    release();
    await Promise.all([p1, p2]);
    check(
      "throwing follow-up still resolves its request",
      runs.length === 2,
      JSON.stringify(runs),
    );
  }

  console.log("== 2b. single-flight source shape (usePolling) ==");
  check(
    "hook routes ticks through the coalescer",
    /coalescerRef = useRef\(createTickCoalescer\(/.test(POLL_SRC),
  );
  check(
    "scheduled tick goes through the coalescer (no direct second tick)",
    /setTimeout\(\(\) => void coalescerRef\.current\.request\(\), delay\)/.test(POLL_SRC),
  );
  check(
    "refresh goes through the coalescer with its options",
    /await coalescerRef\.current\.request\(opts\)/.test(POLL_SRC),
  );
  check(
    "mount tick goes through the coalescer",
    /void coalescerRef\.current\.request\(\);/.test(POLL_SRC),
  );
  check(
    "no direct tickRef.current() call is left outside the coalescer run closure",
    (POLL_SRC.match(/tickRef\.current\(/g) ?? []).length === 1,
    `found ${(POLL_SRC.match(/tickRef\.current\(/g) ?? []).length}`,
  );
  check(
    "`refreshing` is set false in exactly one place (the tick finally) — it cannot lie false while a second tick runs, because there is no second tick",
    (POLL_SRC.match(/setRefreshing\(false\)/g) ?? []).length === 1,
  );
  check(
    "tick honours the passed attempt plan",
    /opts\?\.attempts \?\? MAX_TICK_ATTEMPTS/.test(POLL_SRC) &&
      /opts\?\.timeoutMs \?\? TICK_ATTEMPT_TIMEOUT_MS/.test(POLL_SRC) &&
      /opts\?\.gapMs \?\? TICK_RETRY_GAP_MS/.test(POLL_SRC),
  );

  // ---- 3. Round page: pda change uses the fast first read ---------
  console.log("== 3. new-round first read (MarketClient) ==");
  check(
    "fast-read constants are imported on the round page",
    SRC.includes("FIRST_READ_ATTEMPT_TIMEOUT_MS") &&
      SRC.includes("FIRST_READ_ATTEMPTS") &&
      SRC.includes("FIRST_READ_RETRY_GAP_MS"),
  );
  check(
    "pda-change refresh passes the fast first-read plan",
    /pollRefresh\(\{\s*timeoutMs: FIRST_READ_ATTEMPT_TIMEOUT_MS,\s*attempts: FIRST_READ_ATTEMPTS,\s*gapMs: FIRST_READ_RETRY_GAP_MS,\s*\}\)/.test(SRC),
  );
  check(
    "pda-change effect still resets the old round's view first",
    /setView\(null\);\s*setPosition\(null\);\s*setPrevView\(null\);/.test(SRC),
  );
  check(
    "no other pollRefresh call passes attempt options (only the new-round read is fast)",
    (SRC.match(/pollRefresh\(\{/g) ?? []).length === 1,
    `found ${(SRC.match(/pollRefresh\(\{/g) ?? []).length}`,
  );

  // ---- 4. /positions: poll load never awaits the positions read ---
  console.log("== 4. positions poll load (detached positions read) ==");
  const posLoadStart = POS_SRC.indexOf("const load = useCallback(async () => {");
  const posLoadEnd = POS_SRC.indexOf(
    "}, [liveMarkets, publicKey, loadPositions, seqGuard]);",
    posLoadStart,
  );
  const posLoadBody = POS_SRC.slice(posLoadStart, posLoadEnd);
  check("positions poll load found", posLoadStart > 0 && posLoadEnd > posLoadStart);
  check(
    "poll load reads the markets",
    /fetchMarketViews\(liveMarkets\.map\(\(x\) => x\.pda\)\)/.test(posLoadBody),
  );
  check(
    "poll load does NOT await the positions read (it cannot veto the tick)",
    !/await loadPositions\(\)/.test(posLoadBody),
    posLoadBody.match(/await loadPositions\(\)/g)?.join(",") ?? "",
  );
  check(
    "positions read rides detached, like home's void loadPicks()",
    /if \(publicKey\) void loadPositions\(\);/.test(posLoadBody),
  );

  console.log("== 4b. loadPositions: ceiling + seq guard + keep loaded ==");
  const lpStart = POS_SRC.indexOf("const loadPositions = useCallback(async () => {");
  const lpEnd = POS_SRC.indexOf("}, [liveMarkets, publicKey]);", lpStart);
  const lpBody = POS_SRC.slice(lpStart, lpEnd);
  check("loadPositions found", lpStart > 0 && lpEnd > lpStart);
  check(
    "positions read races its own 20s ceiling (a hung read fails fast)",
    /withTimeout\(\s*fetchAllPositions\(publicKey, liveMarkets\),\s*TICK_ATTEMPT_TIMEOUT_MS,/.test(lpBody),
  );
  check(
    "positions read has its own sequence guard",
    /posSeqRef/.test(lpBody) && /seq !== posSeqRef\.current/.test(lpBody),
  );
  check(
    "stale positions answers are dropped, not applied",
    (lpBody.match(/seq !== posSeqRef\.current/g) ?? []).length === 2,
    `found ${(lpBody.match(/seq !== posSeqRef\.current/g) ?? []).length}`,
  );
  check(
    "failed refresh keeps the loaded state (no unconditional error)",
    /setPosState\(\(prev\) => \(prev === "loaded" \? "loaded" : "error"\)\)/.test(lpBody) &&
      !/setPosState\("error"\)/.test(lpBody),
  );
  check(
    "a read that never succeeded still goes to the error card",
    /setPosState\(\(prev\) => \(prev === "loaded" \? "loaded" : "error"\)\)/.test(lpBody),
  );
  check(
    "refresh-failure note shows the shares already loaded",
    /posError && rows\.length > 0/.test(POS_SRC) &&
      /showing the\s*shares\s*already loaded/.test(POS_SRC),
  );

  // ---- 5. Activity: entries stay + note stays honest --------------
  console.log("== 5. Activity keeps entries across a failed background refresh ==");
  check(
    "loading branch renders only when there is nothing to show (entries win over the retry-pending flag)",
    /activity\.length === 0 && activitySectionState\(\{ loaded: activityLoaded && !activityRetryPending, count: activity\.length \}\) === "loading"/.test(POS_SRC),
  );
  check(
    "empty state still gated on a confirmed read (no false 'No trades yet')",
    /activitySectionState\(\{ loaded: activityLoaded && !activityRetryPending, count: activity\.length \}\)/.test(POS_SRC),
  );
  check(
    "error note claims 'already loaded' only when entries are on screen",
    /activity\.length > 0 \? \(/.test(POS_SRC) &&
      /showing the trades\s*already loaded\. Retrying in the background/.test(POS_SRC),
  );
  check(
    "error note has an honest variant when no trades are loaded yet",
    /no trades loaded\s*yet\. Retrying in the background/.test(POS_SRC),
  );
  check(
    "'still reading' note still shows while a retry is pending",
    /\(activityLoading \|\| activityRetryPending\) && \(/.test(POS_SRC),
  );

  // ---- 6. Rollover simulation (§38 click-test timeline) ------------
  console.log("== 6. rollover simulation (round #147 → #148, 4 Dec 00:08–00:11) ==");
  // 00:08:40 — last successful tick (stamp). 00:09 — #148 published.
  // Old behaviour: the rollover tick was the normal 3x20s plan, so the
  // first price could take up to tickAttemptBudgetMs() (~64s) — the
  // observed ~1 min freeze. New behaviour: the pda-change refresh
  // runs the fast plan, whose whole worst case is 44s and whose first
  // attempt lands in under a second when the RPC answers (probe:
  // 46–711ms) — and single-flight means no second tick doubles the
  // load in the storm.
  check(
    "old plan could stall the first price ~64s (the observed freeze)",
    tickAttemptBudgetMs() === 64_000,
  );
  check(
    "new first-read plan worst case is 44s, under the observed ~60s freeze",
    firstReadAttemptBudgetMs() === 44_000 && firstReadAttemptBudgetMs() < 60_000,
  );
  check(
    "new plan's first attempt ceiling (8s) is under one old attempt (20s)",
    FIRST_READ_ATTEMPT_TIMEOUT_MS < TICK_ATTEMPT_TIMEOUT_MS,
  );

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("TEST CRASHED:", (e && e.stack) || e);
  process.exit(1);
});
