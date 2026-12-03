/**
 * Burner wallets for pm-AMM devnet apps: your users trade in one tap, with no
 * wallet extension and no devnet setup.
 *
 * On first load, a keypair is created in the browser (localStorage) and funded
 * by the pm-AMM faucet (1,000 mUSDC) plus the YesNo drip Worker (0.02 SOL
 * for fees, once per wallet — the faucet's SOL drip is 0, reserve empty).
 * The returned client signs with it directly — no popups.
 *
 * DEVNET ONLY: the secret key lives in localStorage. Never use this pattern
 * with real funds; for mainnet, use a real wallet or an embedded-wallet
 * provider.
 *
 * Deps: @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token bs58
 */
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";
import { DRIP_MIN_SOL, DRIP_URL } from "./constants";

export const DEVNET = {
  rpc: "https://api.devnet.solana.com",
  programId: new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
  usdcMint: new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"), // mUSDC, 6 dp
  faucetUrl: "https://pm-amm-devnet.vercel.app/api/faucet",
};

/** Change it per app so two apps on the same domain don't share a wallet. */
const DEFAULT_KEY = "yesno-burner";

// ---- storage -------------------------------------------------------------

/** The saved burner, or a new one (saved immediately). Browser only. */
export function loadOrCreateBurner(storageKey = DEFAULT_KEY): Keypair {
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    try {
      return Keypair.fromSecretKey(bs58.decode(saved));
    } catch {
      // corrupted entry: fall through and replace it
    }
  }
  const kp = Keypair.generate();
  localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
  return kp;
}

/** Base58 secret key: importable in Phantom / Solflare, or on another device. */
export function exportBurner(storageKey = DEFAULT_KEY): string | null {
  return localStorage.getItem(storageKey);
}

/** Replace the burner with an exported one. Throws on an invalid key. */
export function importBurner(secretBase58: string, storageKey = DEFAULT_KEY): Keypair {
  const kp = Keypair.fromSecretKey(bs58.decode(secretBase58.trim()));
  localStorage.setItem(storageKey, bs58.encode(kp.secretKey));
  return kp;
}

/** Forget the burner (a fresh one is created on the next load). */
export function resetBurner(storageKey = DEFAULT_KEY): void {
  localStorage.removeItem(storageKey);
}

// ---- balances & funding ---------------------------------------------------

export interface Balances {
  sol: number;
  usdc: number;
}

export async function getBalances(connection: Connection, owner: PublicKey): Promise<Balances> {
  const ata = getAssociatedTokenAddressSync(DEVNET.usdcMint, owner);
  const [lamports, usdc] = await Promise.all([
    connection.getBalance(owner),
    connection
      .getTokenAccountBalance(ata)
      .then((b) => Number(b.value.uiAmount ?? 0))
      .catch(() => 0), // no token account yet
  ]);
  return { sol: lamports / LAMPORTS_PER_SOL, usdc };
}

export type FundResult =
  | { funded: true; signature: string; usdc: number; sol: number }
  | { funded: false; reason: string; retryAfterSecs?: number };

/**
 * Ask the faucet for mUSDC (+ devnet SOL for fees) as a "player" wallet.
 * Never throws: a refusal (e.g. 1 claim per wallet per hour) comes back as
 * `{ funded: false, reason }` so the UI can show it.
 */
export async function fundBurner(connection: Connection, owner: PublicKey): Promise<FundResult> {
  try {
    const res = await fetch(DEVNET.faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58(), role: "player" }),
    });
    const body = await res.json();
    if (!res.ok) {
      const retry = Number(res.headers.get("Retry-After")) || undefined;
      return { funded: false, reason: body.error ?? `faucet ${res.status}`, retryAfterSecs: retry };
    }
    await connection.confirmTransaction(body.signature, "confirmed");
    return { funded: true, signature: body.signature, usdc: body.amount, sol: body.sol ?? 0 };
  } catch (e) {
    // fetch() only throws on network / CORS failures, with a cryptic message.
    const msg = e instanceof Error ? e.message : String(e);
    return { funded: false, reason: `faucet unreachable (${msg})` };
  }
}

/** Below these, `ensureFunded` asks the faucet for a top-up. */
export const LOW = { sol: 0.003, usdc: 10 };

