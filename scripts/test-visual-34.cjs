// §34 visual regression test — logo v3, 3D market images, watermark.
// Run: node scripts/test-visual-34.cjs
//
// What it proves (no network needed):
//  A. logo v3 (lib/Logo.tsx + public/favicon.svg): tile path + diagonal
//     seam constants, emerald LEFT / rose RIGHT gradients, check on
//     emerald + cross on rose at size >= 24, no gloss ellipse, favicon
//     is the same tile simplified (no glyphs).
//  B. logo present at every size in the BUILT output: header 30 /
//     footer 24 / hero 54 on /, 44 on /about, favicon.svg shipped.
//  C. .mimg-3d system (lib/MarketImage.tsx + app/globals.css): stage
//     wraps image AND fallback, sheen present, five depth cues in CSS
//     (tilt, shadow, glow, sheen, hover lift), reduced-motion freeze.
//  D. built HTML coverage: mimg-3d 35x on home, 1x on detail, one
//     <img> + one sheen per stage, no market <img> outside
//     MarketImage (no flat-image regressions).
//     §36 P1 — was 35: the 35th stage was the ENDED demo market
//     (demo-2plus2, resolved YES) in the "Live now" strip of the
//     static HTML. The pre-price hide-resolved rule (§36 P1#1) now
//     keeps ended markets out of the live strip before the first
//     poll — the same as after it — so the strip has 2 cards (the
//     rotating daily + the ending-soon market) instead of 3. The
//     1:1:1 stage/img/sheen invariant below is what guards the 3D
//     system; the absolute count follows the strip contents.
//     §37 P0 — back to 35, deliberately: the round card now renders
//     from the FIRST paint ("Checking the latest round…", same card
//     shape, skeleton price) while the Worker has not answered yet,
//     so the static strip has 3 cards again (round-checking + daily
//     + ending-soon) instead of 2. The extra stage is the round
//     card — verified in the built home HTML — not a resurrected
//     ended market: the demo stays out of the strip. The 1:1:1
//     invariant still holds at 35/35/35.
//  E. watermark (app/globals.css + built CSS): body::before fixed
//     behind content, two data-URI tiles baked to 5% opacity, content
//     paints above (.wrap z-index 1), smaller on <=640px.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const count = (s, sub) => s.split(sub).length - 1;

