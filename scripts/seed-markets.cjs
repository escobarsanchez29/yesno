// Seed the curated YesNo markets on devnet, from the automation (builder) wallet.
// DEVNET ONLY. Usage: node scripts/seed-markets.cjs
//   Needs: builder wallet SOL (>= ~0.5) + mUSDC (>= 600 for 30 markets x 20).
//   If mUSDC is short, claims the pm-AMM faucet once (1/hour/wallet).
//   Skips markets already seeded in lib/markets.ts (pda set).
//   Writes results to ../hidden_files/seeded-markets-2026-12-02.json (MERGED
//   with any earlier run's results, so the first batch is not lost) and
//   patches lib/markets.ts in place (pda / marketId / endsAt).

const fs = require("fs");
const path = require("path");
const { Connection, PublicKey } = require("@solana/web3.js");
const { getMint } = require("@solana/spl-token");
const { randomU48 } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const MARKETS_TS = path.join(ROOT, "lib", "markets.ts");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "seeded-markets-2026-12-02.json");

function parseCurated() {
  const src = fs.readFileSync(MARKETS_TS, "utf8");
  // durationSecs may be an arithmetic expression (e.g. "7 * 24 * 3600"), not
  // a plain number — the old (\d+) regex skipped every block except the
  // 600s demo and mis-attributed its duration to btc-95k. Evaluate the
  // expression (digits/operators only) instead.
  const blocks = [...src.matchAll(/id: "([^"]+)",[\s\S]*?durationSecs: ([^,]+),/g)];
  return blocks.map((b) => {
    const expr = b[2].trim();
    if (!/^[0-9\s*+()/-]+$/.test(expr)) throw new Error(`unsafe durationSecs expr for ${b[1]}: ${expr}`);
    const durationSecs = Function(`"use strict"; return (${expr});`)();
    if (!Number.isFinite(durationSecs) || durationSecs < 300) throw new Error(`bad durationSecs for ${b[1]}: ${expr} -> ${durationSecs}`);
    const chunk = src.slice(b.index, b.index + 1200);
    const get = (re) => {
      const m = chunk.match(re);
      return m ? m[1] : null;
    };
    return {
      id: b[1],
      durationSecs,
      seedPriceBps: Number(get(/seedPriceBps: (\d+)/)),
      seedUsdc: Number(get(/seedUsdc: (\d+)/)),
      pda: get(/pda: (null|"[^"]+")/) === "null" ? null : get(/pda: "([^"]+)"/),
      endsAt: Number(get(/endsAt: (\d+)/) || 0),
    };
  });
}

async function ensureUsdc(conn, client, kp, need) {
  let bal = await H.usdcBalance(conn, kp.publicKey);
  console.log(`mUSDC balance: ${bal} (need ${need})`);
  if (bal >= need) return bal;
  console.log("claiming 1,000 mUSDC from the pm-AMM faucet…");
  const res = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: kp.publicKey.toBase58() }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`faucet ${res.status}: ${JSON.stringify(body)}`);
  console.log(`faucet ok: ${body.amount} mUSDC, sol=${body.sol ?? 0} (${body.solSkipped || ""}) sig=${body.signature}`);
  await H.pollConfirm(conn, body.signature);
  bal = await H.usdcBalance(conn, kp.publicKey);
  console.log(`mUSDC after faucet: ${bal}`);
  return bal;
}

