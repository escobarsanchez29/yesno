// Read-only: real quoteSwap for 10 coins on a never-traded (50%) market,
// to ground the "How it works" copy (§20 finding 9c).
const fs = require("fs"); const path = require("path");
const { PublicKey } = require("@solana/web3.js");
const H = require("./sol.cjs");
(async () => {
  const conn = H.getConnection();
  const readClient = H.getReadClient(conn);
  const marketsTs = fs.readFileSync(path.join(__dirname, "..", "lib", "markets.ts"), "utf8");
  const ids = [...marketsTs.matchAll(/id:\s*"([a-z0-9-]+)",[\s\S]{0,400}?pda:\s*"([^"]+)"/g)].map(x => ({ id: x[1], pda: new PublicKey(x[2]) }));
  let done = 0;
  for (const mk of ids) {
    const m = await readClient.fetchMarket(mk.pda);
    if (!m) continue;
    const price = H.marketState(m).price * 100;
    if (Math.abs(price - 50) < 0.6 && !m.resolved) {
      const q = H.quoteSwap(m, "usdcToYes", 10_000_000);
      console.log(JSON.stringify({ market: mk.id, pricePct: +price.toFixed(2), outShares: +(q.out/1e6).toFixed(2), fee: +(q.fee/1e6).toFixed(2) }));
      if (++done >= 3) break;
    }
  }
})().catch(e => { console.error(e.message); process.exit(1); });