execSync(
  `npx esbuild lib/Logo.tsx --bundle --platform=node --format=cjs --outfile=/tmp/v34-logo.cjs --log-level=error`,
  { stdio: "inherit", cwd: ROOT },
);
const logo = require("/tmp/v34-logo.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

const logoSrc = read("lib/Logo.tsx");
const faviconSrc = read("public/favicon.svg");
const css = read("app/globals.css");
const marketImageSrc = read("lib/MarketImage.tsx");
const homeHtml = read("out/index.html");
const aboutHtml = read("out/about.html");
const detailHtml = read("out/market/btc-65k.html");
const builtCss = fs
  .readdirSync(path.join(ROOT, "out/_next/static/css"))
  .filter((f) => f.endsWith(".css"))
  .map((f) => read(`out/_next/static/css/${f}`))
  .join("\n");

console.log("== A. logo v3 mark ==");
check("tile path is the v3 squircle",
  logo.LOGO_TILE_PATH ===
    "M17 4 H31 Q44 4 44 17 V31 Q44 44 31 44 H17 Q4 44 4 31 V17 Q4 4 17 4 Z");
check("seam slants (27,4) -> (21,44)",
  logo.LOGO_SEAM.x1 === 27 && logo.LOGO_SEAM.y1 === 4 &&
  logo.LOGO_SEAM.x2 === 21 && logo.LOGO_SEAM.y2 === 44);
check("emerald gradient #6ee7b7 -> #34d399 in source",
  logoSrc.includes("#6ee7b7") && logoSrc.includes("#34d399"));
check("rose gradient #fda4af -> #fb7185 in source",
  logoSrc.includes("#fda4af") && logoSrc.includes("#fb7185"));
check("emerald base drawn first, rose half clipped over it (left/right order)",
  logoSrc.indexOf("#6ee7b7") < logoSrc.indexOf("#fda4af") &&
  logoSrc.includes('d="M27 4 L44 4 L44 44 L21 44 Z"'));
check("white seam stroke 2px opacity 0.9 on the diagonal",
  logoSrc.includes('stroke="#ffffff"') && logoSrc.includes('strokeWidth="2"') &&
  logoSrc.includes('strokeOpacity="0.9"'));
check("check glyph on emerald half (max x 21, left of seam x=24)",
  logoSrc.includes("M11 24.5 L15.5 28.5 L21 20.5"));
check("cross glyph on rose half (min x 30, right of seam x=24)",
  logoSrc.includes("M30 19.5 L38 28.5 M38 19.5 L30 28.5"));
check("glyphs only at size >= 24",
  logoSrc.includes("size >= 24") && logoSrc.includes("showGlyphs"));
check("no gloss ellipse element in the mark",
  !logoSrc.includes("<ellipse"));
check("top sheen is flat (0.22 -> 0), bottom shade faint (0 -> 0.10)",
  logoSrc.includes('stopOpacity="0.22"') && logoSrc.includes('stopOpacity="0.10"'));
check("favicon is the same tile, simplified: no check/cross glyphs",
  faviconSrc.includes("M17 4 H31 Q44 4 44 17 V31 Q44 44 31 44 H17 Q4 44 4 31 V17 Q4 4 17 4 Z") &&
  !faviconSrc.includes("M11 24.5") && !faviconSrc.includes("M30 19.5"));
check("favicon carries both halves (emerald + rose)",
  faviconSrc.includes("#34d399") && faviconSrc.includes("#fb7185") &&
  faviconSrc.includes("#6ee7b7") && faviconSrc.includes("#fda4af"));

console.log("== B. logo present at every size (built output) ==");
check("header logo 30px on home", homeHtml.includes('width="30"'));
check("footer logo 24px on home", homeHtml.includes('width="24"'));
check("hero logo 54px on home", homeHtml.includes('width="54"'));
check("about logo 44px on /about", aboutHtml.includes('width="44"'));
check("logo aria-label present in built home", homeHtml.includes("YesNo logo"));
check("favicon.svg shipped in out/ and non-trivial",
  fs.existsSync(path.join(ROOT, "out/favicon.svg")) &&
  fs.statSync(path.join(ROOT, "out/favicon.svg")).size > 500);

console.log("== C. .mimg-3d system ==");
check("MarketImage wraps the tile in a .mimg-3d stage",
  marketImageSrc.includes("mimg-3d"));
check("fallback tile is inside the same stage (stage opens before fallback)",
  marketImageSrc.indexOf("mimg-3d") < marketImageSrc.indexOf("mimg-fallback"));
check("sheen span rendered inside the stage",
  marketImageSrc.includes("mimg-sheen"));
check("glow colour comes from the category ring (--mimg-ring)",
  marketImageSrc.includes("--mimg-ring"));
check("CSS: perspective 600px on the stage",
  css.includes("perspective: 600px"));
check("CSS: static tilt rotateY(-7deg) rotateX(4deg)",
  css.includes("rotateY(-7deg) rotateX(4deg)"));
check("CSS: layered drop shadow on the tile",
  css.includes("0 10px 18px rgba(15, 23, 42, 0.20)"));
check("CSS: ambient glow 0.20 -> 0.30 on hover",
  css.includes("opacity: 0.20") && css.includes("opacity: 0.30"));
check("CSS: diagonal sheen at 115deg",
  css.includes("linear-gradient(115deg"));
check("CSS: hover deepens tilt + lifts (rotateY(-2deg), translateY(-2px), scale(1.03))",
  css.includes("rotateY(-2deg) rotateX(1deg) translateY(-2px) scale(1.03)"));
check("CSS: hover applies via card/strip parents too",
  css.includes(".market:hover .mimg-3d .mimg") &&
  css.includes(".live-card:hover .mimg-3d .mimg") &&
  css.includes(".motd:hover .mimg-3d .mimg"));
check("CSS: reduced-motion freezes the tilt at its static angle",
  css.includes("prefers-reduced-motion") &&
  css.indexOf("prefers-reduced-motion") < css.lastIndexOf("rotateY(-7deg) rotateX(4deg)"));
check("CSS: logo gets one soft drop-shadow, none baked in the SVG",
  css.includes(".logo-brand svg") && css.includes("drop-shadow(0 2px 4px rgba(15, 23, 42, 0.14))"));

console.log("== D. built HTML coverage / no flat images ==");
check("home: .mimg-3d 35x (cards + Live strip + Market of the day)",
  count(homeHtml, "mimg-3d") === 35, `got ${count(homeHtml, "mimg-3d")}`);
check("detail: .mimg-3d 1x", count(detailHtml, "mimg-3d") === 1,
  `got ${count(detailHtml, "mimg-3d")}`);
check("home: one <img> per stage (35)", count(homeHtml, "<img") === 35,
  `got ${count(homeHtml, "<img")}`);
check("home: one sheen per stage (35)", count(homeHtml, "mimg-sheen") === 35,
  `got ${count(homeHtml, "mimg-sheen")}`);
check("home: one .mimg tile per stage (35)",
  count(homeHtml, 'class="mimg"') + count(homeHtml, 'class="mimg mimg-contain"') === 35,
  `got ${count(homeHtml, 'class="mimg"') + count(homeHtml, 'class="mimg mimg-contain"')}`);
// No market <img> anywhere except MarketImage.tsx: walk app/ + lib/.
let strayImg = [];
for (const dir of ["app", "lib"]) {
  for (const f of fs.readdirSync(path.join(ROOT, dir))) {
    if (!f.endsWith(".tsx")) continue;
    if (dir === "lib" && f === "MarketImage.tsx") continue;
    const src = read(`${dir}/${f}`);
    if (src.includes("<img")) strayImg.push(`${dir}/${f}`);
  }
}
check("no <img> outside MarketImage.tsx (every image gets the 3D stage)",
  strayImg.length === 0, strayImg.join(", "));

console.log("== E. watermark background ==");
check("body::before is fixed, behind content, never interactive",
  css.includes("body::before") && css.includes("position: fixed") &&
  css.includes("pointer-events: none") && css.includes("z-index: 0"));
check("watermark uses two data-URI tiles (top-right + bottom-left)",
  count(css, "data:image/svg+xml") >= 2, `got ${count(css, "data:image/svg+xml")}`);
check("watermark fills baked to 5% opacity (4 fill-opacity=0.05)",
  count(css, "fill-opacity%3D%270.05%27") === 4,
  `got ${count(css, "fill-opacity%3D%270.05%27")}`);
check("watermark tiles are the v3 tile (same path, emerald + rose)",
  css.includes("M17%204%20H31%20Q44%204%2044%2017") &&
  css.includes("%2334d399") && css.includes("%23fb7185"));
check("watermark positions/sizes: right -70px top 90px, 340px auto",
  css.includes("right -70px top 90px") && css.includes("340px auto"));
check("watermark smaller on <=640px (300px / 260px)",
  css.includes("@media (max-width: 640px)") && css.includes("300px auto, 260px auto"));
check("content paints above the watermark (.wrap z-index 1)",
  css.includes(".wrap {") && css.includes("position: relative; z-index: 1"));
check("built CSS carries the watermark (body:before + fixed + pointer-events:none)",
  builtCss.includes("body:before") && builtCss.includes("position:fixed") &&
  builtCss.includes("pointer-events:none"));
check("built CSS carries the 3D system (mimg-3d + tilt)",
  builtCss.includes("mimg-3d") && builtCss.includes("rotateY(-7deg)"));

console.log(`\nVISUAL-34 ${fail === 0 ? "PASS" : "FAIL"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
