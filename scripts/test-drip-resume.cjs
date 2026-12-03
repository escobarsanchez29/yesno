/**
 * §23 drip verification — mimics the browser flow exactly:
 * issue -> broadcast -> confirm -> POST /confirm.
 * Tests: A happy path, B resume-without-broadcast, C expired-issue
 * re-issue, D repair check for the previously bricked AUtN wallet.
 * Costs 5 drip quota (A,B,Cx2,D); 4 transfers land (0.08 SOL).
 */
const { Connection, Keypair, PublicKey, Transaction } = require("@solana/web3.js");
const RPC = "https://api.devnet.solana.com";
const DRIP_URL = "https://yesno-drip.escobarsanchez681.workers.dev";
const HEADERS = { "content-type": "application/json", origin: "https://yesno-market.pages.dev" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function issue(conn, addr) {
  const bh = await conn.getLatestBlockhash("confirmed");
  const r = await fetch(DRIP_URL, { method: "POST", headers: HEADERS,
    body: JSON.stringify({ wallet: addr, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }) });
  return r.json();
}
async function confirmCall(addr, sig) {
  const r = await fetch(`${DRIP_URL}/confirm`, { method: "POST", headers: HEADERS,
    body: JSON.stringify({ wallet: addr, signature: sig }) });
  return r.json();
}
async function broadcastAndConfirm(conn, txB64) {
  const raw = Buffer.from(txB64, "base64");
  let sig = null;
  for (let i = 0; i < 5; i++) {
    try { sig = await conn.sendRawTransaction(raw, { skipPreflight: false }); break; }
    catch (e) { console.log("  broadcast attempt", i + 1, "failed:", String(e.message).slice(0, 80)); await sleep(1500); }
  }
  if (!sig) throw new Error("broadcast failed 5x");
  for (let i = 0; i < 10; i++) {
    const st = await conn.getSignatureStatuses([sig]);
    if (st.value[0] && (st.value[0].confirmationStatus === "confirmed" || st.value[0].confirmationStatus === "finalized")) return sig;
    if (st.value[0] && st.value[0].err) throw new Error("tx failed on-chain: " + JSON.stringify(st.value[0].err));
    await sleep(2000);
  }
  throw new Error("confirm timed out for " + sig);
}
async function balance(conn, addr) {
  return (await conn.getBalance(new PublicKey(addr))) / 1e9;
}
function check(name, cond, extra = "") {
  console.log((cond ? "PASS" : "FAIL") + " — " + name + (extra ? " (" + extra + ")" : ""));
  if (!cond) process.exitCode = 1;
}

async function main() {
  const conn = new Connection(RPC, "confirmed");

  // ---- Test A: happy path ----
  console.log("== Test A: happy path ==");
  const a = Keypair.generate(); const aAddr = a.publicKey.toBase58();
  const a1 = await issue(conn, aAddr);
  check("A1 issue ok", a1.ok === true, "resumed=" + a1.resumed);
  check("A2 response carries LVBH", typeof a1.lastValidBlockHeight === "number");
  const aSig = await broadcastAndConfirm(conn, a1.tx);
  check("A3 broadcast sig == issued sig", aSig === a1.signature);
  const aConf = await confirmCall(aAddr, a1.signature);
  check("A4 /confirm ok", aConf.ok === true, JSON.stringify(aConf));
  check("A5 balance exactly 0.02", (await balance(conn, aAddr)) === 0.02, "bal=" + (await balance(conn, aAddr)));
  const a2 = await issue(conn, aAddr);
  check("A6 second issue refused already-dripped", a2.ok === false && a2.error === "already-dripped", JSON.stringify({ ok: a2.ok, error: a2.error }));
  const aConf2 = await confirmCall(aAddr, a1.signature);
  check("A7 /confirm again idempotent", aConf2.ok === true && aConf2.already === true, JSON.stringify(aConf2));

  // ---- Test B: issue, don't broadcast, issue again -> same tx ----
  console.log("== Test B: resume without broadcast ==");
  const b = Keypair.generate(); const bAddr = b.publicKey.toBase58();
  const b1 = await issue(conn, bAddr);
  check("B1 issue ok", b1.ok === true);
  const b2 = await issue(conn, bAddr);
  check("B2 second issue returns SAME tx", b2.ok === true && b2.tx === b1.tx && b2.signature === b1.signature, "resumed=" + b2.resumed);
  check("B3 resumed flag set", b2.resumed === true);
  const bSig = await broadcastAndConfirm(conn, b2.tx);
  check("B4 broadcast sig == issued sig", bSig === b1.signature);
  const bConf = await confirmCall(bAddr, b1.signature);
  check("B5 /confirm ok", bConf.ok === true);
  check("B6 balance exactly 0.02", (await balance(conn, bAddr)) === 0.02);
  const b3 = await issue(conn, bAddr);
  check("B7 second issue after confirm refused", b3.ok === false && b3.error === "already-dripped");

  // ---- Test C: issue, let blockhash expire, issue again -> fresh tx ----
  console.log("== Test C: expired issue re-issues fresh ==");
  const c = Keypair.generate(); const cAddr = c.publicKey.toBase58();
  const c1 = await issue(conn, cAddr);
  check("C1 issue ok", c1.ok === true);
  console.log("  waiting for blockhash expiry (LVBH", c1.lastValidBlockHeight + ")...");
  const t0 = Date.now();
  for (;;) {
    const bh = await conn.getLatestBlockhash("confirmed");
    if (bh.lastValidBlockHeight > c1.lastValidBlockHeight + 150) break;
    if (Date.now() - t0 > 300000) throw new Error("expiry wait timed out");
    await sleep(10000);
  }
  console.log("  expired after", Math.round((Date.now() - t0) / 1000) + "s");
  const c2 = await issue(conn, cAddr);
  check("C2 re-issue ok after expiry", c2.ok === true, JSON.stringify({ ok: c2.ok, error: c2.error }));
  check("C3 fresh tx (different signature)", c2.signature !== c1.signature, "resumed=" + c2.resumed);
  const cSig = await broadcastAndConfirm(conn, c2.tx);
  check("C4 broadcast fresh sig", cSig === c2.signature);
  const cConf = await confirmCall(cAddr, c2.signature);
  check("C5 /confirm ok", cConf.ok === true);
  check("C6 balance exactly 0.02", (await balance(conn, cAddr)) === 0.02);
  const c3 = await issue(conn, cAddr);
  check("C7 second issue after confirm refused", c3.ok === false && c3.error === "already-dripped");

  // ---- Test D: previously bricked AUtN wallet ----
  console.log("== Test D: repaired AUtN wallet ==");
  const dAddr = "AUtNwWULNWCwY3rxnmhkRA7VMqids9Y3ik1hEtLHaWEq";
  const dBefore = await balance(conn, dAddr);
  const d1 = await issue(conn, dAddr);
  check("D1 issue ok (record was deleted)", d1.ok === true, JSON.stringify({ ok: d1.ok, error: d1.error }));
  const dSig = await broadcastAndConfirm(conn, d1.tx);
  check("D2 broadcast sig == issued sig", dSig === d1.signature);
  const dConf = await confirmCall(dAddr, d1.signature);
  check("D3 /confirm ok", dConf.ok === true);
  const dAfter = await balance(conn, dAddr);
  check("D4 balance rose by exactly 0.02", Math.abs((dAfter - dBefore) - 0.02) < 1e-9, dBefore + " -> " + dAfter);
  const d2 = await issue(conn, dAddr);
  check("D5 second issue refused", d2.ok === false && d2.error === "already-dripped");

  // funder balance
  const funder = new PublicKey("EbK16o7NreeYK2THsjv4EuwmRWLnfGE9aKW7oZkQjs19");
  console.log("funder balance SOL:", (await conn.getBalance(funder)) / 1e9);
  console.log("done. exitCode:", process.exitCode || 0);
}
main().catch((e) => { console.error("FATAL", e); process.exit(1); });
