// §36 P1 regression test — click-test findings (3 Dec 20:19-20:40 WITA).
// Run AFTER `npm run build`: node scripts/test-p1-36.cjs
//
// What it proves (no network needed — pure logic + source + build output):
//  1. hide-resolved pre-price (lib/marketDiscovery.preLoadResolved): an
//     ended market / a latched-resolved market hides before the first
//     live read; a live market never hides; endsAt 0 (round) never hides.
//  2. Phantom-missing message (lib/externalWallet + bridge + header):
//     the connect failure is recorded (notInstalled), the popover shows
//     "is not installed in this browser" + the install link, and a
//     fresh attempt / successful connect clears it.
//  3. Sticky trade bar (MarketClient + globals.css + build output): the
//     bar renders under the ticket's own condition on a live market,
//     CSS shows it at <=640px, and the built btc-65k page contains it.
//  4. Activity bounded/progressive (lib/activityFetch + positions page):
//     per-call timeouts, only unknown signatures fetched, max 10 per
//     load, progressive merge after each chunk, local log first.
//  5. Preview vs execution (MarketClient): the first confirm tap
//     re-quotes fresh and shows the fresh shares; the investigation
//     JSON pins the measured error sizes (decay/caching/poll < 0.1
//     shares, one other trade > 4 shares).
//  6. Minors: picks loading state (no 0.0), daily rotation (never an
//     expired market), no 50/50 placeholder, sort persisted, favicon.ico
//     served, round searchable, countdown link stable (memo + leaf chip
//     + fixed-width chip).
//  7. No Indonesian user-visible strings in the built home/detail/
//     positions HTML.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const YESNO = path.resolve(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(YESNO, p), "utf8");

for (const [src, out] of [
  ["lib/marketDiscovery.ts", "/tmp/p1-discovery.cjs"],
  ["lib/activityFetch.ts", "/tmp/p1-activity.cjs"],
  ["lib/externalWallet.ts", "/tmp/p1-extwallet.cjs"],
]) {
  execSync(
    `npx esbuild ${src} --bundle --platform=node --format=cjs --outfile=${out} --log-level=error`,
    { stdio: "inherit", cwd: YESNO },
  );
}
const discovery = require("/tmp/p1-discovery.cjs");
const activity = require("/tmp/p1-activity.cjs");
const extWallet = require("/tmp/p1-extwallet.cjs");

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

const NOW_MS = Date.parse("2026-12-03T21:30:00+08:00"); // 3 Dec 2026, 21:30 WITA
const NOW_SEC = Math.floor(NOW_MS / 1000);

