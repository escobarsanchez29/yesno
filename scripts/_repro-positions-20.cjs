// Reproduce the §20 finding #1 data path: fresh visitor buys YES 10 on
// btc-65k, then run the EXACT positions-page reads:
//   (a) Anchor fetchMultiple for all 28 curated PDAs (fetchMarketViews)
//   (b) getMultipleAccountsInfo for all 56 YES/NO ATAs (fetchAllPositions)
// Time each step and log errors — then sell back.
// DEVNET ONLY. Usage: node scripts/_repro-positions-20.cjs
const fs = require("fs");
const path = require("path");
const { Keypair, PublicKey, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction: mkAta } = require("@solana/spl-token");
const { PROTOCOL_DAO } = require("@pm-amm/sdk");
const H = require("./sol.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT_JSON = path.join(ROOT, "..", "hidden_files", "repro-positions-20-2026-12-02.json");
const results = { startedAt: new Date().toISOString(), steps: {} };
function step(name, data) {
  results.steps[name] = { at: new Date().toISOString(), ...data };
  console.log(`\n== ${name} ==`, JSON.stringify(data));
}
function save() {
  results.finishedAt = new Date().toISOString();
  fs.writeFileSync(OUT_JSON, JSON.stringify(results, null, 2));
  console.log(`\nwrote ${OUT_JSON}`);
}

const MARKET_PDA = new PublicKey("2wsvBcMcQHMSucCh4qvGg5WjZhMH7PCAPmoQ74jhVNfZ"); // btc-65k

async function tokenBal(conn, mint, owner) {
  const ata = getAssociatedTokenAddressSync(mint, owner);
  try { return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount); }
  catch { return 0; }
}

