// §32 regression test — resolved-row price label + cross-tab balance ping.
// Run: node scripts/test-cross-tab-32.cjs
//
// What it proves (no network needed — pure logic):
//  1. resolvedYesPct (lib/positionValue.ts): a RESOLVED row's price
//     label is its OWN final price — 100% when YES won, 0% when NO
//     won — never the live price of the current round and never the
//     50% seed. The §31 browser test found the resolved round-19 row
//     showing "(YES at 50%)" after a reload: the row's view was empty
//     until the first poll landed, so the old fallback used the 50%
//     seed (the new round #20's live price), while the same row
//     before the reload had shown "(YES at 100.0%)" from its own
//     view. Unresolved rows keep the old behaviour (live view, then
//     the seed).
//  2. balancePing (lib/balancePing.ts): the cross-tab balance ping
//     written by refreshExpecting after a verified post-trade read.
//     The §31 browser test found the header on the home/market tabs
//     still showing 980.0 after a claim in the /positions tab landed
//     997.0. A ping lets the other tabs adopt the verified balance
//     instantly via the `storage` event — no RPC call, no throttle.
//     Only verified reads write pings; adoption requires a newer
//     timestamp AND the same wallet, so a lagging node or a wallet
//     switch can never poison another tab.
const { execSync } = require("child_process");

execSync(
  "npx esbuild lib/positionValue.ts --bundle --platform=node --format=cjs --outfile=/tmp/pv32.cjs --log-level=error",
  { stdio: "inherit" },
);
execSync(
  "npx esbuild lib/balancePing.ts --bundle --platform=node --format=cjs --outfile=/tmp/bp32.cjs --log-level=error",
  { stdio: "inherit" },
);
const pv = require("/tmp/pv32.cjs");

