/**
 * §17.4 drip-lock test: two PARALLEL Worker calls for the same fresh wallet,
 * each with its OWN blockhash (the hard case — two browser tabs).
 * Expect: exactly one `ok:true`; the second is `drip-in-progress` (the
 * Durable Object lock is atomic; the old KV flag failed this test).
 * Then broadcast the signed tx and verify the wallet's on-chain SOL is
 * exactly 0.02 (one drip, never 0.04).
 *
 * Costs: 1 drip (0.02 SOL from the funder, as designed) + 1 broadcast.
 * Usage: node scripts/test-drip-lock.cjs
 */
const { Connection, Keypair, Transaction } = require("@solana/web3.js");

const RPC = "https://api.devnet.solana.com";
const DRIP_URL = "https://yesno-drip.escobarsanchez681.workers.dev";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.generate();
  const addr = kp.publicKey.toBase58();
  console.log("fresh wallet:", addr);

  // Each call gets its OWN blockhash — the hard case (two tabs). Same
  // blockhash would produce identical transactions, which cannot double-spend.
  const bh1 = await conn.getLatestBlockhash("confirmed");
  const bh2 = await conn.getLatestBlockhash("confirmed");
  const body1 = JSON.stringify({ wallet: addr, blockhash: bh1.blockhash, lastValidBlockHeight: bh1.lastValidBlockHeight });
  const body2 = JSON.stringify({ wallet: addr, blockhash: bh2.blockhash, lastValidBlockHeight: bh2.lastValidBlockHeight });
  const headers = { "content-type": "application/json", origin: "https://yesno-market.pages.dev" };

  // Two parallel calls — the exact race that double-dripped 0.04 SOL.
  const [r1, r2] = await Promise.all([
    fetch(DRIP_URL, { method: "POST", headers, body: body1 }).then((r) => r.json()),
    fetch(DRIP_URL, { method: "POST", headers, body: body2 }).then((r) => r.json()),
  ]);
  console.log("call 1:", JSON.stringify({ ok: r1.ok, error: r1.error || null }));
  console.log("call 2:", JSON.stringify({ ok: r2.ok, error: r2.error || null }));
  const oks = [r1, r2].filter((r) => r.ok);
  console.log("ok count:", oks.length, "(must be exactly 1)");

  if (oks.length === 0) {
    console.log("NO DRIP ISSUED — cannot verify on-chain balance; check errors above.");
    return;
  }
  // Broadcast the one signed transfer (same tx the browser would send).
  const raw = Buffer.from(oks[0].tx, "base64");
  const tx = Transaction.from(raw);
  const sig = await conn.sendRawTransaction(raw, { skipPreflight: false });
  console.log("broadcast sig:", sig);
  // Poll confirmation.
  for (let i = 0; i < 30; i++) {
    const st = await conn.getSignatureStatuses([sig]);
    const s = st.value[0];
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) break;
    await sleep(1000);
  }
  const bal = await conn.getBalance(kp.publicKey);
  console.log("on-chain SOL:", bal / 1e9, "(must be exactly 0.02)");
  console.log("RESULT:", oks.length <= 1 && bal === 20000000 ? "PASS" : "FAIL");
}

main().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
