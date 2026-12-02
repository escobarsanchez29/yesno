// Verify on-chain: does audit wallet DqSRcDRm... hold YES for btc-65k,
// and what does fetchAllPositions-equivalent logic return?
const { Connection, PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const fs = require("fs");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const AUDIT = new PublicKey("DqSRcDRmcQLPiniWRfS2b1bAUDjHZ1icsKpUnKrdnp2h");

// btc-65k PDA from markets.ts
const markets = fs.readFileSync("lib/markets.ts", "utf8");
const m = markets.match(/id:\s*"btc-65k"[\s\S]{0,600}?pda:\s*"([^"]+)"/);
console.log("btc-65k pda in markets.ts:", m ? m[1] : "NOT FOUND");
const PDA = new PublicKey(m[1]);

(async () => {
  const conn = new Connection(RPC, "confirmed");
  const client = PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
  const yesMint = client.yesMint(PDA);
  const noMint = client.noMint(PDA);
  console.log("yesMint:", yesMint.toBase58(), "noMint:", noMint.toBase58());
  const atas = [
    getAssociatedTokenAddressSync(yesMint, AUDIT),
    getAssociatedTokenAddressSync(noMint, AUDIT),
    getAssociatedTokenAddressSync(USDC_MINT, AUDIT),
  ];
  const res = await conn.getMultipleAccountsInfo(atas);
  const parse = (i) => res[i] ? Number(res[i].data.readBigUInt64LE(64)) / 1e6 : 0;
  console.log("fetchPosition-equivalent: yes=", parse(0), "no=", parse(1), "usdc=", parse(2));
  // Now the full fetchAllPositions path: all curated markets with pda
  const ids = [...markets.matchAll(/id:\s*"([a-z0-9-]+)",[\s\S]{0,400}?pda:\s*"([^"]+)"/g)].map(x => ({id: x[1], pda: new PublicKey(x[2])}));
  console.log("curated markets with pda:", ids.length, "includes btc-65k:", ids.some(x=>x.id==="btc-65k"));
  const allAtas = []; const index = [];
  for (const mk of ids) {
    allAtas.push(getAssociatedTokenAddressSync(client.yesMint(mk.pda), AUDIT)); index.push({id: mk.id, side: "yes"});
    allAtas.push(getAssociatedTokenAddressSync(client.noMint(mk.pda), AUDIT)); index.push({id: mk.id, side: "no"});
  }
  const out = new Map();
  for (let i = 0; i < allAtas.length; i += 90) {
    const r = await conn.getMultipleAccountsInfo(allAtas.slice(i, i+90));
    r.forEach((acc, j) => {
      const { id, side } = index[i+j];
      const amt = acc ? Number(acc.data.readBigUInt64LE(64))/1e6 : 0;
      const cur = out.get(id) ?? { yes: 0, no: 0 };
      cur[side] = amt; out.set(id, cur);
    });
  }
  const nonzero = [...out.entries()].filter(([,v]) => v.yes>0 || v.no>0);
  console.log("fetchAllPositions-equivalent nonzero:", JSON.stringify(nonzero));
})().catch(e => { console.error("ERR", e.message); process.exit(1); });
