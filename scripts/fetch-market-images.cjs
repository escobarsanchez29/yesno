// Fetch one recognisable image per YesNo market and save it LOCALLY
// (public/images/markets/<id>.<ext>) — never hotlinked, so cards load
// fast and never break when an upstream CDN moves.
//
// Sources (all verified reachable from this VM, 2 Dec 2026):
//  - CoinGecko API for coin logos (coin-images.coingecko.com)
//  - Wikipedia REST summaries for team crests / flags / seals / photos
//    (en.wikipedia.org + thumb.wikimedia.org)
//  - Wikimedia Commons search for company logos (SVG -> 400px PNG render)
//  - Clearbit is BLOCKED from this VM — never used.
//
// Usage: node scripts/fetch-market-images.cjs
// Writes: public/images/markets/*, lib/marketImages.ts (manifest),
//   ../hidden_files/market-images-2026-12-02.json (source report).
// Idempotent: re-run re-downloads + rewrites the manifest.

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "public", "images", "markets");
const MANIFEST_TS = path.join(ROOT, "lib", "marketImages.ts");
const REPORT_JSON = path.join(ROOT, "..", "hidden_files", "market-images-2026-12-02.json");
const UA = { "User-Agent": "YesNoBot/1.0 (devnet demo; contact: escobarsanchez681@gmail.com)" };

// marketId -> how to find its image
const SPECS = {
  // Crypto — CoinGecko coin logos
  "btc-etf-inflow": { type: "coingecko", coin: "bitcoin" },
  "btc-65k": { type: "coingecko", coin: "bitcoin" },
  "eth-1800": { type: "coingecko", coin: "ethereum" },
  "sol-80": { type: "coingecko", coin: "solana" },
  "xrp-1": { type: "coingecko", coin: "ripple" },
  "btc-daily-61000": { type: "coingecko", coin: "bitcoin" },
  "btc-updown-15m": { type: "coingecko", coin: "bitcoin" },
  // Sports — Wikipedia team pages (thumbnail = club crest)
  "madrid-sociedad": { type: "wiki", title: "Real_Madrid_CF" },
  "madrid-bilbao": { type: "wiki", title: "Real_Madrid_CF" },
  "arsenal-tottenham": { type: "wiki", title: "Arsenal_F.C." },
  "liverpool-chelsea": { type: "wiki", title: "Liverpool_F.C." },
  "f1-pole-wins": { type: "commons", query: "Formula 1 logo" },
  // Economy
  "jobs-up": { type: "wiki", title: "Bureau_of_Labor_Statistics" },
  "gold-3700": { type: "wiki", title: "Gold" },
  "fed-hike": { type: "wiki", title: "Federal_Reserve" },
  "cpi-37": { type: "wiki", title: "Consumer_price_index" },
  // Forex — flags
  "eurusd-110": { type: "wiki", title: "Flag_of_Europe" },
  "gbpusd-131": { type: "wiki", title: "Flag_of_the_United_Kingdom" },
  "usdjpy-160": { type: "wiki", title: "Flag_of_Japan" },
  "audusd-067": { type: "wiki", title: "Flag_of_Australia" },
  // Stocks / Tech — Commons logo search
  "nvda-155": { type: "commons", query: "Nvidia logo" },
  "aapl-360": { type: "commons", query: "Apple logo black" },
  "msft-500": { type: "commons", query: "Microsoft logo 2012" },
  "tsla-425": { type: "commons", query: "Tesla logo" },
  "googl-300": { type: "commons", query: "Google G logo" },
  "googl-35t": { type: "commons", query: "Alphabet logo" },
  "spacex-2launches": { type: "commons", query: "SpaceX logo" },
  "msft-second": { type: "commons", query: "Microsoft logo 2012" },
  "ios-262": { type: "commons", query: "Apple logo black" },
  "avgo-earnings": { type: "commons", query: "Broadcom logo" },
  // Demo — local SVG, made by us (no upstream has a "2+2" image)
  "demo-2plus2": { type: "local-svg" },
};

