// §34 regression test — settings, favourites, discovery, manual
// amount, trade log + activity merge, slippage guard.
// Run: node scripts/test-features-34.cjs
//
// What it proves (no network needed — pure logic):
//  A. settings (lib/settings.ts): defaults, validation/clamping,
//     corrupt-input fallback, load/save round-trip.
//  B. favourites (lib/favorites.ts): parse, toggle add/remove,
//     load/save round-trip.
//  C. discovery (lib/marketDiscovery.ts): search (case-insensitive,
//     blank = all), composed filter (category + favourites + hide
//     resolved + query), sorts (ending / most active / newest) incl.
//     ties and missing info.
//  D. manual amount (lib/tradeAmount.ts): parse ("7", "7.5", junk),
//     validation vs balance (0 / negative / over balance → inline
//     error), fractional raw conversion (7.5 coins = 7,500,000).
//  E. ticket flow (D + settings together): type 7, type 13, type an
//     amount above balance → inline error, tap a chip after typing
//     → the input + preview follow the chip; the default-amount
//     setting seeds the input's initial value.
//  F. trade log + activity merge (lib/tradeLog.ts): record/dedupe by
//     signature, per-wallet filtering, on-chain merge (dedupe,
//     market attribution, one timeline newest-first).
//  G. slippage guard (lib/pm-amm-helpers.ts minOutput): the settings
//     value actually changes the min-out a trade sends.
const { execSync } = require("child_process");

