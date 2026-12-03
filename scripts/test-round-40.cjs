// §40 regression test — claim resilience under flaky RPC, friendly
// claim/trade errors, and stale round-page errors cleared on round change.
// Run: node scripts/test-round-40.cjs
//
// What it proves (no network needed — pure logic + source shape):
//  1. Claim retries itself with backoff: the §39 click-test (4 Dec
//     00:45–00:52) needed FIVE manual claim attempts in a flaky-RPC
//     window — "Failed to fetch" 2x, "Nothing claimed — try again in
//     a moment.", then a raw error — before the 5th succeeded. The
//     claim send now retries automatically (5 attempts, 1s/2s/4s/8s
//     backoff) with honest "Claiming… retrying (N of 5)…" state, so
//     the exact observed sequence lands without the user hammering
//     the button.
//  2. A retry can never double-claim: before every retry the winning
//     balance is re-read on-chain (claimLanded, same shape as §29's
//     tradeLanded); a claim that landed while its send was confirming
//     counts as success with no second send. Non-retryable errors
//     (user-rejected, insufficient funds) are never retried.
//  3. Friendly errors, never raw internals: the §39 click-test showed
//     "failed to get info about account 38G3s1cNZ1iFYvVyPDbFMHwYsNfWeJ5qXmSgTrsznLR7:
//     TypeError: Failed to fetch" to the user. friendlyErrorMessage()
//     maps every failure to one short plain sentence — no internal
//     address, no "TypeError"/"Error" name, no stack text — and every
//     trade/claim error surface in the app uses it.
//  4. A failed claim's error never lingers on the new round: the §39
//     click-test showed the "Failed to fetch" error box still on
//     screen 00:46:43–00:50:24 after the page auto-switched to the new
//     round. The pda-change effect now clears error notices the
//     moment the page switches rounds.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

execSync(
  "npx esbuild lib/claimRetry.ts --bundle --platform=node --format=cjs --outfile=/tmp/cr40a.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/friendlyError.ts --bundle --platform=node --format=cjs --outfile=/tmp/cr40b.cjs --log-level=error",
  { stdio: "inherit" },
);
const {
  CLAIM_MAX_ATTEMPTS,
  CLAIM_RETRY_DELAYS_MS,
  claimLanded,
  isRetryableClaimError,
  claimWithRetries,
} = require("/tmp/cr40a.cjs");
const {
  friendlyErrorMessage,
  NETWORK_ERROR_MESSAGE,
  BUSY_ERROR_MESSAGE,
  CANCELLED_ERROR_MESSAGE,
  ALREADY_CLAIMED_MESSAGE,
  GENERIC_ERROR_MESSAGE,
} = require("/tmp/cr40b.cjs");

const SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "market", "[id]", "MarketClient.tsx"),
  "utf8",
);
const POS_SRC = fs.readFileSync(
  path.join(__dirname, "..", "app", "positions", "page.tsx"),
  "utf8",
);
const STORE_SRC = fs.readFileSync(
  path.join(__dirname, "..", "lib", "walletStore.ts"),
  "utf8",
);
const HEADER_SRC = fs.readFileSync(
  path.join(__dirname, "..", "lib", "HeaderWallet.tsx"),
  "utf8",
);
const ACTIVE_SRC = fs.readFileSync(
  path.join(__dirname, "..", "lib", "useActiveWallet.ts"),
  "utf8",
);

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${extra}`);
  }
}

// The exact raw error the §39 click-test showed the user.
const CLICKTEST_RAW_ERROR =
  "failed to get info about account 38G3s1cNZ1iFYvVyPDbFMHwYsNfWeJ5qXmSgTrsznLR7: TypeError: Failed to fetch";

async function main() {
  console.log("== 1. claimLanded (pure) ==");
  check("16.5 -> 0 counts as landed (the round #149 claim)", claimLanded(16.5, 0));
  check("16.5 -> 0.01 counts as landed", claimLanded(16.5, 0.01));
  check("16.5 -> 16.5 does NOT count as landed", !claimLanded(16.5, 16.5));
  check("16.5 -> 8.0 does NOT count as landed (half paid?)", !claimLanded(16.5, 8.0));
  check("null after-read does NOT count as landed", !claimLanded(16.5, null));
  check("dust unchanged (0.04 -> 0.04) does NOT count as landed", !claimLanded(0.04, 0.04));
  check("dust paid (0.04 -> 0) counts as landed", claimLanded(0.04, 0));

  console.log("== 2. isRetryableClaimError (pure) ==");
  check("'Failed to fetch' is retryable", isRetryableClaimError(new Error("Failed to fetch")));
  check(
    "the click-test raw error is retryable",
    isRetryableClaimError(new Error(CLICKTEST_RAW_ERROR)),
  );
  check("timeout is retryable", isRetryableClaimError(new Error("timed out after 20000ms")));
  check("429 is retryable", isRetryableClaimError(new Error("429 Too Many Requests")));
  check("unknown error is retryable (verify step keeps it safe)", isRetryableClaimError(new Error("weird sdk error")));
  check("user-rejected is NOT retryable", !isRetryableClaimError(new Error("User rejected the request")));
  check("cancelled is NOT retryable", !isRetryableClaimError(new Error("Transaction cancelled")));
  check("insufficient funds is NOT retryable", !isRetryableClaimError(new Error("insufficient funds for fee")));

  console.log("== 3. claimWithRetries — the §39 click-test sequence, replayed ==");
  // The click-test: 4 failed sends, 5th succeeded. The new path must
  // land that same sequence with NO manual re-clicks.
  check("retry budget is 5 attempts (covers the observed 4-failures-then-success)", CLAIM_MAX_ATTEMPTS === 5);
  check(
    "backoff is 1s/2s/4s/8s (at most ~15s of waiting before a failure surfaces)",
    JSON.stringify(CLAIM_RETRY_DELAYS_MS) === JSON.stringify([1_000, 2_000, 4_000, 8_000]),
  );
  {
    let sends = 0;
    const retriesSeen = [];
    const sleeps = [];
    const out = await claimWithRetries(
      async () => {
        sends++;
        if (sends <= 4) throw new Error(sends <= 2 ? "Failed to fetch" : "Something went wrong");
        return "sig-5th-attempt";
      },
      {
        verifyLanded: async () => false,
        onRetry: (attempt, total) => retriesSeen.push([attempt, total]),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    check("4 failures then success lands on attempt 5", out.landed && out.value === "sig-5th-attempt" && out.attempts === 5);
    check("exactly 5 sends, no more", sends === 5);
    check(
      "onRetry reports attempts 2..5 of 5",
      JSON.stringify(retriesSeen) === JSON.stringify([[2, 5], [3, 5], [4, 5], [5, 5]]),
    );
    check("sleeps follow the backoff ladder", JSON.stringify(sleeps) === JSON.stringify([1_000, 2_000, 4_000, 8_000]));
  }
  {
    // First send succeeds — no retry, no verify, no sleep.
    let verifyCalls = 0;
    const out = await claimWithRetries(async () => "sig-1st", {
      verifyLanded: async () => {
        verifyCalls++;
        return false;
      },
      sleep: async () => {},
    });
    check("first-attempt success returns at once", out.landed && out.value === "sig-1st" && out.attempts === 1);
    check("no verify read on a clean success", verifyCalls === 0);
  }
  {
    // The §29 case: the send throws but the claim LANDED while
    // confirming — must count as success with NO second send.
    let sends = 0;
    const out = await claimWithRetries(
      async () => {
        sends++;
        throw new Error("Failed to fetch");
      },
      {
        verifyLanded: async () => sends === 1, // on-chain: already paid
        sleep: async () => {},
      },
    );
    check("landed-while-confirming counts as success, value null (no sig)", out.landed && out.value === null && out.attempts === 1);
    check("no second send after a verified landing (never double-claim)", sends === 1);
  }
  {
    // All attempts fail, verify says not landed: throws the last
    // error after exactly the budget, and the caller maps it.
    let sends = 0;
    let lastErr = null;
    try {
      await claimWithRetries(
        async () => {
          sends++;
          throw new Error("Failed to fetch");
        },
        { verifyLanded: async () => false, sleep: async () => {} },
      );
    } catch (e) {
      lastErr = e;
    }
    check("exhausted retries throw the last error", lastErr instanceof Error && lastErr.message === "Failed to fetch");
    check("exactly 5 sends before giving up", sends === 5);
    check(
      "the thrown error maps to the friendly network sentence",
      friendlyErrorMessage(lastErr) === NETWORK_ERROR_MESSAGE,
    );
  }
  {
    // User-rejected: no retry at all, verify never consulted.
    let sends = 0;
    let verifyCalls = 0;
    let thrown = null;
    try {
      await claimWithRetries(
        async () => {
          sends++;
          throw new Error("User rejected the request");
        },
        {
          verifyLanded: async () => {
            verifyCalls++;
            return false;
          },
          sleep: async () => {},
        },
      );
    } catch (e) {
      thrown = e;
    }
    check("user-rejected throws at once (1 attempt)", sends === 1 && thrown !== null);
    check("user-rejected never consults verify (no pointless read)", verifyCalls === 0);
  }
  {
    // A failed verify read must not count as landed — the retry goes on.
    let sends = 0;
    const out = await claimWithRetries(
      async () => {
        sends++;
        if (sends < 3) throw new Error("Failed to fetch");
        return "sig-3rd";
      },
      {
        verifyLanded: async () => {
          throw new Error("Failed to fetch");
        },
        sleep: async () => {},
      },
    );
    check("verify-read failure does not fake a landing; retry continues", out.landed && out.value === "sig-3rd" && sends === 3);
  }

  console.log("== 4. friendlyErrorMessage — never raw internals ==");
  const mappedClickTest = friendlyErrorMessage(new Error(CLICKTEST_RAW_ERROR));
  check(
    "the exact click-test error maps to the network sentence",
    mappedClickTest === NETWORK_ERROR_MESSAGE,
    `got: ${mappedClickTest}`,
  );
  check(
    "mapped click-test text contains no internal address",
    !mappedClickTest.includes("38G3s1cNZ1iFYvVyPDbFMHwYsNfWeJ5qXmSgTrsznLR7"),
  );
  check("mapped click-test text contains no 'TypeError'", !mappedClickTest.includes("TypeError"));
  check("mapped click-test text contains no 'Error' class name", !/Error/.test(mappedClickTest));
  check("429 maps to the busy sentence", friendlyErrorMessage(new Error("429 Too Many Requests")) === BUSY_ERROR_MESSAGE);
  check(
    "user-rejected maps to the cancelled sentence",
    friendlyErrorMessage(new Error("User rejected the request")) === CANCELLED_ERROR_MESSAGE,
  );
  check(
    "already-claimed maps to the already-claimed sentence",
    friendlyErrorMessage(new Error("already claimed")) === ALREADY_CLAIMED_MESSAGE,
  );
  check(
    "insufficient funds maps to the funds sentence",
    friendlyErrorMessage(new Error("insufficient funds for fee")).includes("Not enough funds"),
  );
  check(
    "unknown error maps to the generic sentence (still no raw text)",
    friendlyErrorMessage(new Error("some sdk explosion")) === GENERIC_ERROR_MESSAGE,
  );
  check(
    "a non-Error throw also maps (no raw text)",
    friendlyErrorMessage("weird string throw") === GENERIC_ERROR_MESSAGE,
  );
  check(
    "no mapped message ever contains the click-test address",
    [NETWORK_ERROR_MESSAGE, BUSY_ERROR_MESSAGE, CANCELLED_ERROR_MESSAGE, ALREADY_CLAIMED_MESSAGE, GENERIC_ERROR_MESSAGE].every(
      (m) => !m.includes("38G3s1cN"),
    ),
  );

  console.log("== 5. round page wires claim retry + friendly errors + clears stale errors ==");
  check("round page imports claimWithRetries + claimLanded", SRC.includes("claimWithRetries") && SRC.includes("claimLanded"));
  check("round page imports friendlyErrorMessage", SRC.includes("friendlyErrorMessage"));
  check(
    "run() retries through claimWithRetries when a retry config is passed",
    SRC.includes("claimWithRetries(fn,"),
  );
  check(
    "run() catch without verify maps through friendlyErrorMessage",
    SRC.includes("text: friendlyErrorMessage(e),"),
  );
  check(
    "round page shows no raw error message anywhere (no e.message in the file)",
    !SRC.includes("e.message"),
  );
  check(
    "doClaim passes a landed-verify (fetchPosition + claimLanded)",
    SRC.includes("claimLanded(winningBefore, afterWinning)") && SRC.includes("fetchPosition(pda, publicKey)"),
  );
  check(
    "doClaim passes the retry config with honest in-flight state",
    SRC.includes("Claiming… retrying (${attempt} of ${total})…"),
  );
  {
    // Only the claim path retries: a blind buy/sell retry could
    // double-buy/double-sell, so doBuy/doSell/doRedeemPair must not
    // pass an onRetry config to run().
    const doBuyBlock = SRC.slice(SRC.indexOf("const doBuy"), SRC.indexOf("const onBuyClick"));
    const doSellBlock = SRC.slice(SRC.indexOf("const doSell"), SRC.indexOf("const doClaim"));
    // doRedeemPair is the last handler before the main render — slice
    // to the component's `return (` so FreshnessLine's unrelated
    // onRetry prop (line ~1406) is not swept in.
    const doRedeemBlock = SRC.slice(
      SRC.indexOf("const doRedeemPair"),
      SRC.indexOf("\n  return (", SRC.indexOf("const doRedeemPair")),
    );
    check("doBuy does NOT pass a retry config to run()", !doBuyBlock.includes("onRetry"));
    check("doSell does NOT pass a retry config to run()", !doSellBlock.includes("onRetry"));
    check("doRedeemPair does NOT pass a retry config to run()", !doRedeemBlock.includes("onRetry"));
  }
  {
    // The pda-change effect clears error notices BEFORE the fast
    // re-poll for the new round, so an old round's error can never
    // linger on the new round (the 00:46:43–00:50:24 stuck box).
    const clearIdx = SRC.indexOf(
      "setNotice((prev) => (prev && prev.kind === \"err\" ? null : prev))",
    );
    const pollIdx = SRC.indexOf("timeoutMs: FIRST_READ_ATTEMPT_TIMEOUT_MS");
    check("pda-change effect clears error notices on round switch", clearIdx !== -1);
    check("the clear runs before the new round's fast re-poll", clearIdx !== -1 && pollIdx !== -1 && clearIdx < pollIdx);
    check(
      "only error notices are cleared (ok/busy notices untouched)",
      SRC.includes('prev.kind === "err" ? null : prev'),
    );
  }

  console.log("== 6. /positions wires the same claim retry + friendly errors ==");
  check("positions page imports claimWithRetries + claimLanded", POS_SRC.includes("claimWithRetries") && POS_SRC.includes("claimLanded"));
  check("positions page imports friendlyErrorMessage", POS_SRC.includes("friendlyErrorMessage"));
  check(
    "claimOne retries through claimWithRetries",
    POS_SRC.slice(POS_SRC.indexOf("const claimOne"), POS_SRC.indexOf("const claimAll")).includes("claimWithRetries("),
  );
  check(
    "claimAll retries each row through claimWithRetries",
    POS_SRC.slice(POS_SRC.indexOf("const claimAll")).includes("claimWithRetries("),
  );
  check(
    "claimOne shows honest retrying state",
    POS_SRC.includes("Claiming… retrying (${attempt} of ${total})…"),
  );
  check(
    "claimOne verify uses fetchPosition + claimLanded",
    POS_SRC.includes("claimLanded(winningBefore, afterWinning)") &&
      POS_SRC.includes("claimLanded(row.winningBalance, afterWinning)") &&
      POS_SRC.includes("fetchPosition(row.pda, publicKey)"),
  );
  check(
    "positions page shows no raw error message anywhere (no e.message in the file)",
    !POS_SRC.includes("e.message"),
  );
  check(
    "positions-read failure maps through friendlyErrorMessage",
    POS_SRC.includes("setPosError(friendlyErrorMessage(e))"),
  );
  check(
    "activity-read failure maps through friendlyErrorMessage",
    POS_SRC.includes("setActivityError(friendlyErrorMessage(e))"),
  );
  check(
    "sell failure maps through friendlyErrorMessage",
    POS_SRC.includes("text: friendlyErrorMessage(e),"),
  );
  check(
    "claimAll keeps its friendly 'Nothing claimed' when every row fails",
    POS_SRC.includes('text: "Nothing claimed — try again in a moment."'),
  );

  console.log("== 7. wallet balance-read surfaces use the same friendly mapping ==");
  check("walletStore maps its read error", STORE_SRC.includes("friendlyErrorMessage(e)"));
  check("HeaderWallet maps its refresh error", HEADER_SRC.includes("friendlyErrorMessage(e)"));
  check("useActiveWallet maps its external read errors", (ACTIVE_SRC.match(/friendlyErrorMessage\(e\)/g) || []).length === 2);
  check("walletStore shows no raw error message", !STORE_SRC.includes("e instanceof Error ? e.message"));
  check("HeaderWallet shows no raw refresh error", !HEADER_SRC.includes("e instanceof Error ? e.message"));
  check("useActiveWallet shows no raw read error", !ACTIVE_SRC.includes("e instanceof Error ? e.message"));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("TEST CRASHED:", (e && e.stack) || e);
  process.exit(1);
});