async function fetchJson(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function resolveUrl(spec) {
  if (spec.type === "coingecko") {
    const d = await fetchJson(
      `https://api.coingecko.com/api/v3/coins/${spec.coin}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`,
    );
    return { url: d.image.large, source: `CoinGecko /coins/${spec.coin}` };
  }
  if (spec.type === "wiki") {
    const d = await fetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${spec.title}`);
    if (!d.thumbnail?.source) throw new Error(`no thumbnail for ${spec.title}`);
    return { url: d.thumbnail.source, source: `Wikipedia ${spec.title}` };
  }
  if (spec.type === "commons") {
    // Search Commons for a logo file, prefer a title with "logo" in it,
    // take the 400px PNG render (SVGs render to PNG at the requested width).
    const q = new URLSearchParams({
      action: "query",
      format: "json",
      generator: "search",
      gsrsearch: spec.query,
      gsrnamespace: "6",
      gsrlimit: "5",
      prop: "imageinfo",
      iiprop: "url|size",
      iiurlwidth: "400",
    });
    const d = await fetchJson(`https://commons.wikimedia.org/w/api.php?${q}`);
    const pages = Object.values(d.query?.pages || {});
    const cands = pages
      .filter((p) => p.imageinfo?.[0]?.thumburl)
      .sort((a, b) => {
        const la = /logo/i.test(a.title) ? 0 : 1;
        const lb = /logo/i.test(b.title) ? 0 : 1;
        return la - lb;
      });
    if (cands.length === 0) throw new Error(`no Commons file for "${spec.query}"`);
    const pick = cands[0];
    return { url: pick.imageinfo[0].thumburl, source: `Wikimedia Commons ${pick.title}` };
  }
  throw new Error(`unknown spec type ${spec.type}`);
}

function sniffExt(buf, url) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
  if (buf.length >= 6 && buf.slice(0, 6).toString("ascii").match(/^GIF8/)) return "gif";
  if (buf.length >= 12 && buf.slice(8, 12).toString("ascii") === "WEBP") return "webp";
  const head = buf.slice(0, 512).toString("utf8").trim();
  if (head.startsWith("<svg") || head.includes("<svg")) return "svg";
  const m = url.split("?")[0].match(/\.([a-z0-9]+)$/i);
  return m ? m[1].toLowerCase() : "bin";
}

async function download(url, dest) {
  const res = await fetch(url, { headers: UA, redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 500) throw new Error(`suspiciously small file (${buf.length}B) for ${url}`);
  const ext = sniffExt(buf, url);
  const finalDest = dest + "." + ext;
  fs.writeFileSync(finalDest, buf);
  return { file: path.basename(finalDest), bytes: buf.length, ext };
}

function demoSvg() {
  // The practice market's own mark: "2 + 2" in the YesNo display style.
  // Local file, no upstream — it is our own graphic, not a photo.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400">
  <rect width="400" height="400" rx="64" fill="#faf9f7"/>
  <text x="200" y="185" font-family="Arial, Helvetica, sans-serif" font-size="96" font-weight="800" fill="#059669" text-anchor="middle">2 + 2</text>
  <text x="200" y="275" font-family="Arial, Helvetica, sans-serif" font-size="64" font-weight="800" fill="#e11d48" text-anchor="middle">= 4</text>
</svg>
`;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const manifest = {};
  const report = { fetchedAt: new Date().toISOString(), markets: {} };
  for (const [id, spec] of Object.entries(SPECS)) {
    try {
      if (spec.type === "local-svg") {
        const dest = path.join(OUT_DIR, `${id}.svg`);
        fs.writeFileSync(dest, demoSvg());
        manifest[id] = `/images/markets/${id}.svg`;
        report.markets[id] = { source: "local SVG (YesNo own graphic)", file: `${id}.svg`, bytes: fs.statSync(dest).size };
        console.log(`ok ${id}: local svg`);
        continue;
      }
      const { url, source } = await resolveUrl(spec);
      const { file, bytes } = await download(url, path.join(OUT_DIR, id));
      manifest[id] = `/images/markets/${file}`;
      report.markets[id] = { source, sourceUrl: url, file, bytes };
      console.log(`ok ${id}: ${file} (${bytes}B) from ${source}`);
      await new Promise((r) => setTimeout(r, 300)); // be polite to the APIs
    } catch (e) {
      console.error(`FAIL ${id}: ${e.message}`);
      report.markets[id] = { error: e.message };
    }
  }
  const failed = Object.entries(report.markets).filter(([, v]) => v.error);
  // Manifest: id -> local path (only the ones that succeeded).
  const ts = `/**
 * Market images — LOCAL files in public/images/markets/ (never hotlinked).
 * Generated by scripts/fetch-market-images.cjs; re-run the script to refresh.
 * If a market has no image here, <MarketImage> falls back to a category
 * ring with the category initial — the card never shows a broken image.
 */
export const MARKET_IMAGES: Record<string, string> = ${JSON.stringify(manifest, null, 2)};
`;
  fs.writeFileSync(MANIFEST_TS, ts);
  fs.mkdirSync(path.dirname(REPORT_JSON), { recursive: true });
  fs.writeFileSync(REPORT_JSON, JSON.stringify(report, null, 2));
  console.log(`\nwrote ${MANIFEST_TS} (${Object.keys(manifest).length} images)`);
  console.log(`wrote ${REPORT_JSON}`);
  if (failed.length > 0) {
    console.log(`\n${failed.length} FAILED: ${failed.map(([id]) => id).join(", ")}`);
    process.exit(1);
  }
  console.log("\nALL IMAGES OK");
}

main().catch((e) => {
  console.error("FETCH FAILED:", e);
  process.exit(1);
});