// Shared localStorage shim (two "tabs" share the same storage object,
// exactly like two real tabs share the browser's localStorage).
const store = {};
global.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};
const bp = require("/tmp/bp32.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

// The render expression in app/positions/page.tsx (verbatim shape):
//   const finalPct = resolvedYesPct(row.winner);
//   const price = finalPct !== null ? finalPct
//     : row.view ? row.view.yesPct : m.seedPriceBps / 100;
function renderPrice(winner, viewYesPct, seedPct) {
  const finalPct = pv.resolvedYesPct(winner);
  return finalPct !== null ? finalPct : viewYesPct !== null ? viewYesPct : seedPct;
}

console.log("== resolvedYesPct ==");
check("YES win → 100", pv.resolvedYesPct("yes") === 100);
check("NO win → 0", pv.resolvedYesPct("no") === 0);
check("unresolved → null", pv.resolvedYesPct(null) === null);

console.log("== §31 reload replay (round 19, YES won) ==");
// Before the reload the row's own view said 100.0% — after the reload
// the view is empty until the first poll lands and the seed is 50%.
check(
  "resolved YES row after reload shows 100, not the 50% seed",
  renderPrice("yes", null, 50) === 100,
);
// The new round #20's live price must never leak into the old row,
// even when a view for the row id exists (it would be the new round's).
check(
  "resolved YES row ignores a live 63% view from the new round",
  renderPrice("yes", 63, 50) === 100,
);
check(
  "resolved NO row after reload shows 0, not the 50% seed",
  renderPrice("no", null, 50) === 0,
);
check(
  "resolved NO row ignores a live 37% view from the new round",
  renderPrice("no", 37, 50) === 0,
);
check(
  "unresolved row keeps the live view when present",
  renderPrice(null, 63, 50) === 63,
);
check(
  "unresolved row without a view keeps the 50% seed fallback",
  renderPrice(null, null, 50) === 50,
);

console.log("== balancePing round-trip ==");
const KEY = "yesno-burner";
const PUB = "9rtK5ioVxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; // §31 test wallet prefix
check("no ping stored → null", bp.readBalancePing(KEY) === null);
bp.writeBalancePing(KEY, { usdc: 997.0, sol: 2.01 }, PUB);
const p = bp.readBalancePing(KEY);
check("round-trip usdc", p !== null && p.usdc === 997.0);
check("round-trip sol", p !== null && p.sol === 2.01);
check("round-trip pubkey", p !== null && p.pubkey === PUB);
check("round-trip at is a positive number", p !== null && typeof p.at === "number" && p.at > 0);
check("ping key is separate from the balance cache", store[KEY + ":balances-v1"] === undefined);

console.log("== balancePing validation (corrupt / hostile values) ==");
store[KEY + ":balance-ping-v1"] = "not json{";
check("corrupt JSON → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: -5, sol: 1, at: 100, pubkey: PUB });
check("negative usdc → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: 997, sol: -1, at: 100, pubkey: PUB });
check("negative sol → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: null, sol: 1, at: 100, pubkey: PUB });
check("null usdc → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: 997, sol: 1, at: 0, pubkey: PUB });
check("at = 0 → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: 997, sol: 1, at: 100, pubkey: "" });
check("empty pubkey → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: 997, sol: 1, at: 100 });
check("missing pubkey → null", bp.readBalancePing(KEY) === null);
store[KEY + ":balance-ping-v1"] = JSON.stringify({ usdc: 997, sol: 1, at: "soon", pubkey: PUB });
check("non-numeric at → null", bp.readBalancePing(KEY) === null);
// Empty pubkey must not write at all (a ping without an owner is poison).
delete store[KEY + ":balance-ping-v1"];
bp.writeBalancePing(KEY, { usdc: 997, sol: 2 }, "");
check("write with empty pubkey stores nothing", bp.readBalancePing(KEY) === null);

console.log("== shouldAdoptPing ==");
const ping = { usdc: 997.0, sol: 2.01, at: 10_000, pubkey: PUB };
check("null ping → false", bp.shouldAdoptPing(null, 0, PUB) === false);
check("wrong pubkey → false", bp.shouldAdoptPing(ping, 0, "OtherWallet11111111111111111111111111") === false);
check("empty pubkey → false", bp.shouldAdoptPing(ping, 0, "") === false);
check("ping at == balancesAt → false (not newer)", bp.shouldAdoptPing(ping, 10_000, PUB) === false);
check("ping older than balances → false", bp.shouldAdoptPing(ping, 10_001, PUB) === false);
check("ping newer + same wallet → true", bp.shouldAdoptPing(ping, 9_999, PUB) === true);
check("ping newer + brand-new tab (balancesAt 0) → true", bp.shouldAdoptPing(ping, 0, PUB) === true);

console.log("== §31 two-tab replay (claim 980.0 → 997.0) ==");
// Tab A claims in /positions: refreshExpecting verifies 997.0 and
// writes the ping. Tab B (home) still holds 980.0 from an older read.
delete store[KEY + ":balance-ping-v1"];
let tabBBalances = { usdc: 980.0, sol: 2.03 };
let tabBBalancesAt = 5_000; // B's last set, before the claim
bp.writeBalancePing(KEY, { usdc: 997.0, sol: 2.01 }, PUB); // tab A
const heard = bp.readBalancePing(KEY); // tab B hears the storage event
check("tab B reads tab A's ping", heard !== null && heard.usdc === 997.0);
const adopt = bp.shouldAdoptPing(heard, tabBBalancesAt, PUB);
check("tab B adopts the newer verified balance", adopt === true);
if (adopt) {
  tabBBalances = { usdc: heard.usdc, sol: heard.sol };
  tabBBalancesAt = heard.at;
}
check("tab B header now shows 997.0 without a reload", tabBBalances.usdc === 997.0);
check(
  "second adoption is a no-op (balancesAt now equals ping.at)",
  bp.shouldAdoptPing(bp.readBalancePing(KEY), tabBBalancesAt, PUB) === false,
);
// A tab that switched wallets must not adopt the other wallet's ping.
check(
  "tab with a different wallet ignores the ping",
  bp.shouldAdoptPing(bp.readBalancePing(KEY), 0, "DifferentWallet2222222222222222222222") === false,
);

delete global.localStorage;

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
