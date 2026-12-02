// §29 regression test — the round-14 false-error fix.
// Run: node scripts/test-trade-refresh-29.cjs
//
// What it proves (no network to Solana needed for 1-3; 4 is pure):
//  1. refreshExpecting NEVER THROWS when every balance read fails with
//     the exact round-14 error ("failed to get balance of account …
//     429"): it resolves null after its retries, so a trade caller can
//     never mistake a dead balance read for a dead trade.
//  2. refreshExpecting returns the balances once a read shows the
//     expected post-trade amount (the happy path still works).
//  3. refreshExpecting still publishes a racing pre-trade read (the §26
//     stale-balance behaviour) but returns it, so callers can tell the
//     difference between "read, didn't match" (non-null) and "no read
//     at all" (null).
//  4. tradeLanded (lib/tradeOutcome.ts): the on-chain verification used
//     when a swap call itself throws — a landed trade is recognised
//     from the position growth, so the UI never tells the user to retry
//     a trade that already went through.
const { execSync } = require("child_process");
const { Keypair } = require("@solana/web3.js");

execSync(
  "npx esbuild lib/walletStore.ts --bundle --platform=node --format=cjs --outfile=/tmp/ws29.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/tradeOutcome.ts --bundle --platform=node --format=cjs --outfile=/tmp/to29.cjs --log-level=error",
  { stdio: "inherit" },
);
const { getWalletStore } = require("/tmp/ws29.cjs");
const { tradeLanded } = require("/tmp/to29.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

// Fake connection: getBalance throws the round-14 error; the token
// balance read works (it is already caught inside getBalances).
const throwingConn = {
  getBalance: async () => { throw new Error("failed to get balance of account FLj2hrK9YXj8XyWKZ6NX4Fk38tnFsNLq6dJMokvNewQw: 429"); },
  getTokenAccountBalance: async () => ({ value: { uiAmount: 990, amount: "990000000", decimals: 6 } }),
};
// Fake connection: reads succeed and show the post-trade balance.
const goodConn = {
  getBalance: async () => 20_000_000, // 0.02 SOL
  getTokenAccountBalance: async () => ({ value: { uiAmount: 990, amount: "990000000", decimals: 6 } }),
};
// Fake connection: reads succeed but show the PRE-trade balance (race).
const staleConn = {
  getBalance: async () => 20_000_000,
  getTokenAccountBalance: async () => ({ value: { uiAmount: 1000, amount: "1000000000", decimals: 6 } }),
};

function makeStore(conn) {
  // One store per (storageKey, rpc); the test reuses it and swaps the
  // (runtime-visible) connection + keypair per case.
  const store = getWalletStore("test-29", "https://127.0.0.1:1");
  store.keypair = Keypair.generate();
  store.connection = conn;
  return store;
}

async function main() {
  console.log("1. refreshExpecting with every read 429-ing (round-14 case)");
  {
    const store = makeStore(throwingConn);
    const t0 = Date.now();
    let threw = null;
    let result = undefined;
    try {
      // Short gaps so the test stays fast; the production default is 1500ms.
      result = await store.refreshExpecting(990, 3, 100);
    } catch (e) { threw = e; }
    const dt = Date.now() - t0;
    check("does not throw", threw === null, threw ? String(threw) : "");
    check("resolves null (no read at all)", result === null, `got ${JSON.stringify(result)}`);
    check("retries took real time (gaps respected)", dt >= 150, `only ${dt}ms`);
  }

  console.log("2. refreshExpecting with a matching post-trade read");
  {
    const store = makeStore(goodConn);
    const result = await store.refreshExpecting(990, 3, 10);
    check("returns the balances", result !== null && Math.abs(result.usdc - 990) < 0.01, JSON.stringify(result));
    check("publishes them to the store", store.getSnapshot().balances?.usdc === 990);
  }

  console.log("3. refreshExpecting with a racing pre-trade read");
  {
    const store = makeStore(staleConn);
    const result = await store.refreshExpecting(990, 2, 10);
    check("returns the last read (non-null)", result !== null && result.usdc === 1000, JSON.stringify(result));
  }

  console.log("4. tradeLanded — on-chain verification after a thrown swap");
  {
    // Round-14 shape: bought YES 10, quoted ~16.8 shares.
    check("landed: shares grew by the quoted amount",
      tradeLanded({ yes: 0, no: 0 }, { yes: 16.8, no: 0 }, "yes", 16.8) === true);
    check("landed: 10% tolerance covers rounding",
      tradeLanded({ yes: 0, no: 0 }, { yes: 15.2, no: 0 }, "yes", 16.8) === true);
    check("not landed: no growth",
      tradeLanded({ yes: 0, no: 0 }, { yes: 0, no: 0 }, "yes", 16.8) === false);
    check("not landed: growth far below the quote",
      tradeLanded({ yes: 0, no: 0 }, { yes: 5.0, no: 0 }, "yes", 16.8) === false);
    check("not landed: no position read at all",
      tradeLanded({ yes: 0, no: 0 }, null, "yes", 16.8) === false);
    check("landed: NO side growth counts for a NO buy",
      tradeLanded({ yes: 16.8, no: 0 }, { yes: 16.8, no: 21.9 }, "no", 21.9) === true);
    check("not landed: YES growth does not count for a NO buy",
      tradeLanded({ yes: 0, no: 0 }, { yes: 16.8, no: 0 }, "no", 21.9) === false);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error("TEST FAILED:", e); process.exit(1); });
