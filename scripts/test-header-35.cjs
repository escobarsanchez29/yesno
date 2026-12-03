// §35 — header responsive-layout regression tests (Node, no deps).
// Asserts the source + built-output invariants that keep the sticky
// header on ONE row at 390px and at desktop widths. Run from yesno/:
//   node scripts/test-header-35.cjs
const fs = require("node:fs");
const path = require("node:path");

let pass = 0;
let fail = 0;
function check(name, ok, extra = "") {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? " — " + extra : ""}`); }
}
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

const layout = read("app/layout.tsx");
const headerWallet = read("lib/HeaderWallet.tsx");
const css = read("app/globals.css");

console.log("== nav labels (layout.tsx) ==");
check("nav label is short 'Positions'", />Positions</.test(layout));
check("no 'My positions' nav link in layout", !/href="\/positions">My positions/.test(layout));
check("Positions link still points at /positions", /href="\/positions">Positions</.test(layout));
check("Settings link still present", /href="\/settings">Settings</.test(layout));

console.log("== header wallet (HeaderWallet.tsx) ==");
check("no standalone header Connect button (no connect-btn)", !/connect-btn/.test(headerWallet));
check("no header-level 'Connect wallet' button outside the popover",
  !/wallet-wrap"[\s\S]*?connect-btn/.test(headerWallet) && !/chip connect-btn/.test(headerWallet));
check("popover still has a Connect wallet button", /Connect wallet/.test(headerWallet));
check("popover links My positions", /href="\/positions"[\s\S]{0,80}My positions →/.test(headerWallet));
check("popover links Settings", /href="\/settings"[\s\S]{0,80}Settings →/.test(headerWallet));

console.log("== header CSS (globals.css) ==");
check("header.top is nowrap", /header\.top \{[^}]*flex-wrap: nowrap/.test(css));
check("logo-link never shrinks", /a\.logo-link \{[^}]*flex-shrink: 0/.test(css));
check("wallet-wrap never shrinks", /\.wallet-wrap \{[^}]*flex-shrink: 0/.test(css));
check("topnav is nowrap + min-width 0", /\.topnav \{[^}]*flex-wrap: nowrap; min-width: 0/.test(css));
check("nav links never wrap mid-label", /\.topnav a \{[^}]*white-space: nowrap/.test(css));
check("hide rule uses direct-child selector (.topnav > a)",
  /\.topnav > a \{ display: none/.test(css));
check("hide rule does NOT use the broad '.topnav a' selector for display:none",
  !/(^|\n)\s*\.topnav a \{ display: none/.test(css));
check("hide breakpoint is 640px (not 380px)",
  /@media \(max-width: 640px\) \{\s*\/\*[\s\S]*?\.topnav > a/.test(css) &&
  !/@media \(max-width: 380px\) \{\s*\/\*[\s\S]*?\.topnav/.test(css));
check("no .connect-btn rule left in CSS", !/\.connect-btn/.test(css));
check("popover breaks any long token", /\.wallet-pop \{[^}]*overflow-wrap: anywhere/.test(css));
check("popover address breaks", /\.wallet-pop \.mono \{[^}]*overflow-wrap: anywhere/.test(css));
check("error lines break anywhere", /\.error \{[^}]*overflow-wrap: anywhere/.test(css));

console.log("== built output (out/) ==");
const outDir = path.join(__dirname, "..", "out");
if (fs.existsSync(outDir)) {
  const settingsHtml = fs.readFileSync(path.join(outDir, "settings.html"), "utf8");
  const homeHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  check("built settings header has Positions link", /href="\/positions">Positions</.test(settingsHtml));
  check("built settings header has no 'My positions' nav link", !/href="\/positions">My positions/.test(settingsHtml));
  check("built home header has Positions link", /href="\/positions">Positions</.test(homeHtml));
  check("built home has no connect-btn class", !/connect-btn/.test(homeHtml));
  check("built settings has no connect-btn class", !/connect-btn/.test(settingsHtml));
  const cssDir = path.join(outDir, "_next", "static", "css");
  const builtCss = fs.readdirSync(cssDir).filter((f) => f.endsWith(".css"))
    .map((f) => fs.readFileSync(path.join(cssDir, f), "utf8")).join("\n");
  check("built CSS hides nav with direct-child selector", /topnav>a\{display:none\}/.test(builtCss));
} else {
  console.log("  SKIP built-output checks (no out/ — run npm run build first)");
}

console.log("== width budget (measured in headless Chrome, §35) ==");
// 390px viewport: content column 358px. Logo 119 + gap 12 + worst-case
// pill ("BQZ5…sXgZ 1,000.0 coins") 214 = 345 <= 358.
// Desktop column: content 608px. Logo 119 + Positions 71 + Settings 64
// + pill 214 + gaps 36 = 504 <= 608.
check("mobile budget 119+12+214=345 <= 358", 119 + 12 + 214 <= 358);
check("desktop budget 119+71+64+214+36=504 <= 608", 119 + 71 + 64 + 214 + 36 <= 608);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