async function main() {
  const conn = H.getConnection();
  const builder = H.loadAutomationWallet();
  const fresh = Keypair.generate();
  console.log(`fresh wallet ${fresh.publicKey.toBase58()}`);
  await H.sendTx(conn, builder, [SystemProgram.transfer({ fromPubkey: builder.publicKey, toPubkey: fresh.publicKey, lamports: 50_000_000 })], "fund fresh 0.05 SOL");
  const fres = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: fresh.publicKey.toBase58(), role: "player" }),
  });
  const fbody = await fres.json();
  if (!fres.ok) throw new Error(`faucet ${fres.status}: ${JSON.stringify(fbody)}`);
  await H.pollConfirm(conn, fbody.signature);
  step("funded", { wallet: fresh.publicKey.toBase58(), usdc: await H.usdcBalance(conn, fresh.publicKey) });

  const client = H.getClient(conn, fresh);
  const readClient = H.getReadClient(conn);
  const fetchM = async () => {
    const m = await readClient.fetchMarket(MARKET_PDA);
    if (!m) throw new Error("btc-65k market not found");
    return m;
  };
  async function swap(dir, amountRaw) {
    const m = await fetchM();
    const q = H.quoteSwap(m, dir, amountRaw);
    const pre = [client.yesMint(MARKET_PDA), client.noMint(MARKET_PDA), H.USDC_MINT];
    const ixs = [H.computeBudgetIx(), ...await H.ataPreIxs(conn, fresh.publicKey, pre)];
    const daoAta = getAssociatedTokenAddressSync(H.USDC_MINT, PROTOCOL_DAO, true);
    if (!(await conn.getAccountInfo(daoAta))) ixs.push(mkAta(fresh.publicKey, daoAta, PROTOCOL_DAO, H.USDC_MINT));
    if (!m.authority.equals(fresh.publicKey)) {
      const creatorAta = getAssociatedTokenAddressSync(H.USDC_MINT, m.authority, true);
      if (!(await conn.getAccountInfo(creatorAta))) ixs.push(mkAta(fresh.publicKey, creatorAta, m.authority, H.USDC_MINT));
    }
    ixs.push(await client.ix.swap({ signer: fresh.publicKey, market: MARKET_PDA, direction: dir, amountIn: amountRaw, minOutput: H.minOutput(q), creatorAuthority: m.authority, collateralMint: H.USDC_MINT }));
    const sig = await H.sendTx(conn, fresh, ixs, `swap ${dir}`);
    return { sig, out: q.out / 1_000_000 };
  }

  // Buy YES 10 (same as the audit)
  const buy = await swap("usdcToYes", 10_000_000);
  const yesAfter = await tokenBal(conn, client.yesMint(MARKET_PDA), fresh.publicKey);
  step("buy_yes_10", { ...buy, yesBalance: yesAfter, ok: yesAfter > 0 });
  if (!(yesAfter > 0)) throw new Error("buy produced no YES balance");

  // (a) Positions-page market read: fetchMultiple for ALL curated PDAs
  const marketsTs = fs.readFileSync(path.join(ROOT, "lib", "markets.ts"), "utf8");
  const ids = [...marketsTs.matchAll(/id:\s*"([a-z0-9-]+)",[\s\S]{0,400}?pda:\s*"([^"]+)"/g)]
    .map((x) => ({ id: x[1], pda: new PublicKey(x[2]) }));
  const t0 = Date.now();
  let fetched = null; let fetchErr = null;
  try {
    const ns = readClient.program.account;
    fetched = await ns.market.fetchMultiple(ids.map((x) => x.pda));
  } catch (e) { fetchErr = e.message; }
  step("fetchMultiple_28pdas", { count: ids.length, ms: Date.now() - t0, nulls: fetched ? fetched.filter((a) => !a).length : null, error: fetchErr, ok: !fetchErr && !!fetched && fetched.filter(Boolean).length === ids.length });

  // (b) Positions-page position read: all 56 ATAs in one getMultipleAccountsInfo
  const t1 = Date.now();
  let posErr = null; let nonzero = [];
  try {
    const atas = []; const index = [];
    for (const mk of ids) {
      atas.push(getAssociatedTokenAddressSync(readClient.yesMint(mk.pda), fresh.publicKey)); index.push({ id: mk.id, side: "yes" });
      atas.push(getAssociatedTokenAddressSync(readClient.noMint(mk.pda), fresh.publicKey)); index.push({ id: mk.id, side: "no" });
    }
    const out = new Map();
    for (let i = 0; i < atas.length; i += 90) {
      const res = await conn.getMultipleAccountsInfo(atas.slice(i, i + 90));
      res.forEach((acc, j) => {
        const { id, side } = index[i + j];
        const amt = acc ? Number(acc.data.readBigUInt64LE(64)) / 1e6 : 0;
        const cur = out.get(id) ?? { yes: 0, no: 0 };
        cur[side] = amt; out.set(id, cur);
      });
    }
    nonzero = [...out.entries()].filter(([, v]) => v.yes > 0 || v.no > 0);
  } catch (e) { posErr = e.message; }
  step("fetchAllPositions_equivalent", { ms: Date.now() - t1, nonzero: JSON.stringify(nonzero), error: posErr, ok: !posErr && nonzero.some(([id]) => id === "btc-65k") });

  // Sell back so the fresh wallet ends flat (audit parity)
  const sell = await swap("yesToUsdc", Math.floor(yesAfter * 1_000_000));
  const yesAfterSell = await tokenBal(conn, client.yesMint(MARKET_PDA), fresh.publicKey);
  step("sell_back", { ...sell, yesBalanceAfter: yesAfterSell, ok: yesAfterSell === 0 });

  save();
  const failed = Object.entries(results.steps).filter(([, s]) => s.ok === false);
  if (failed.length) { console.error(`\nFAILED: ${failed.map(([k]) => k).join(", ")}`); process.exit(1); }
  console.log("\nREPRO ALL STEPS OK — data path returns the position");
}

main().catch((e) => { console.error("FAILED:", (e && e.stack) || e); try { save(); } catch {} process.exit(1); });