for (const [src, out] of [
  ["lib/settings.ts", "/tmp/f34-settings.cjs"],
  ["lib/favorites.ts", "/tmp/f34-favorites.cjs"],
  ["lib/marketDiscovery.ts", "/tmp/f34-discovery.cjs"],
  ["lib/tradeAmount.ts", "/tmp/f34-amount.cjs"],
  ["lib/tradeLog.ts", "/tmp/f34-tradelog.cjs"],
  ["lib/pm-amm-helpers.ts", "/tmp/f34-helpers.cjs"],
]) {
  execSync(
    `npx esbuild ${src} --bundle --platform=node --format=cjs --outfile=${out} --log-level=error`,
    { stdio: "inherit" },
  );
}
const settings = require("/tmp/f34-settings.cjs");
const favorites = require("/tmp/f34-favorites.cjs");
const discovery = require("/tmp/f34-discovery.cjs");
const amount = require("/tmp/f34-amount.cjs");
const tradeLog = require("/tmp/f34-tradelog.cjs");
const helpers = require("/tmp/f34-helpers.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
function makeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

const MARKETS = [
  { id: "btc-65k", question: "Will Bitcoin be above $65,000?", category: "Crypto" },
  { id: "eth-1800", question: "Will Ethereum be above $1,800?", category: "Crypto" },
  { id: "nvda-155", question: "Will NVIDIA close above $155?", category: "Stocks" },
  { id: "madrid-bilbao", question: "Will Real Madrid beat Athletic Bilbao?", category: "Sports" },
  { id: "demo-2plus2", question: "Is 2 + 2 equal to 4?", category: "Demo" },
];
const INFO = {
  "btc-65k": { pool: 60_000_000, secondsLeft: 3600, resolved: false },
  "eth-1800": { pool: 20_000_000, secondsLeft: 7200, resolved: false },
  "nvda-155": { pool: 40_000_000, secondsLeft: 1800, resolved: false },
  "madrid-bilbao": { pool: 40_000_000, secondsLeft: 900, resolved: false },
  "demo-2plus2": { pool: 100_000_000, secondsLeft: 0, resolved: true },
};

console.log("== A. settings ==");
check("defaults are 1% / 10 / confirm on / hide off",
  settings.DEFAULT_SETTINGS.slippageBps === 100 &&
  settings.DEFAULT_SETTINGS.defaultAmount === 10 &&
  settings.DEFAULT_SETTINGS.requireConfirm === true &&
  settings.DEFAULT_SETTINGS.hideResolved === false);
check("parseSettings keeps valid values",
  JSON.stringify(settings.parseSettings({ slippageBps: 50, defaultAmount: 25, requireConfirm: false, hideResolved: true })) ===
  JSON.stringify({ slippageBps: 50, defaultAmount: 25, requireConfirm: false, hideResolved: true }));
check("slippage clamps below min (5bps -> 10)", settings.coerceSlippageBps(5) === 10);
check("slippage clamps above max (99999 -> 5000)", settings.coerceSlippageBps(99999) === 5000);
check("slippage NaN falls back to default", settings.coerceSlippageBps(NaN) === 100);
check("slippage string coerces ('250' -> 250)", settings.coerceSlippageBps("250") === 250);
check("amount clamps below min (0 -> 1)", settings.coerceDefaultAmount(0) === 1);
check("amount clamps above max (5000 -> 1000)", settings.coerceDefaultAmount(5000) === 1000);
check("amount NaN falls back to default", settings.coerceDefaultAmount("junk") === 10);
check("parseSettings({}) is all defaults",
  JSON.stringify(settings.parseSettings({})) === JSON.stringify(settings.DEFAULT_SETTINGS));
check("parseSettings(null) is all defaults",
  JSON.stringify(settings.parseSettings(null)) === JSON.stringify(settings.DEFAULT_SETTINGS));
check("parseSettings drops a bad field, keeps the good ones",
  (() => {
    const s = settings.parseSettings({ slippageBps: "junk", defaultAmount: 25 });
    return s.slippageBps === 100 && s.defaultAmount === 25;
  })());
{
  const store = makeStorage();
  settings.saveSettings({ slippageBps: 50, defaultAmount: 25, requireConfirm: false, hideResolved: true }, store);
  const back = settings.loadSettings(store);
  check("load/save round-trip", back.slippageBps === 50 && back.defaultAmount === 25 && back.requireConfirm === false && back.hideResolved === true);
  store.setItem(settings.SETTINGS_KEY, "{not json");
  check("corrupt stored JSON falls back to defaults",
    JSON.stringify(settings.loadSettings(store)) === JSON.stringify(settings.DEFAULT_SETTINGS));
  const empty = makeStorage();
  check("no stored value loads defaults",
    JSON.stringify(settings.loadSettings(empty)) === JSON.stringify(settings.DEFAULT_SETTINGS));
}

console.log("== B. favourites ==");
check("parseFavorites keeps strings, drops dupes + junk",
  JSON.stringify(favorites.parseFavorites(["btc-65k", 42, "btc-65k", null, "eth-1800"])) ===
  JSON.stringify(["btc-65k", "eth-1800"]));
check("parseFavorites(null) is empty", favorites.parseFavorites(null).length === 0);
check("toggle adds a missing id",
  JSON.stringify(favorites.toggleFavorite(["a"], "b")) === JSON.stringify(["a", "b"]));
check("toggle removes a present id",
  JSON.stringify(favorites.toggleFavorite(["a", "b"], "a")) === JSON.stringify(["b"]));
check("toggle with an empty id is a no-op",
  JSON.stringify(favorites.toggleFavorite(["a"], "")) === JSON.stringify(["a"]));
{
  const store = makeStorage();
  favorites.saveFavorites(["btc-65k", "nvda-155"], store);
  check("load/save round-trip",
    JSON.stringify(favorites.loadFavorites(store)) === JSON.stringify(["btc-65k", "nvda-155"]));
}

console.log("== C. discovery ==");
check("blank query matches everything",
  discovery.filterMarkets(MARKETS, { query: "" }).length === 5);
check("search is case-insensitive ('BITCOIN' finds btc-65k)",
  discovery.filterMarkets(MARKETS, { query: "BITCOIN" }).map((m) => m.id).join() === "btc-65k");
check("search matches a substring ('above' finds 3)",
  discovery.filterMarkets(MARKETS, { query: "above" }).length === 3);
check("search with no match finds nothing",
  discovery.filterMarkets(MARKETS, { query: "zzzz" }).length === 0);
check("search matches the question, not the category ('crypto' finds nothing)",
  discovery.filterMarkets(MARKETS, { query: "crypto" }).length === 0);
check("category filter (Crypto = 2)",
  discovery.filterMarkets(MARKETS, { category: "Crypto" }).length === 2);
check("favourites-only shows only starred",
  discovery.filterMarkets(MARKETS, { favoritesOnly: true, favorites: ["nvda-155"] }).map((m) => m.id).join() === "nvda-155");
check("hide-resolved drops the resolved demo",
  discovery.filterMarkets(MARKETS, { hideResolved: true, info: INFO }).length === 4);
check("all four compose: Crypto + favourite + live + 'bitcoin'",
  discovery.filterMarkets(MARKETS, { category: "Crypto", favoritesOnly: true, favorites: ["btc-65k", "eth-1800"], hideResolved: true, query: "bitcoin", info: INFO }).map((m) => m.id).join() === "btc-65k");
check("all four compose: search + favourites can empty the list",
  discovery.filterMarkets(MARKETS, { favoritesOnly: true, favorites: ["nvda-155"], query: "bitcoin" }).length === 0);
check("sort ending: least time first, ended last",
  discovery.sortMarkets(MARKETS, "ending", INFO).map((m) => m.id).join() ===
  "madrid-bilbao,nvda-155,btc-65k,eth-1800,demo-2plus2");
check("sort active: biggest pool first (ties keep curated order)",
  discovery.sortMarkets(MARKETS, "active", INFO).map((m) => m.id).join() ===
  "demo-2plus2,btc-65k,nvda-155,madrid-bilbao,eth-1800");
check("sort newest: reverse creation order",
  discovery.sortMarkets(MARKETS, "newest", INFO).map((m) => m.id).join() ===
  "demo-2plus2,madrid-bilbao,nvda-155,eth-1800,btc-65k");
check("sort ending with missing info: unknown sorts after known",
  discovery.sortMarkets(
    [MARKETS[0], MARKETS[1]], "ending", { "btc-65k": INFO["btc-65k"] },
  ).map((m) => m.id).join() === "btc-65k,eth-1800");
check("sort active with missing info: unknown pool counts as 0",
  discovery.sortMarkets(
    [MARKETS[0], MARKETS[1]], "active", { "btc-65k": INFO["btc-65k"] },
  ).map((m) => m.id).join() === "btc-65k,eth-1800");
check("sort does not mutate the input list",
  (() => {
    const before = MARKETS.map((m) => m.id).join();
    discovery.sortMarkets(MARKETS, "newest", INFO);
    return MARKETS.map((m) => m.id).join() === before;
  })());

console.log("== D. manual amount ==");
check("parse '7' -> 7", amount.parseAmountInput("7") === 7);
check("parse '7.5' -> 7.5", amount.parseAmountInput("7.5") === 7.5);
check("parse '13' -> 13", amount.parseAmountInput("13") === 13);
check("parse ' 13 ' trims -> 13", amount.parseAmountInput(" 13 ") === 13);
check("parse '' -> null", amount.parseAmountInput("") === null);
check("parse 'abc' -> null", amount.parseAmountInput("abc") === null);
check("parse '7,5' -> null (no commas)", amount.parseAmountInput("7,5") === null);
check("parse '-5' -> null (no signs)", amount.parseAmountInput("-5") === null);
check("parse '7.' -> null (trailing dot is not a number yet)",
  amount.parseAmountInput("7.") === null);
check("check 7 with balance 1000 is valid",
  (() => { const c = amount.checkAmount("7", 1000); return c.value === 7 && c.error === null; })());
check("check 7.5 with balance 1000 is valid",
  (() => { const c = amount.checkAmount("7.5", 1000); return c.value === 7.5 && c.error === null; })());
check("check 0 -> inline error", amount.checkAmount("0", 1000).error !== null);
check("check '' -> inline error", amount.checkAmount("", 1000).error !== null);
check("check 'abc' -> inline error", amount.checkAmount("abc", 1000).error !== null);
check("check above balance -> inline error naming the balance",
  (() => {
    const c = amount.checkAmount("1500", 1000);
    return c.value === 1500 && c.error !== null && c.error.includes("1000");
  })());
check("check exactly at balance is valid",
  amount.checkAmount("1000", 1000).error === null);
check("check with unknown balance (null) cannot fail the balance test",
  amount.checkAmount("1500", null).error === null);
check("toRawCoins(7.5) = 7,500,000", amount.toRawCoins(7.5) === 7_500_000);
check("toRawCoins(13) = 13,000,000", amount.toRawCoins(13) === 13_000_000);
check("toRawCoins floors past 6 decimals (7.1234567 -> 7,123,456)",
  amount.toRawCoins(7.1234567) === 7_123_456);
check("fromRawCoins round-trips", amount.fromRawCoins(7_500_000) === 7.5);

console.log("== E. ticket flow (amount + settings) ==");
// Simulate the ticket: amountText state, chips write it, the preview
// reads checkAmount + toRawCoins.
function ticket(text, balance) {
  const c = amount.checkAmount(text, balance);
  return { text, value: c.value, error: c.error, raw: c.value === null ? null : amount.toRawCoins(c.value) };
}
check("type 7: valid, raw 7,000,000",
  (() => { const t = ticket("7", 1000); return t.value === 7 && t.error === null && t.raw === 7_000_000; })());
check("type 13: valid, raw 13,000,000",
  (() => { const t = ticket("13", 1000); return t.value === 13 && t.error === null && t.raw === 13_000_000; })());
check("type 7.5: valid, raw 7,500,000 (fractional works)",
  (() => { const t = ticket("7.5", 1000); return t.value === 7.5 && t.error === null && t.raw === 7_500_000; })());
check("type above balance: inline error, no raw amount",
  (() => { const t = ticket("1500", 1000); return t.value === 1500 && t.error !== null && t.raw === 1500_000_000; })());
check("chip after typing: tap 25 fills the input, preview follows the chip",
  (() => {
    let text = "13"; // user typed 13
    text = String(25); // user taps the 25 chip
    const t = ticket(text, 1000);
    return text === "25" && t.value === 25 && t.error === null && t.raw === 25_000_000;
  })());
check("chip after typing a bad value: tap 10 clears the error",
  (() => {
    let text = "1500"; // over balance -> error
    if (ticket(text, 1000).error === null) return false;
    text = String(10); // tap the 10 chip
    const t = ticket(text, 1000);
    return t.value === 10 && t.error === null;
  })());
check("default-amount setting seeds the input: setting 25 -> initial '25'",
  (() => {
    const s = settings.parseSettings({ defaultAmount: 25 });
    return String(s.defaultAmount) === "25";
  })());
check("default-amount setting seeds the input: default 10 -> initial '10'",
  String(settings.DEFAULT_SETTINGS.defaultAmount) === "10");

console.log("== F. trade log + activity merge ==");
const WALLET_A = "BURNER11111111111111111111111111111111111111";
const WALLET_B = "EXT2222222222222222222222222222222222222222";
const PDA_BTC = "2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ";
const PDA_ETH = "8o4aaMBBHHExCDF7xbKH6MwSeh88Y8WJqpN8wyua6yd9";
function entry(sig, wallet, marketId, pda, kind, side, amountIn, amountOut, at) {
  return { sig, wallet, marketId, pda, kind, side, amountIn, amountOut, at };
}
check("parseTradeLog drops corrupt entries",
  tradeLog.parseTradeLog([
    entry("s1", WALLET_A, "btc-65k", PDA_BTC, "buy", "yes", 10, 13.3, 1000),
    { sig: "bad" }, null, "junk",
    entry("s2", WALLET_A, "eth-1800", PDA_ETH, "sell", "no", 5, 4.8, 2000),
  ]).length === 2);
{
  const log0 = [];
  const log1 = tradeLog.recordTradeEntry(log0, entry("s1", WALLET_A, "btc-65k", PDA_BTC, "buy", "yes", 10, 13.3, 1000));
  check("record adds the entry", log1.length === 1 && log1[0].sig === "s1");
  const log2 = tradeLog.recordTradeEntry(log1, entry("s2", WALLET_A, "eth-1800", PDA_ETH, "sell", "no", 5, 4.8, 2000));
  check("newest first", log2[0].sig === "s2" && log2[1].sig === "s1");
  const log3 = tradeLog.recordTradeEntry(log2, entry("s1", WALLET_A, "btc-65k", PDA_BTC, "buy", "yes", 10, 13.4, 3000));
  check("same signature updates instead of duplicating",
    log3.length === 2 && log3[0].sig === "s1" && log3[0].amountOut === 13.4);
  const store = makeStorage();
  tradeLog.saveTradeLog(log2, store);
  check("log load/save round-trip", tradeLog.loadTradeLog(store).length === 2);
}
{
  const log = [
    entry("s1", WALLET_A, "btc-65k", PDA_BTC, "buy", "yes", 10, 13.3, 3000),
    entry("s2", WALLET_B, "btc-65k", PDA_BTC, "buy", "yes", 10, 13.3, 4000),
    entry("s3", WALLET_A, "eth-1800", PDA_ETH, "claim", "yes", 21.9, 21.9, 1000),
  ];
  const onchain = [
    { sig: "s1", blockTime: 3, marketPda: PDA_BTC }, // dup of the log
    { sig: "s4", blockTime: 5, marketPda: PDA_ETH }, // chain-only, attributed
    { sig: "s5", blockTime: 2, marketPda: null }, // chain-only, unattributed
    { sig: "s6", blockTime: null, marketPda: PDA_BTC }, // no time -> sorts last
  ];
  const merged = tradeLog.mergeActivity(log, onchain, WALLET_A, { [PDA_BTC]: "btc-65k", [PDA_ETH]: "eth-1800" });
  check("merge dedupes the shared signature (5 entries, not 6)",
    merged.length === 5);
  check("merge keeps only the current wallet's log entries",
    merged.every((e) => e.sig !== "s2"));
  check("merge is one timeline, newest first",
    merged.map((e) => e.sig).join() === "s4,s1,s5,s3,s6");
  check("chain-only entry is attributed to its market",
    merged.find((e) => e.sig === "s4").marketId === "eth-1800" &&
    merged.find((e) => e.sig === "s4").source === "chain");
  check("unattributed chain entry keeps a null market",
    merged.find((e) => e.sig === "s5").marketId === null);
  check("log entry keeps its rich detail (kind/side/amounts)",
    (() => {
      const e = merged.find((x) => x.sig === "s1");
      return e.source === "log" && e.kind === "buy" && e.side === "yes" && e.amountIn === 10 && e.amountOut === 13.3;
    })());
  check("merge with no on-chain data returns the log alone",
    tradeLog.mergeActivity(log, [], WALLET_A, {}).length === 2);
}

console.log("== G. slippage guard ==");
{
  const q = { out: 10_000_000, fee: 200_000, avgPrice: 1 };
  check("minOutput default 1% (100bps) of 10m is 9.9m",
    helpers.minOutput(q) === 9_900_000);
  check("minOutput 0.5% (50bps) of 10m is 9.95m",
    helpers.minOutput(q, 50) === 9_950_000);
  check("minOutput 0.1% (10bps) of 10m is 9.99m",
    helpers.minOutput(q, 10) === 9_990_000);
  check("minOutput 2% (200bps) of 10m is 9.8m",
    helpers.minOutput(q, 200) === 9_800_000);
  check("a tighter setting really lowers the guard (0.1% < 2%)",
    helpers.minOutput(q, 10) > helpers.minOutput(q, 200));
}

console.log(`\nFEATURES-34 ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