async function createMarket(conn, client, kp, m) {
  const marketId = randomU48();
  const marketPda = client.marketPda(marketId);
  const endTs = Math.floor(Date.now() / 1000) + m.durationSecs;
  const name = {
    "btc-etf-inflow": "US BTC ETFs net inflow positive?",
    "rain-samarinda": "Rain in Samarinda tomorrow?",
    "demo-2plus2": "Demo: is 2 + 2 = 4?",
    "btc-65k": "BTC above $65k by Dec 9?",
    "eth-1800": "ETH above $1,800 by Dec 9?",
    "sol-80": "SOL above $80 by Dec 9?",
    "xrp-1": "XRP above $1.00 by Dec 9?",
    "madrid-sociedad": "Real Madrid beat Real Sociedad?",
    "madrid-bilbao": "Real Madrid beat Athletic Bilbao?",
    "arsenal-tottenham": "Arsenal beat Tottenham?",
    "liverpool-chelsea": "Liverpool beat Chelsea?",
    "f1-pole-wins": "Abu Dhabi GP pole-sitter wins?",
    "rain-jakarta": "Rain in Jakarta tomorrow?",
    "rain-bandung": "Rain in Bandung tomorrow?",
    "rain-surabaya": "Rain in Surabaya tomorrow?",
    "rain-balikpapan": "Rain in Balikpapan tomorrow?",
    "jobs-up": "US unemployment above 4.1%?",
    "ihsg-5500": "IHSG above 5,500 Friday close?",
    "gold-3700": "Gold above $3,700 Friday close?",
    "eurusd-110": "EUR/USD above 1.10 Friday?",
    "usdidr-18500": "USD/IDR above Rp18,500 Friday?",
    "gbpusd-131": "GBP/USD above 1.31 Friday?",
    "usdjpy-160": "USD/JPY below 160 Friday?",
    "audusd-067": "AUD/USD above 0.67 Friday?",
    "nvda-155": "NVDA above $155 Friday close?",
    "aapl-360": "AAPL above $360 Friday close?",
    "msft-500": "MSFT above $500 Friday close?",
    "tsla-425": "TSLA above $425 Friday close?",
    "googl-300": "GOOGL above $300 Friday close?",
    "googl-35t": "Alphabet market cap above $3.5T?",
    "spacex-2launches": "SpaceX launches 2 Falcon 9 this week?",
    "msft-second": "Microsoft stays #2 most valuable?",
    "ios-262": "Apple releases iOS 26.2 by Dec 9?",
    "fed-hike": "Fed raises rates on Dec 9?",
    "cpi-37": "US Nov CPI above 3.7%?",
    "avgo-earnings": "Broadcom beats earnings expectations?",
    "btc-daily-61000": "BTC above $61k at 8pm WITA today?",
  }[m.id] || m.id;
  const ixs = [H.computeBudgetIx()];
  ixs.push(await client.ix.initializeMarket({
    authority: kp.publicKey, marketId, endTs, name,
    initialPriceBps: m.seedPriceBps, collateralMint: H.USDC_MINT,
  }));
  const decimals = (await getMint(conn, H.USDC_MINT)).decimals;
  ixs.push(...await H.ataPreIxs(conn, kp.publicKey, [H.USDC_MINT]));
  ixs.push(await client.ix.depositLiquidity({
    signer: kp.publicKey, market: marketPda,
    amount: m.seedUsdc * 10 ** decimals, collateralMint: H.USDC_MINT,
  }));
  const sig = await H.sendTx(conn, kp, ixs, `create ${m.id}`);
  return { marketId: Number(marketId), marketPda: marketPda.toBase58(), endsAt: endTs, signature: sig };
}

function patchMarketsTs(results) {
  let src = fs.readFileSync(MARKETS_TS, "utf8");
  for (const r of results) {
    const re = new RegExp(`(id: "${r.id}",[\\s\\S]*?)(endsAt: )\\d+(,\\s*pda: )(null|"[^"]+")(,\\s*marketId: )(null|\\d+)`, "");
    if (!re.test(src)) throw new Error(`could not patch markets.ts for ${r.id}`);
    src = src.replace(re, `$1$2${r.endsAt}$3"${r.marketPda}"$5${r.marketId}`);
  }
  fs.writeFileSync(MARKETS_TS, src);
  console.log("patched lib/markets.ts");
}

async function main() {
  const conn = H.getConnection();
  const kp = H.loadAutomationWallet();
  console.log(`builder wallet ${kp.publicKey.toBase58()} (devnet)`);
  const sol = await H.solBalance(conn, kp.publicKey);
  console.log(`SOL balance: ${sol}`);
  if (sol < 0.3) {
    throw new Error(
      `builder wallet has only ${sol} devnet SOL — need >= 0.3 for market creates (~0.05 each). ` +
      `Claim 5 devnet SOL at https://faucet.solana.com (GitHub login + captcha, free) for ${kp.publicKey.toBase58()}, then re-run.`,
    );
  }
  const curated = parseCurated();
  const todo = curated.filter((m) => !m.pda);
  console.log(`${curated.length} curated, ${todo.length} to seed`);
  if (todo.length === 0) {
    console.log("all markets already seeded — nothing to do.");
    return;
  }
  const need = todo.reduce((s, m) => s + m.seedUsdc, 0);
  await ensureUsdc(conn, H.getClient(conn, kp), kp, need);
  const client = H.getClient(conn, kp);
  const results = [];
  for (const m of todo) {
    console.log(`\nseeding ${m.id} (${m.durationSecs}s, ${m.seedUsdc} mUSDC @ ${m.seedPriceBps}bps)…`);
    const r = await createMarket(conn, client, kp, m);
    console.log(`  marketId=${r.marketId} pda=${r.marketPda} endsAt=${new Date(r.endsAt * 1000).toISOString()}`);
    results.push({ id: m.id, ...r });
    await H.sleep(2000);
  }
  // Merge with earlier runs so the first batch's records are kept.
  let prior = [];
  try {
    prior = JSON.parse(fs.readFileSync(OUT_JSON, "utf8")).results || [];
  } catch {}
  const merged = [...prior.filter((p) => !results.some((r) => r.id === p.id)), ...results];
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify({ seededAt: new Date().toISOString(), results: merged }, null, 2));
  console.log(`\nwrote ${OUT_JSON} (${merged.length} markets total)`);
  patchMarketsTs(results);
  console.log("\nDONE — all markets seeded.");
}

main().catch((e) => {
  console.error("SEED FAILED:", e.message);
  process.exit(1);
});
