// Shared devnet helpers for YesNo scripts (seed + E2E).
// DEVNET ONLY. CommonJS on purpose: @anchor-lang/core is CJS.
//
// Why manual send instead of client.send.*:
//   client.send.* -> provider.sendAndConfirm -> websocket confirm.
//   This sandbox's egress proxy breaks wss, so confirmTransaction times out
//   even when the tx lands. We send with sendRawTransaction and confirm by
//   polling getSignatureStatuses over plain HTTPS. (In the browser the SDK's
//   send.* works fine.)
//
// Secrets: the builder key is loaded from a file and NEVER printed. Only the
// public key is logged.

const fs = require("fs");
const { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { capitalPhi, i80f48ToNumber, phi } = require("@pm-amm/sdk/math");
// bs58 v6 is ESM-only: require() returns { default: {...} }. Handle both shapes.
const bs58raw = require("bs58");
const bs58 = bs58raw.decode ? bs58raw : bs58raw.default;

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const CU_HEAVY = 1_400_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getConnection() {
  return new Connection(RPC, "confirmed");
}

/** Load a keypair from a JSON array secret-key file (solana-keygen format). */
function loadKeypairFromArrayFile(path) {
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(path, "utf8")));
  return Keypair.fromSecretKey(secret);
}

/** Load the automation Solana wallet from ~/workspace/user/wallets/wallets.json (base58 key). */
function loadAutomationWallet() {
  const path = `${process.env.HOME}/workspace/user/wallets/wallets.json`;
  const j = JSON.parse(fs.readFileSync(path, "utf8"));
  const kp = Keypair.fromSecretKey(bs58.decode(j.solana.private_key_base58));
  const expected = "FLj2hrK9YXj8XyWKZ6NX4Fk38tnFsNLq6dJMokvNewQw";
  if (kp.publicKey.toBase58() !== expected) {
    throw new Error(`automation wallet mismatch: derived ${kp.publicKey.toBase58()} != ${expected}`);
  }
  return kp;
}

function getClient(conn, kp) {
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
}

function getReadClient(conn) {
  return PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
}

/** Poll getSignatureStatuses until confirmed/finalized or timeout. */
async function pollConfirm(conn, sig, tries = 45) {
  for (let i = 0; i < tries; i++) {
    const st = await conn.getSignatureStatuses([sig]);
    const s = st.value[0];
    if (s) {
      if (s.err) throw new Error(`tx failed on-chain: ${JSON.stringify(s.err)} (sig ${sig})`);
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") return s;
    }
    await sleep(2000);
  }
  throw new Error(`tx not confirmed in ${tries * 2}s: ${sig}`);
}

/** Build, sign, send and poll-confirm a transaction from ix builders. */
async function sendTx(conn, kp, ixs, label = "tx") {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: kp.publicKey, blockhash, lastValidBlockHeight });
  tx.add(...ixs);
  tx.sign(kp);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  console.log(`  ${label} sent: ${sig}`);
  await pollConfirm(conn, sig);
  return sig;
}

function computeBudgetIx() {
  return ComputeBudgetProgram.setComputeUnitLimit({ units: CU_HEAVY });
}

/** Idempotent ATA-create instructions for any of `mints` the owner lacks. */
async function ataPreIxs(conn, owner, mints) {
  const out = [];
  for (const mint of mints) {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const info = await conn.getAccountInfo(ata);
    if (!info) {
      out.push(createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, mint));
    }
  }
  return out;
}

async function solBalance(conn, owner) {
  return (await conn.getBalance(owner)) / LAMPORTS_PER_SOL;
}

async function usdcBalance(conn, owner) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  try {
    return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount);
  } catch {
    return 0;
  }
}

// ---- exact quotes, ported from predict-pm-amm.dev/helpers/pm-amm-helpers.ts (MIT) ----

const FEE_BPS = 200;
const Z_CLAMP = 5.9;

function marketState(m, now = Math.floor(Date.now() / 1000)) {
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  return { x, y, lEff, price, secondsLeft, expired: secondsLeft === 0, resolved: m.resolved, winner };
}

const base = (u) => u * capitalPhi(u) + phi(u);
function solveU(f, target, increasing) {
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (increasing ? v < target : v > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
const xFromY = (y, L) => y - L * solveU(base, y / L, true);
const yFromX = (x, L) => {
  const u = solveU((v) => base(v) - v, x / L, false);
  return x + u * L;
};

function curveOut(s, dir, dIn) {
  const { x, y, lEff: L } = s;
  const clampZ = (z) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (dir) {
    case "usdcToYes": return dIn + (x - xFromY(y + dIn, L));
    case "usdcToNo": return dIn + (y - yFromX(x + dIn, L));
    case "yesToUsdc": return y - L * base(clampZ((y - x - dIn) / L));
    case "noToUsdc": { const z = clampZ((y - x + dIn) / L); return x - L * (base(z) - z); }
    case "yesToNo": return y - yFromX(x + dIn, L);
    case "noToYes": return x - xFromY(y + dIn, L);
    default: throw new Error(`unknown direction ${dir}`);
  }
}

function quoteSwap(m, direction, amountIn, now = Math.floor(Date.now() / 1000)) {
  const s = marketState(m, now);
  if (s.resolved || s.expired) throw new Error("market is resolved or expired: no swaps");
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountIn * FEE_BPS) / 10_000) : 0;
  const gross = Math.max(Math.floor(curveOut(s, direction, amountIn - feeIn)), 0);
  const feeOut = usdcOut ? Math.floor((gross * FEE_BPS) / 10_000) : 0;
  const out = gross - feeOut;
  return { out, fee: feeIn + feeOut, avgPrice: amountIn > 0 ? out / amountIn : 0 };
}

function minOutput(q, slippageBps = 100) {
  return Math.floor((q.out * (10_000 - slippageBps)) / 10_000);
}

module.exports = {
  RPC, PROGRAM_ID, USDC_MINT, sleep,
  getConnection, loadKeypairFromArrayFile, loadAutomationWallet,
  getClient, getReadClient, pollConfirm, sendTx, computeBudgetIx, ataPreIxs,
  solBalance, usdcBalance, marketState, quoteSwap, minOutput,
};
