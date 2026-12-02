const { PublicKey } = require("@solana/web3.js");
const H = require("./sol.cjs");
(async () => {
  const conn = H.getConnection();
  const read = H.getReadClient(conn);
  const pda = new PublicKey("4NQ6P8mFULgJ2Xg7vqZgW5EmAwrbJxd1jKbDAm7z73as");
  const m = await read.fetchMarket(pda);
  const st = H.marketState(m);
  console.log("round5 on-chain: resolved=", st.resolved, "winner=", st.winner, "expired=", st.expired, "price=", st.price, "secondsLeft=", st.secondsLeft);
  const autn = new PublicKey("AUtNwWULNWCwY3rxnmhkRA7VMqids9Y3ik1hEtLHaWEq");
  const pos = await H.fetchPosition ? null : null;
  // balances via getPosition helper in solana.ts is TS; use direct token balances here
  const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
  const yesMint = read.yesMint(pda), noMint = read.noMint(pda);
  const atas = [getAssociatedTokenAddressSync(yesMint, autn), getAssociatedTokenAddressSync(noMint, autn)];
  const res = await conn.getMultipleAccountsInfo(atas);
  const amt = (a) => a ? Number(a.data.readBigUInt64LE(64)) / 1e6 : 0;
  console.log("AUtN round5: YES=", amt(res[0]), "NO=", amt(res[1]));
  const kp = H.loadAutomationWallet();
  console.log("builder SOL=", await H.solBalance(conn, kp.publicKey), "mUSDC=", await H.usdcBalance(conn, kp.publicKey));
  // recent signatures for builder (any resolve/create activity in last minutes?)
  const sigs = await conn.getSignaturesForAddress(kp.publicKey, { limit: 5 });
  for (const s of sigs) console.log("builder recent:", new Date(s.blockTime * 1000).toISOString(), s.signature.slice(0, 20), s.err ? "ERR" : "ok");
})().catch((e) => { console.error("PROBE FAILED:", e.message); process.exit(1); });