async function main() {
  console.log("1. hide-resolved pre-price — preLoadResolved");
  {
    const f = discovery.preLoadResolved;
    check("ended market (endsAt past) hides pre-price", f({ endsAt: NOW_SEC - 3600 }, false, NOW_MS) === true);
    check("live market (endsAt future) never hides", f({ endsAt: NOW_SEC + 3600 }, false, NOW_MS) === false);
    check("latched-resolved live market hides (exact, from an earlier read)", f({ endsAt: NOW_SEC + 3600 }, true, NOW_MS) === true);
    check("round (endsAt 0) never hides pre-price", f({ endsAt: 0 }, false, NOW_MS) === false);
    check("endsAt exactly now hides (trading has ended)", f({ endsAt: NOW_SEC }, false, NOW_MS) === true);
    // The rule also keeps ended markets out of the "Live now" strip
    // before the first poll (same as after it): the static home HTML
    // must not show the ended demo market as a live card.
    const homeHtml = read("out/index.html");
    const liveQs = [...homeHtml.matchAll(/class="live-card"[\s\S]*?live-q">(.*?)<\/span>/g)].map((m) => m[1]);
    check("built Live strip has no ended demo card", !liveQs.some((q) => q.includes("2 + 2")), `live: ${liveQs.join(" | ")}`);
    check("built Live strip is not empty (daily + ending-soon still live)", liveQs.length >= 1, `live: ${liveQs.join(" | ")}`);
  }

  console.log("2. Phantom-missing message — connect-error state machine");
  {
    check("initial state has no connect error", extWallet.getExternalSnapshot().connectError === null);
    extWallet.setConnectError("Phantom", true);
    const err = extWallet.getExternalSnapshot().connectError;
    check("setConnectError records wallet + notInstalled", err !== null && err.walletName === "Phantom" && err.notInstalled === true, JSON.stringify(err));
    extWallet.clearConnectError();
    check("clearConnectError clears it", extWallet.getExternalSnapshot().connectError === null);
    extWallet.setConnectError("Solflare", false);
    check("non-install failure records notInstalled false", extWallet.getExternalSnapshot().connectError?.notInstalled === false);
    extWallet.requestConnectWallet();
    check("a fresh connect attempt clears the error", extWallet.getExternalSnapshot().connectError === null);
    extWallet.setConnectError("Phantom", true);
    extWallet.registerAdapter(null);
    check("disconnect/back-to-burner clears the error", extWallet.getExternalSnapshot().connectError === null);
    const bridge = read("lib/WalletAdapterBridge.tsx");
    check("bridge passes onError to WalletProvider", bridge.includes("onError={onError}"));
    check("bridge classifies not-ready as not-installed", /not\\s\?ready\|not installed/i.test(bridge));
    check("bridge records the failure in the shared store", bridge.includes("setConnectError("));
    const header = read("lib/HeaderWallet.tsx");
    check("popover says the wallet is not installed", header.includes("is not installed in this browser"));
    check("popover links the Phantom install page", header.includes("https://phantom.com/download"));
    check("popover links the Solflare install page", header.includes("https://solflare.com/download"));
    check("popover failure is a role=alert", header.includes('role="alert"'));
    check("popover offers a Dismiss", header.includes("Dismiss"));
  }

  console.log("3. Sticky trade bar — renders with the ticket, visible <=640px");
  {
    const mc = read("app/market/[id]/MarketClient.tsx");
    const guard = "!resolved && !expired && !roundStaleNoView";
    const guardCount = mc.split(guard).length - 1;
    check("ticket and bar share ONE guard (bar can never vanish from a live market)", guardCount === 2, `found ${guardCount}`);
    check("bar has Buy YES / Buy NO that scroll to the ticket", mc.includes('className="trade-bar"') && mc.includes("Buy YES") && mc.includes("Buy NO") && mc.includes("scrollToTicket()"));
    check("bar shows the live price, not a fake one", mc.includes('className="trade-bar-price"'));
    const css = read("app/globals.css");
    check("CSS hides the bar by default", /\.trade-bar \{\s*\n?\s*display: none;/.test(css));
    check("CSS shows the bar at <=640px", /@media \(max-width: 640px\) \{\s*\n?\s*\.trade-bar \{ display: block;/.test(css));
    check("CSS shows the spacer at <=640px (content not covered)", css.includes(".trade-bar-spacer { display: block; }"));
    const built = read("out/market/btc-65k.html");
    check("built live market page contains the trade bar", built.includes("trade-bar"));
    check("built live market page contains the bar price", built.includes("trade-bar-price"));
  }

  console.log("4. Activity bounded/progressive — activityFetch + positions page");
  {
    check("signatures timeout is 10s", activity.ACTIVITY_SIGS_TIMEOUT_MS === 10_000);
    check("one-transaction timeout is 8s", activity.ACTIVITY_TX_TIMEOUT_MS === 8_000);
    check("max 10 transaction fetches per load", activity.ACTIVITY_MAX_TX_FETCH === 10);
    check("chunks of 5 (matches the old concurrency)", activity.ACTIVITY_TX_CONCURRENCY === 5);
    const logged = new Set(["sig-logged-1", "sig-logged-2"]);
    check("unknownSigs skips logged signatures", JSON.stringify(activity.unknownSigs(["sig-logged-1", "sig-new-1", "sig-logged-2", "sig-new-2"], logged)) === JSON.stringify(["sig-new-1", "sig-new-2"]));
    check("unknownSigs caps at 10", activity.unknownSigs(Array.from({ length: 25 }, (_, i) => `sig-${i}`), new Set()).length === 10);
    const fast = await activity.withTimeout(Promise.resolve(42), 1000, "fast");
    check("withTimeout passes a fast value through", fast === 42);
    let timedOut = false;
    try {
      await activity.withTimeout(new Promise(() => {}), 50, "slow-test");
    } catch (e) {
      timedOut = /timed out after 50ms/.test(e.message);
    }
    check("withTimeout rejects a hung call after the timeout", timedOut);
    const pos = read("app/positions/page.tsx");
    check("positions races the signatures list against a timeout", pos.includes("withTimeout(") && pos.includes("ACTIVITY_SIGS_TIMEOUT_MS"));
    check("positions races each transaction against a timeout", pos.includes("ACTIVITY_TX_TIMEOUT_MS"));
    check("positions fetches only unknown signatures", pos.includes("unknownSigs("));
    check("positions merges progressively inside the chunk loop", /for \(let i = 0; i < toFetch\.length; i \+= ACTIVITY_TX_CONCURRENCY\)[\s\S]*?setActivity\(mergeActivity\(local, onchain/.test(pos));
    // §38 — the old check ("Local entries first") asserted the refresh
    // reset the list to local-only at its start. That reset is exactly
    // what dropped every on-chain-only entry on one failed RPC read
    // (the §37 click-test's 2 Dec trades), so the refresh now starts
    // from the entries already loaded — local log + kept on-chain —
    // and a failed refresh drops nothing (see test-round-38 §3).
    check("positions refresh starts from the entries already loaded", pos.includes("mergeActivity(local, onchainRef.current, walletAddr, pdaToId)"));
    check("positions shows a still-reading line while loading with entries", pos.includes("Still reading older on-chain history…"));
    check("positions notes when the fetch was capped", pos.includes("Only the newest on-chain trades were checked"));
  }

  console.log("5. Preview vs execution — fresh re-quote on the confirm tap");
  {
    const mc = read("app/market/[id]/MarketClient.tsx");
    check("first confirm tap re-reads the market before arming", /onBuyClick[\s\S]*?fetchMarketViews\(\[pda\]\)[\s\S]*?setConfirmArmed\(true\)/.test(mc));
    check("confirm step shows the fresh shares", mc.includes("Live price checked just now"));
    check("fresh quote note clears when the trade changes", mc.includes("setFreshQuoteNote(null)"));
    check("doBuy still re-quotes fresh before sending", mc.includes("Re-quote from a FRESH on-chain read right before sending"));
    const inv = JSON.parse(read("../hidden_files/quote-investigation-36-2026-12-03.json"));
    const r = inv.otherTrader["round-137"];
    const b = inv.otherTrader["btc-65k"];
    check("investigation: 60s decay moves the quote < 0.1 shares (round)", Math.abs(inv.decay["round-137"].quotePlus60s - inv.decay["round-137"].quoteNow) < 0.1, JSON.stringify(inv.decay["round-137"]));
    check("investigation: 60s decay moves the quote < 0.1 shares (btc-65k)", Math.abs(inv.decay["btc-65k"].quotePlus60s - inv.decay["btc-65k"].quoteNow) < 0.1);
    check("investigation: cached-state overstatement < 0.1 shares", Math.abs(inv.cached["round-137"].cachedQuoteAtPlus60s - inv.cached["round-137"].freshQuoteAtPlus60s) < 0.1);
    check("investigation: one other 10-coin NO buy moves the YES quote > 4 shares (round)", r.quoteAfterOneNoBuy - r.quoteBefore > 4, `${r.quoteBefore} -> ${r.quoteAfterOneNoBuy}`);
    check("investigation: one other 10-coin NO buy moves the YES quote > 4 shares (btc-65k)", b.quoteAfterOneNoBuy - b.quoteBefore > 4, `${b.quoteBefore} -> ${b.quoteAfterOneNoBuy}`);
    check("investigation: btc-65k at 71.5% quotes ~12.9 (the click-test preview)", Math.abs(b.quoteBefore - 12.9) < 0.2, `got ${b.quoteBefore}`);
  }

  console.log("6. Minors");
  {
    // 6a. Your picks loading state.
    const home = read("app/page.tsx");
    check("picks total is pending while any pick has no price", home.includes("picksValuePending") && home.includes("pickRows.some((r) => r.gross === null)"));
    check("slip shows a loading line, never 0.0, while prices load", home.includes("Reading the latest prices…"));
    // 6b. Daily rotation.
    const d = discovery.selectDailyMarket;
    const live = [
      { id: "btc-65k", category: "Crypto", pda: "PDA1", endsAt: NOW_SEC + 5 * 86400 },
      { id: "eth-1800", category: "Crypto", pda: "PDA2", endsAt: NOW_SEC + 5 * 86400 },
      { id: "sol-80", category: "Crypto", pda: "PDA3", endsAt: NOW_SEC + 5 * 86400 },
      { id: "xrp-1", category: "Crypto", pda: "PDA4", endsAt: NOW_SEC + 5 * 86400 },
    ];
    const expiredDaily = { id: "btc-daily-61000", category: "Crypto", pda: "PDA5", endsAt: 1796212824 };
    check("expired btc-daily-61000 is NEVER today's market", d([...live, expiredDaily], NOW_MS) !== null && d([...live, expiredDaily], NOW_MS).id !== "btc-daily-61000");
    check("same local day picks the same market", d(live, NOW_MS)?.id === d(live, NOW_MS + 3600_000)?.id);
    check("consecutive days rotate (4 candidates)", d(live, NOW_MS)?.id !== d(live, NOW_MS + 86400_000)?.id);
    check("resolved markets are excluded", d(live, NOW_MS, new Set([d(live, NOW_MS).id]))?.id !== d(live, NOW_MS).id);
    check("non-Crypto markets are excluded", d([{ id: "madrid-bilbao", category: "Sports", pda: "PDA9", endsAt: NOW_SEC + 86400 }], NOW_MS) === null);
    check("no live market -> null (section hides)", d([], NOW_MS) === null && d([expiredDaily], NOW_MS) === null);
    check("home no longer hardcodes btc-daily-61000 as the daily", !/const daily = CURATED_MARKETS\.find\(\(m\) => m\.id === "btc-daily-61000"\)/.test(home) && home.includes("selectDailyMarket("));
    // 6c. No 50/50 placeholder on market pages.
    const mc = read("app/market/[id]/MarketClient.tsx");
    check("market page gates displayed prices on a real price (hasPrice)", mc.includes("const hasPrice = state != null"));
    check("price line shows a loading state without a price", mc.includes('"Loading live price…"'));
    check("trade-bar price shows a loading state without a price", /trade-bar-price[\s\S]*?Loading live price…/.test(mc));
    const built65 = read("out/market/btc-65k.html");
    check("built market page shows a loading price, not a seed 50/50", built65.includes("Loading live price") && !built65.includes("Price now:"));
    // 6d. Sort persisted.
    const store = makeStorage();
    check("sort defaults to ending", discovery.loadSort(store) === "ending");
    discovery.saveSort("active", store);
    check("sort round-trips through storage", discovery.loadSort(store) === "active");
    check("corrupt sort falls back to ending", discovery.parseSort("bogus") === "ending" && discovery.parseSort(null) === "ending");
    check("home initialises sort from storage", home.includes("useState<SortKey>(() => loadSort())"));
    check("home saves sort on change", home.includes("saveSort(sort)"));
    // 6e. favicon.ico served.
    const ico = fs.readFileSync(path.join(YESNO, "out/favicon.ico"));
    check("built favicon.ico exists and is non-trivial", ico.length > 1000, `${ico.length} bytes`);
    check("favicon.ico has ICO magic bytes", ico[0] === 0 && ico[1] === 0 && ico[2] === 1 && ico[3] === 0);
    check("favicon.ico carries 3 sizes (16/32/48)", ico[4] === 3);
    // 6f. Round searchable.
    const roundQ = "Will Bitcoin be UP or DOWN in the next 15 minutes?";
    check('matchesQuery finds the round on "UP or DOWN"', discovery.matchesQuery({ id: "btc-updown-15m", question: roundQ, category: "Crypto" }, "UP or DOWN"));
    check('matchesQuery finds the round on "bitcoin"', discovery.matchesQuery({ id: "btc-updown-15m", question: roundQ, category: "Crypto" }, "bitcoin"));
    check('matchesQuery does not match the round on "ethereum"', !discovery.matchesQuery({ id: "btc-updown-15m", question: roundQ, category: "Crypto" }, "ethereum"));
    const synth = { id: "btc-updown-15m", question: roundQ, category: "Crypto" };
    const found = discovery.filterMarkets([synth, { id: "btc-65k", question: "Will Bitcoin be above $65,000?", category: "Crypto" }], { query: "up or down", info: {} });
    check("filterMarkets includes the live round for a matching query", found.some((m) => m.id === "btc-updown-15m"));
    check("home adds the live round to the feed on a matching query", home.includes("roundSearchMarket") && home.includes("matchesQuery(roundMarket, query)"));
    // 6g. Countdown link stable.
    const chip = read("lib/CountdownChip.tsx");
    check("countdown tick lives in its own leaf component", chip.includes("useNow()") && chip.includes("export function CountdownChip"));
    const useNowCount = (home.match(/useNow\(\)/g) || []).length;
    check("home calls useNow() exactly once (its own clock, not per card)", useNowCount === 1, `found ${useNowCount}`);
    check("LiveCard is memoised (tick cannot re-render the link)", home.includes("const LiveCard = memo(function LiveCard"));
    check("MiniCard is memoised", home.includes("const MiniCard = memo(function MiniCard"));
    check("cards use the leaf chip, not their own clock", !/function MarketCard[\s\S]*?const now = useNow\(\)/.test(home) && home.includes("<CountdownChip"));
    const css = read("app/globals.css");
    check("countdown chip uses tabular-nums (no digit jitter)", css.includes("font-variant-numeric: tabular-nums; min-width: 12ch;"));
  }

  console.log("7. No Indonesian user-visible strings in built HTML");
  {
    const words = ["Samarinda", "WITA", "Indonesia", "pasar", "dompet", "koin", "menang", "Harga", "Berakhir", "Beli", "Jual", "Klaim"];
    for (const file of ["out/index.html", "out/market/btc-65k.html", "out/positions.html"]) {
      const html = read(file);
      const hits = words.filter((w) => new RegExp(`\\b${w}\\b`, "i").test(html));
      check(`${file}: no Indonesian strings`, hits.length === 0, `hits: ${hits.join(", ")}`);
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
