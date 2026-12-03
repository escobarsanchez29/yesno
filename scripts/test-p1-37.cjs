// §37 P1 regression test — click-test §36 leftovers (3 Dec 21:22-21:52 WITA).
// Run AFTER `npm run build`: node scripts/test-p1-37.cjs
//
// What it proves (no network needed — pure logic + source + build output):
//  1. Phantom not-installed (item 4): the connect failure is recorded in
//     the shared store AND the popover renders it. The §36 fix recorded
//     the failure only in the adapter's onError — which NEVER fires for
//     a not-installed wallet in this adapter version (the provider's
//     auto-connect effect returns early unless readyState is
//     Installed/Loadable, and the modal's select() never calls
//     connect()). The bridge now records it from the selected wallet's
//     own readyState (NotDetected/Unsupported after a connect attempt
//     this session), the popover ignores the modal's mousedowns (portal
//     outside the wrapper) and stays up while a failure is recorded.
//     The LIVE render proof (real headless Chrome, no extension: click
//     Phantom in the modal → popover shows the install message + link)
//     is scripts-adjacent: hidden_files/verify-p1-37-browser.cjs.
//  2. Round ticket default amount (item 5): the ticket's useState
//     initializer runs during hydration, when useSettings still returns
//     the SERVER snapshot (defaultAmount 10); the stored setting (25)
//     arrives only after hydration. Until the user edits the amount the
//     ticket follows the setting (defaultAmountText, pure + tested).
//  3. /positions Activity (item 6): the empty state only after the
//     first load completes (activitySectionState, pure + tested). The
//     positions list already had this right (posState "pending" →
//     "loaded" only on a successful read) — pinned here, unchanged.
//  4. Home strip (item 7): no card ever renders a seed 50% as a price
//     (skeleton whenever there is no view — the old `loading &&
//     !everLoaded` rule suppressed skeletons on repeat visits, so a
//     reload showed every card at a fake 50%), and the round card is
//     present from the first paint while the Worker is still being
//     checked ("Checking the latest round…" placeholder, also present
//     in the static HTML).
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const YESNO = path.resolve(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(YESNO, p), "utf8");