export interface DripResult {
  attempted: boolean;
  ok: boolean;
  signature?: string;
  reason?: string;
  /** True when the Worker handed back a previously issued transfer (§23). */
  resumed?: boolean;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Pending drip (§23): the signed transfer the Worker issued for this
 * wallet, kept in localStorage until the transfer is confirmed on-chain
 * AND acknowledged by the Worker's /confirm endpoint. The original bug:
 * a broadcast failure discarded the signed transaction, but the Worker
 * had already recorded the wallet as dripped — every later request got
 * "already-dripped" for a wallet holding 0 SOL (wallets AUtNwWUL… and
 * 33RcKXho…, proven 2 Dec 2026). A pending record is never dropped on
 * failure; the next funding attempt resumes it instead of asking for a
 * new drip.
 */
interface PendingDrip {
  tx: string; // base64 serialised signed transaction
  signature: string;
  lastValidBlockHeight: number;
}

function pendingDripKey(owner: PublicKey): string {
  return `yesno-pending-drip:${owner.toBase58()}`;
}

function loadPendingDrip(owner: PublicKey): PendingDrip | null {
  try {
    const raw = localStorage.getItem(pendingDripKey(owner));
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingDrip;
    if (typeof p.tx !== "string" || typeof p.signature !== "string" || typeof p.lastValidBlockHeight !== "number") return null;
    return p;
  } catch {
    return null;
  }
}

function savePendingDrip(owner: PublicKey, p: PendingDrip): void {
  try {
    localStorage.setItem(pendingDripKey(owner), JSON.stringify(p));
  } catch {
    // storage full/blocked: the Worker can still resume the issue (§23),
    // the local copy is only an optimisation.
  }
}

function clearPendingDrip(owner: PublicKey): void {
  try {
    localStorage.removeItem(pendingDripKey(owner));
  } catch {
    // ignore
  }
}

/** A stored transfer is still broadcastable while the caller's fresh
 * lastValidBlockHeight is at most 150 slots past the stored one (same
 * rule as the Worker's resume check). */
function pendingExpired(pending: PendingDrip, freshLastValidBlockHeight: number): boolean {
  return freshLastValidBlockHeight > pending.lastValidBlockHeight + 150;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Tell the Worker an issued transfer landed, so it writes the permanent
 * `dripped:` record. Idempotent — retrying is safe. Returns true on
 * { ok: true } (including { already: true }). */
async function confirmDrip(owner: PublicKey, signature: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${DRIP_URL}/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: owner.toBase58(), signature }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body && body.ok) return true;
      // A definite refusal (no issued record / wrong signature) is not
      // worth retrying — but the SOL already landed, so the caller still
      // reports success; the pending record stays and the next funding
      // attempt retries the confirm.
      if (res.ok && body && typeof body.error === "string") return false;
    } catch {
      // network failure: retry below
    }
    await sleep(500 * (attempt + 1));
  }
  return false;
}

/**
 * Broadcast a signed drip transfer (with retries — the cloud RPC 429s
 * often enough that one attempt is not reliable), confirm it on-chain,
 * then acknowledge it to the Worker. The pending record is cleared only
 * after the Worker confirms the `dripped:` record; any failure leaves it
 * in place for the next attempt to resume.
 */
async function settleDrip(
  connection: Connection,
  owner: PublicKey,
  pending: PendingDrip,
): Promise<DripResult> {
  let sig: string | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      sig = await connection.sendRawTransaction(base64ToBytes(pending.tx), {
        skipPreflight: false,
      });
      break;
    } catch (e) {
      if (attempt === 2) {
        const msg = e instanceof Error ? e.message : String(e);
        return { attempted: true, ok: false, reason: `broadcast failed (${msg})` };
      }
      await sleep(500 * (attempt + 1));
    }
  }
  if (!sig) return { attempted: true, ok: false, reason: "broadcast failed" };
  try {
    await connection.confirmTransaction(sig, "confirmed");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { attempted: true, ok: false, reason: `confirm failed (${msg})` };
  }
  // The SOL landed. Acknowledge it so the Worker writes the permanent
  // record; if the ack itself fails, the pending record stays and the
  // next funding attempt retries it (replaying this transfer is a no-op).
  if (await confirmDrip(owner, pending.signature)) {
    clearPendingDrip(owner);
  }
  return { attempted: true, ok: true, signature: sig };
}

/**
 * Ask the YesNo drip Worker for 0.02 SOL (once per wallet, forever).
 * The Worker returns a SIGNED transfer — it never touches a Solana RPC
 * (public RPCs block Cloudflare Workers, so the Worker cannot read
 * balances or send transactions itself). This broadcasts the signed
 * transaction through the browser's own connection, which works fine.
 * Never throws: any failure comes back as `{ ok: false, reason }`.
 *
 * Single-flight (§17.4): concurrent calls for the same wallet share one
 * in-flight request. Two useBurnerWallet instances used to call this in
 * parallel and both got a signed drip before either KV record landed —
 * the same wallet received 0.04 SOL. The shared wallet store
 * (lib/walletStore.ts) already funds once per page; this dedupe is the
 * second layer, so no caller can ever fire two drips at once.
 *
 * Resume (§23): a pending transfer from a previous attempt is broadcast
 * first (see settleDrip); only when there is no usable pending transfer
 * is a new one requested. A broadcast failure therefore never loses the
 * drip — the wallet retries the SAME transaction instead of being told
 * it already used its one free drip.
 */
