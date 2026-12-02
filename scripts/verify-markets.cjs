// Reader-side verification: every curated market in lib/markets.ts must be
// live on-chain at 50% YES, unexpired, unresolved (except the resolved demo).
// Also prints builder SOL/mUSDC balances. Devnet only.
// Usage: node scripts/verify-markets.cjs

const fs = require("fs");
const path = require("path");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const MARKETS_TS = path.join(ROOT, "lib", "markets.ts");

function parseCurated() {
  const src = fs.readFileSync(MARKETS_TS, "utf8");
  const blocks = [...src.matchAll(/id: "([^"]+)",[\s\S]*?durationSecs: ([^,]+),/g)];
  return blocks.map((b) => {
    const chunk = src.slice(b.index, b.index + 1200);
    const get = (re) => {
      const m = chunk.match(re);
      return m ? m[1] : null;
    };
    const expr = b[2].trim();
    const durationSecs = Function(`"use strict"; return (${expr});`)();
    return {
      id: b[1],
      durationSecs,
      pda: get(/pda: "([^"]+)"/),
      marketId: get(/marketId: (\d+)/) ? Number(get(/marketId: (\d+)/)) : null,
      endsAt: Number(get(/endsAt: (\d+)/) || 0),
    };
  });
}

async function main() {
  const conn = H.getConnection();
  const kp = H.loadAutomationWallet();
  const readClient = H.getReadClient(conn);
  console.log(`builder ${kp.publicKey.toBase58()}`);
  console.log(`SOL: ${await H.solBalance(conn, kp.publicKey)}  mUSDC: ${await H.usdcBalance(conn, kp.publicKey)}`);
  const all = await readClient.fetchAllMarkets();
  console.log(`total markets on-chain: ${all.length}`);
  const byPda = new Map(all.map((w) => [w.publicKey.toBase58(), w.account]));
  const curated = parseCurated();
  let ok = 0, bad = 0;
  const problems = [];
  for (const m of curated) {
    if (!m.pda) { bad++; problems.push(`${m.id}: no PDA in markets.ts`); continue; }
    const acct = byPda.get(m.pda);
    if (!acct) { bad++; problems.push(`${m.id}: PDA ${m.pda} NOT FOUND on-chain`); continue; }
    const st = H.marketState(acct);
    const pct = +(st.price * 100).toFixed(2);
    const durOk = Math.abs(Number(acct.endTs) - m.endsAt) <= 120; // allow clock skew at seed time
    const expectResolved = m.id === "demo-2plus2";
    const stateOk = expectResolved ? st.resolved && st.winner === "yes" : (!st.resolved && !st.expired && pct === 50);
    if (stateOk && durOk) { ok++; }
    else {
      bad++;
      problems.push(`${m.id}: pct=${pct} expired=${st.expired} resolved=${st.resolved} winner=${st.winner} durOk=${durOk} (endTs=${acct.endTs} vs endsAt=${m.endsAt})`);
    }
    console.log(`  ${m.id.padEnd(18)} pct=${String(pct).padEnd(5)} expired=${st.expired} resolved=${st.resolved} winner=${st.winner || "-"} ${stateOk && durOk ? "OK" : "!!"}`);
  }
  console.log(`\ncurated: ${curated.length}, OK: ${ok}, problems: ${bad}`);
  if (problems.length) { console.log("PROBLEMS:"); problems.forEach((p) => console.log("  - " + p)); }
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error("VERIFY FAILED:", (e && e.stack) || e); process.exit(1); });