for (const [src, out] of [
  ["lib/externalWallet.ts", "/tmp/p137-extwallet.cjs"],
  ["lib/settings.ts", "/tmp/p137-settings.cjs"],
  ["lib/tradeAmount.ts", "/tmp/p137-tradeamount.cjs"],
  ["lib/activityFetch.ts", "/tmp/p137-activity.cjs"],
]) {
  execSync(
    `npx esbuild ${src} --bundle --platform=node --format=cjs --outfile=${out} --log-level=error`,
    { stdio: "inherit", cwd: YESNO },
  );
}
const extWallet = require("/tmp/p137-extwallet.cjs");
const settings = require("/tmp/p137-settings.cjs");
const tradeAmount = require("/tmp/p137-tradeamount.cjs");
const activity = require("/tmp/p137-activity.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
function makeStorage(obj = {}) {
  const m = new Map(Object.entries(obj));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

async function main() {
  console.log("1. Phantom not-installed — store + bridge + popover wiring");
  {
    // Store machine (same as §36, plus the pinned invariant below).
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
    check(
      "disconnect/back-to-burner clears the error (pinned §36 invariant)",
      extWallet.getExternalSnapshot().connectError === null,
    );
    // §37 — the bridge must NOT rely on that wipe: it records the
    // not-installed failure AFTER the registerAdapter(null) effect in
    // the same commit (effect declaration order in <Sync/>).
    const bridge = read("lib/WalletAdapterBridge.tsx");
    check("bridge passes onError to WalletProvider (fallback path)", bridge.includes("onError={onError}"));
    check("bridge classifies WalletNotReadyError by name", bridge.includes('err.name === "WalletNotReadyError"'));
    check(
      "bridge records a not-detected selection from readyState",
      bridge.includes("WalletReadyState.NotDetected") && bridge.includes("setConnectError("),
      "needs the readyState effect — onError alone never fires for a missing wallet",
    );
    const syncBody = bridge.slice(bridge.indexOf("function Sync()"), bridge.indexOf("export default function WalletAdapterBridge"));
    const registerIdx = syncBody.indexOf("registerAdapter(null)");
    const readyIdx = syncBody.indexOf("WalletReadyState.NotDetected");
    check(
      "readyState recording runs AFTER the registerAdapter(null) wipe in the same commit",
      registerIdx !== -1 && readyIdx !== -1 && registerIdx < readyIdx,
      `register@${registerIdx} ready@${readyIdx}`,
    );
    check(
      "recording is gated on a connect attempt this session (no mount nag)",
      syncBody.includes("connectAttempts === 0") && syncBody.includes("connectAttempts"),
    );
    check(
      "late extension injection clears a stale not-installed error",
      syncBody.includes("WalletReadyState.Installed") && syncBody.includes("clearConnectError()"),
    );
    // Header: the message must have somewhere to appear.
    const header = read("lib/HeaderWallet.tsx");
    check("popover says the wallet is not installed", header.includes("is not installed in this browser"));
    check("popover links the Phantom install page", header.includes("https://phantom.com/download"));
    check("popover links the Solflare install page", header.includes("https://solflare.com/download"));
    check("popover failure is a role=alert", header.includes('role="alert"'));
    check("popover offers a Dismiss", header.includes("Dismiss"));
    check(
      "popover ignores mousedowns inside the adapter modal (portal)",
      header.includes('t.closest(".wallet-adapter-modal")'),
    );
    const popoverDef = header.indexOf("popoverOpen = open || connectError !== null");
    const popoverUse = header.indexOf("{popoverOpen && (");
    const errBranch = header.indexOf("{connectError && (");
    check(
      "popover stays up while a failure is recorded (not only while open)",
      popoverDef !== -1 && popoverUse !== -1 && popoverDef < popoverUse,
    );
    check(
      "install message renders INSIDE the forced-open popover branch",
      errBranch !== -1 && popoverUse !== -1 && errBranch > popoverUse,
      "the message must be inside {popoverOpen && (...)} to survive the modal closing",
    );
  }

  console.log("2. Round ticket default amount — hydration gap + follow-the-setting");
  {
    // The gap itself: the first render (hydration) sees the server
    // snapshot — defaultAmount 10 — while the stored setting is 25.
    check("server defaults start the ticket at 10", settings.DEFAULT_SETTINGS.defaultAmount === 10);
    const stored = settings.loadSettings(
      makeStorage({ "yesno-settings-v1": JSON.stringify({ defaultAmount: 25 }) }),
    );
    check("stored setting is 25 (what the user actually chose)", stored.defaultAmount === 25);
    check(
      "first-render value (10) differs from the stored setting (25) — the bug",
      settings.DEFAULT_SETTINGS.defaultAmount !== stored.defaultAmount,
    );
    // The fix: untouched amounts follow the setting.
    const f = tradeAmount.defaultAmountText;
    check("untouched ticket follows the setting (10 -> 25)", f("10", 25, false) === "25");
    check("untouched ticket follows a changed setting (25 -> 50)", f("25", 50, false) === "50");
    check("touched ticket keeps the user's amount (10 stays 10)", f("10", 25, true) === "10");
    check("touched ticket keeps a typed fraction (7.5 stays 7.5)", f("7.5", 25, true) === "7.5");
    check("untouched ticket at the default stays put", f("25", 25, false) === "25");
    // Wiring in the ticket: the sync effect + the touched flag.
    const mc = read("app/market/[id]/MarketClient.tsx");
    check("ticket tracks whether the amount was touched", mc.includes("amountTouchedRef"));
    check(
      "ticket re-reads the setting while untouched",
      mc.includes("defaultAmountText(amountText, settings.defaultAmount, amountTouchedRef.current)"),
    );
    check(
      "chip taps mark the amount touched",
      mc.includes("amountTouchedRef.current = true;") && mc.includes("setAmountText(String(a))"),
    );
    const inputBlock = mc.slice(mc.indexOf('id="trade-amount"'), mc.indexOf('id="trade-amount"') + 600);
    check("typing marks the amount touched", inputBlock.includes("amountTouchedRef.current = true;"));
  }

  console.log("3. /positions Activity — empty state only after a confirmed read");
  {
    const f = activity.activitySectionState;
    check("not loaded + no entries -> loading (never empty)", f({ loaded: false, count: 0 }) === "loading");
    check("not loaded + entries known -> still loading", f({ loaded: false, count: 3 }) === "loading");
    check("loaded + no entries -> empty", f({ loaded: true, count: 0 }) === "empty");
    check("loaded + entries -> list", f({ loaded: true, count: 3 }) === "list");
    const pos = read("app/positions/page.tsx");
    check("page tracks whether the first Activity load completed", pos.includes("activityLoaded"));
    check("first load completion is set when the load settles", pos.includes("setActivityLoaded(true)"));
    // §38 — a pending background retry counts as still loading too
    // (see test-round-38 §3): after a failed first load the section
    // must not declare "No trades yet" while a retry is still to come.
    check(
      "Activity renders through activitySectionState",
      pos.includes("activitySectionState({ loaded: activityLoaded && !activityRetryPending, count: activity.length })"),
    );
    check(
      "Activity loading text shows before the first load completes",
      pos.includes("Loading activity…"),
    );
    check(
      "no 'No trades yet' renders while loading (old condition gone)",
      !pos.includes("activityLoading && activity.length === 0"),
    );
    // Positions list: already correct — pin it, do not re-break it.
    check("positions list starts pending (never an early empty state)", pos.includes('useState<PosState>("pending")'));
    const pendingIdx = pos.indexOf('posState === "pending"');
    const emptyIdx = pos.indexOf("You haven&apos;t traded yet");
    check(
      "positions empty state renders only after the pending/error branches",
      pendingIdx !== -1 && emptyIdx !== -1 && pendingIdx < emptyIdx,
    );
  }

  console.log("4. Home strip — never a fake 50%, never a dropped round card");
  {
    const page = read("app/page.tsx");
    check("no card is fed loading && !everLoaded anymore", !page.includes("loading={loading && !everLoaded}"));
    check("everLoaded state is gone", !page.includes("const [everLoaded, setEverLoaded]"));
    check("no setEverLoaded calls remain", !page.includes("setEverLoaded("));
    check("no sessionStorage home-loaded-once flag remains", !page.includes("yesno:home-loaded-once"));
    // Every card skeletons whenever it has no view.
    for (const [name, start] of [["MarketCard", "function MarketCard("], ["LiveCard", "const LiveCard = memo("], ["MiniCard", "const MiniCard = memo("]]) {
      const body = page.slice(page.indexOf(start), page.indexOf(start) + 2500);
      check(`${name} skeletons whenever there is no view`, body.includes("const showSkeleton = !v;"), `${name} must use showSkeleton = !v`);
    }
    const motd = page.slice(page.indexOf("function MarketOfTheDay("), page.indexOf("function MarketOfTheDay(") + 3000);
    check("Market of the day skeletons its odds without a view", motd.includes("{!v ? ("));
    check("Market of the day skeletons its bar without a view (no seed 50% bar)", motd.includes('width: "50%", background: "#e8e6e1"'));
    check(
      "sparkline current falls back to the last recorded point, never the seed",
      motd.includes("points[points.length - 1].pct"),
    );
    // The seed must never render as a displayed price: every pct display
    // in the cards sits behind a !v skeleton guard (checked above), and
    // the round placeholder carries no price at all.
    check("round checking placeholder is defined", page.includes("showRoundChecking"));
    check(
      "placeholder shows while the first Worker fetch runs or has never succeeded",
      page.includes("(roundLoading || roundLastUpdated === null)"),
    );
    check(
      "placeholder hides once the Worker has answered",
      page.includes("roundUnknown") && page.includes("history.length === 0"),
    );
    check("placeholder says Checking the latest round…", page.includes("Checking the latest round…"));
    check(
      "Live strip renders when only the checking placeholder exists",
      page.includes("liveItems.length > 0 || showRoundPlaceholder || showRoundChecking"),
    );
    // Built HTML (first paint): the round card IS there, no fake price.
    const homeHtml = read("out/index.html");
    check("built home HTML contains the round checking card", homeHtml.includes("Checking the latest round…"));
    check("built home HTML has no rendered live-pct value", !homeHtml.includes("live-pct\">"));
    check("built home HTML has no rendered mini-pct value", !homeHtml.includes("mini-pct\">"));
    check("built home HTML has no rendered pct value at all (all skeleton)", !homeHtml.includes('class="pct">'));
    check("built home HTML has no >50%< price text", !homeHtml.includes(">50%<"));
  }

  console.log(`\ntest-p1-37: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