const dripInflight = new Map<string, Promise<DripResult>>();

export function requestDrip(connection: Connection, owner: PublicKey): Promise<DripResult> {
  const key = owner.toBase58();
  const existing = dripInflight.get(key);
  if (existing) return existing;
  const p = requestDripInner(connection, owner).finally(() => {
    if (dripInflight.get(key) === p) dripInflight.delete(key);
  });
  dripInflight.set(key, p);
  return p;
}

async function requestDripInner(connection: Connection, owner: PublicKey): Promise<DripResult> {
  try {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");

    // 1. Resume a pending transfer from an earlier attempt, if it is
    // still within its blockhash window.
    const pending = loadPendingDrip(owner);
    if (pending) {
      if (!pendingExpired(pending, lastValidBlockHeight)) {
        return settleDrip(connection, owner, pending);
      }
      clearPendingDrip(owner);
    }

    // 2. No usable pending transfer: ask the Worker for one. (If the
    // Worker still holds an unconfirmed issue for this wallet, it hands
    // back the SAME transaction — see the Worker, §23.)
    const res = await fetch(DRIP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        wallet: owner.toBase58(),
        blockhash,
        lastValidBlockHeight,
      }),
    });
    const body = await res.json();
    if (!res.ok || !body.ok) {
      return { attempted: true, ok: false, reason: body.error ?? `drip ${res.status}` };
    }
    const issued: PendingDrip = {
      tx: body.tx,
      signature: body.signature,
      lastValidBlockHeight:
        typeof body.lastValidBlockHeight === "number"
          ? body.lastValidBlockHeight
          : lastValidBlockHeight,
    };
    // Persist BEFORE broadcasting: a failure from here on must resume
    // this exact transaction, never ask for a new one.
    savePendingDrip(owner, issued);
    const result = await settleDrip(connection, owner, issued);
    if (body.resumed) result.resumed = true;
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { attempted: true, ok: false, reason: msg };
  }
}

/**
 * Fund the wallet if it is low on SOL or mUSDC.
 *
 * mUSDC comes from the pm-AMM faucet (called only when mUSDC is low — it
 * is the only thing that faucet reliably gives; calling it for a wallet
 * that only lacks SOL would burn its 1-claim-per-hour quota for nothing).
 * SOL comes from the YesNo drip Worker (0.02 SOL, once per wallet):
 * the faucet's SOL drip is 0 ("solSkipped: reserve", verified 2 Dec
 * 2026), the public RPC airdrop is closed on devnet (HTTP 410), and the
 * Solana web faucet needs a human to solve a captcha. A wallet with coins
 * but 0 SOL therefore cannot trade until the drip lands — the UI says so
 * plainly (see lib/WalletBox.tsx) instead of pretending the wallet is
 * broken. Callers gate trading on `canTrade` (lib/useBurnerWallet.ts).
 */
export async function ensureFunded(
  connection: Connection,
  owner: PublicKey,
  onStep?: (step: string) => void,
) {
  const before = await getBalances(connection, owner);
  if (before.sol >= DRIP_MIN_SOL && before.usdc >= LOW.usdc) {
    return { balances: before, fund: null, drip: null };
  }
  const fund =
    before.usdc < LOW.usdc
      ? await (async () => {
          onStep?.("Getting your 1,000 free coins…");
          return fundBurner(connection, owner);
        })()
      : null;
  let balances = fund?.funded ? await getBalances(connection, owner) : before;
  let drip: DripResult | null = null;
  if (balances.sol < DRIP_MIN_SOL) {
    onStep?.("Getting a little SOL for fees…");
    drip = await requestDrip(connection, owner);
    if (drip.ok) balances = await getBalances(connection, owner);
  }
  return { balances, fund, drip };
}

// ---- signing client -------------------------------------------------------

/** Anchor wallet interface backed by a local keypair (signs without popups). */
export function keypairWallet(kp: Keypair) {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) =>
      txs.map(sign),
  };
}

/** A pm-AMM client that signs with the burner. */
export function createBurnerClient(connection: Connection, kp: Keypair): PmAmmClient {
  const provider = new AnchorProvider(connection, keypairWallet(kp), { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, DEVNET.programId, DEVNET.usdcMint);
}
