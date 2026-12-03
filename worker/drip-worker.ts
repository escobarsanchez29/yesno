/**
 * YesNo SOL drip — Cloudflare Worker (free tier), devnet only.
 *
 * New visitors get 1,000 mUSDC from the pm-AMM faucet but 0 SOL, and a
 * swap needs SOL for fees — so this Worker hands out 0.02 SOL once per
 * wallet from a dedicated funder wallet (NOT the builder wallet).
 *
 * DESIGN — why the Worker never touches a Solana RPC:
 * Solana's public RPC (api.devnet.solana.com) and rpcpool.com both return
 * 403 "Your IP or provider is blocked" for requests from Cloudflare
 * Workers (their egress IPs are blocked), and no keyless public devnet
 * RPC answered from the Worker — verified 2 Dec 2026 with a probe Worker
 * (api.devnet.solana.com 403; Ankr public needs an API key; Alchemy demo
 * 429). So the Worker does NOT read balances or send transactions.
 * Instead it RETURNS A SIGNED TRANSACTION: the browser supplies a fresh
 * blockhash (its own RPC connection works fine), the Worker builds +
 * signs the 0.02 SOL transfer, and the browser broadcasts it through its
 * own connection. The funder secret never leaves the Worker.
 *
 * TWO-PHASE ISSUE / CONFIRM (§23 — the AUtN + 33Rc incidents):
 * The original design wrote the `dripped:` record at ISSUANCE, before the
 * browser broadcast. If the broadcast failed (cloud-browser RPC 429s are
 * common) the client discarded the signed transaction — and every later
 * request answered "already-dripped" for a wallet that held 0 SOL.
 * Proven 2 Dec 2026: wallets AUtNwWUL… and 33RcKXho… both have a
 * `dripped:` record whose signature NEVER landed on-chain (null status,
 * getTransaction null), balances 0. The wallets were bricked forever.
 * Now issuance and confirmation are separate:
 * - POST / issues a signed transfer and stores it under `issued:<addr>`
 *   (tx + signature + lastValidBlockHeight). The `dripped:` record is NOT
 *   written yet, and the daily/reserve counters are charged at issuance
 *   (an issued transfer is a real liability on the funder).
 * - The browser broadcasts, confirms on-chain, then POSTs /confirm with
 *   {wallet, signature}. The Worker checks the signature against the
 *   `issued:` record it signed, and only then writes `dripped:<addr>`.
 * - A repeat issue request BEFORE confirm returns the SAME signed
 *   transaction (if its blockhash is still valid) instead of refusing —
 *   replaying an identical transaction is a no-op if it already landed
 *   (same signature), and gives the browser another chance to broadcast
 *   if it never did. Counters are not charged again for a resume.
 * - A repeat issue request AFTER the stored blockhash expired gets a
 *   FRESH transaction (the old one can never land now). The client only
 *   re-asks after its own pending transaction expired, and it retries
 *   broadcast + confirm of the pending transaction first, so the
 *   landed-but-unconfirmed hole is as narrow as it can be without a
 *   Worker-side RPC (which does not exist — see above).
 * - After /confirm, any further issue request is refused
 *   "already-dripped", exactly as before.
 *
 * Anti-abuse (all enforced here, never in the browser):
 * - one drip per wallet address, forever (Cloudflare KV record, written
 *   at CONFIRM — see above)
 * - in-progress lock (§17.4): two requests for the same wallet that arrive
 *   in parallel used to BOTH pass the `dripped:` check before either one's
 *   write landed, so the wallet got 0.04 SOL (two signed transfers, both
 *   broadcast). A KV `dripping:` flag was tried first — and PROVEN
 *   insufficient by a parallel test (2 Dec 19:09 WITA): both requests read
 *   null before either write landed, both got `ok:true`. KV has no
 *   compare-and-swap, so the real lock is a Durable Object (`DripLock`
 *   below): one DO instance handles one request at a time, so its
 *   check-and-set is truly atomic — a second parallel claim gets
 *   `drip-in-progress`. The lock auto-expires after 120s (a crash
 *   mid-sign can never block the wallet for long), and `dripped:` is
 *   re-checked after taking the lock. Fail CLOSED: if the lock service
 *   errors, nothing is minted. (The browser single-flight in
 *   lib/burner.ts + the single shared wallet store close the same-page
 *   path as well — defense in depth.)
 * - max 50 drips per day (UTC, KV counter)
 * - funder reserve: the funder holds 1.0 SOL; each drip costs 0.02 SOL +
 *   ~0.000005 fee, tracked by a KV counter — drips stop after 44, leaving
 *   ~0.12 SOL reserve (never below 0.1 SOL)
 * - the recipient-balance check (< 0.005 SOL) runs in the browser, which
 *   already reads balances; a direct caller can only burn their own one
 *   drip on a wallet that does not need it
 *
 * The funder secret lives ONLY as a Worker secret (FUNDER_SECRET env var).
 * It never appears in the repo, the site bundle, or any log.
 *
 * CORS: only https://yesno-market.pages.dev may call this endpoint.
 */
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import bs58 from "bs58";

const DRIP_LAMPORTS = 20_000_000; // 0.02 SOL per new visitor
const FEE_LAMPORTS = 5_000; // ~fee of one simple transfer on devnet
const FUNDER_START_LAMPORTS = 1_000_000_000; // 1.0 SOL, funded once
const MIN_FUNDER_RESERVE_LAMPORTS = 100_000_000; // stop below 0.1 SOL
const MAX_DRIPS =
  Math.floor(
    (FUNDER_START_LAMPORTS - MIN_FUNDER_RESERVE_LAMPORTS) /
      (DRIP_LAMPORTS + FEE_LAMPORTS),
  ) - 1; // 44 — last drip still leaves >= 0.1 SOL
const DAILY_CAP = 50;
/** A blockhash stays valid ~150 slots; a stored issue is resumable while
 * the caller's fresh lastValidBlockHeight is at most this far past the
 * stored one (see the resume check in handleIssue). */
const RESUME_SLACK_SLOTS = 150;

type KV = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
};

/* Minimal structural types for the Durable Object binding (the Worker is
   bundled with esbuild, not type-checked against @cloudflare/workers-types). */
interface DurableObjectStubLike {
  fetch(input: string, init?: { method?: string }): Promise<Response>;
}
interface DurableObjectNamespaceLike {
  get(id: unknown): DurableObjectStubLike;
  idFromName(name: string): unknown;
}
interface DurableObjectStateLike {
  storage: {
    get(key: string): Promise<string | undefined>;
    put(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
}

interface Env {
  DRIPPED: KV;
  DRIP_LOCK: DurableObjectNamespaceLike;
  FUNDER_SECRET: string;
  ALLOWED_ORIGIN: string;
}

/** What an `issued:<addr>` KV record holds (JSON). */
interface IssuedDrip {
  tx: string; // base64 serialised signed transaction
  signature: string;
  lastValidBlockHeight: number;
  issuedAt: number;
}

function json(
  body: unknown,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "content-type": "application/json" },
  });
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * DripLock — a Durable Object mutex for drip claims (§17.4).
 *
 * Why a DO and not KV: Cloudflare KV has no compare-and-swap. Two
 * requests arriving in the same millisecond both read `dripped:` / a
 * `dripping:` flag as null before either write lands, so both mint —
 * proven by a parallel test (both `ok:true`). A Durable Object instance
 * processes one request at a time, so the check-and-set below is atomic:
 * exactly one of two simultaneous claims wins; the loser gets
 * `drip-in-progress`. One global instance (idFromName "drip-lock")
 * serialises ALL drip claims — volume is tiny (<= 50/day), so there is
 * no contention concern. Locks are stored durably in the DO's storage
 * with a 120s TTL enforced on claim (stale locks are ignored), so a
 * crash between claim and release can never block a wallet for long.
 *
 * Registered once via the deploy script's `migrations` (new_classes:
 * ["DripLock"]); later uploads keep the binding but must NOT resend
 * the migration (a tag can only be applied once).
 */
export class DripLock {
  private state: DurableObjectStateLike;
  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const addr = url.searchParams.get("addr") ?? "";
    if (!addr) return json({ ok: false, error: "bad-addr" }, 400, {});
    const key = `lock:${addr}`;
    if (url.pathname === "/claim") {
      const held = await this.state.storage.get(key);
      if (held && Date.now() - Number(held) < 120_000) {
        return json({ ok: false, error: "drip-in-progress" }, 200, {});
      }
      await this.state.storage.put(key, String(Date.now()));
      return json({ ok: true }, 200, {});
    }
    if (url.pathname === "/release") {
      await this.state.storage.delete(key);
      return json({ ok: true }, 200, {});
    }
    return json({ ok: false, error: "not-found" }, 404, {});
  }
}

async function takeLock(
  env: Env,
  addr: string,
): Promise<{ stub: DurableObjectStubLike; release: () => Promise<void> } | { error: string }> {
  const lockStub = env.DRIP_LOCK.get(env.DRIP_LOCK.idFromName("drip-lock"));
  let claim: { ok?: boolean };
  try {
    const claimRes = await lockStub.fetch(
      `https://lock/claim?addr=${addr}`,
      { method: "POST" },
    );
    claim = (await claimRes.json()) as { ok?: boolean };
  } catch {
    return { error: "lock unavailable" };
  }
  if (!claim.ok) return { error: "drip-in-progress" };
  const release = () =>
    lockStub
      .fetch(`https://lock/release?addr=${addr}`, { method: "POST" })
      .then(() => {})
      .catch(() => {});
  return { stub: lockStub, release };
}

function parseWallet(body: { wallet?: unknown }): PublicKey | null {
  if (typeof body.wallet !== "string") return null;
  try {
    return new PublicKey(body.wallet);
  } catch {
    return null;
  }
}

/**
 * POST / — issue a drip (or resume an unconfirmed one).
 * Body: { wallet, blockhash, lastValidBlockHeight }.
 */
async function handleIssue(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let body: { wallet?: unknown; blockhash?: unknown; lastValidBlockHeight?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: "bad-json" }, 400, corsHeaders);
  }
  const recipient = parseWallet(body);
  if (!recipient) {
    return json({ ok: false, error: "bad-wallet" }, 400, corsHeaders);
  }
  if (
    typeof body.blockhash !== "string" ||
    typeof body.lastValidBlockHeight !== "number"
  ) {
    return json({ ok: false, error: "bad-blockhash" }, 400, corsHeaders);
  }
  let blockhash: string;
  try {
    const raw = bs58.decode(body.blockhash);
    if (raw.length !== 32) throw new Error("not 32 bytes");
    blockhash = body.blockhash;
  } catch {
    return json({ ok: false, error: "bad-blockhash" }, 400, corsHeaders);
  }

  let funder: Keypair;
  try {
    funder = Keypair.fromSecretKey(bs58.decode(env.FUNDER_SECRET));
  } catch {
    return json({ ok: false, error: "funder-misconfigured" }, 500, corsHeaders);
  }

  // Declared here so the catch below can release the lock on failure too.
  let releaseLock: (() => Promise<void>) | null = null;
  try {
    // 1. One drip per wallet, forever (KV record, written at CONFIRM).
    const claimed = await env.DRIPPED.get(`dripped:${recipient.toBase58()}`);
    if (claimed) {
      return json({ ok: false, error: "already-dripped" }, 200, corsHeaders);
    }

    // 1b. Atomic in-progress lock (§17.4): take the Durable Object lock
    // BEFORE the cap/reserve checks and signing, then re-check
    // `dripped:` — a parallel request may have finished (and written its
    // record) in the gap between our reads. Fail CLOSED: if the lock
    // service errors, mint nothing.
    const locked = await takeLock(env, recipient.toBase58());
    if ("error" in locked) {
      if (locked.error === "drip-in-progress") {
        return json({ ok: false, error: "drip-in-progress" }, 200, corsHeaders);
      }
      return json({ ok: false, error: "drip-failed", detail: "lock unavailable" }, 502, corsHeaders);
    }
    releaseLock = locked.release;
    const claimedAgain = await env.DRIPPED.get(`dripped:${recipient.toBase58()}`);
    if (claimedAgain) {
      await releaseLock();
      return json({ ok: false, error: "already-dripped" }, 200, corsHeaders);
    }

    // 1c. Resume an unconfirmed issue (§23): if this wallet already has
    // a signed transfer whose blockhash is still valid, hand back THAT
    // transaction instead of minting a new one. Replaying an identical
    // transaction is a no-op if it already landed (same signature), and
    // gives the browser another chance to broadcast if it never did —
    // this is what un-bricks a wallet whose first broadcast failed.
    // The caller's fresh lastValidBlockHeight is ~current height + 150,
    // so the stored transfer is still valid while the fresh value is at
    // most RESUME_SLACK_SLOTS past the stored one.
    const issuedRaw = await env.DRIPPED.get(`issued:${recipient.toBase58()}`);
    if (issuedRaw) {
      try {
        const issued = JSON.parse(issuedRaw) as IssuedDrip;
        if (
          typeof issued.tx === "string" &&
          typeof issued.signature === "string" &&
          typeof issued.lastValidBlockHeight === "number" &&
          body.lastValidBlockHeight <= issued.lastValidBlockHeight + RESUME_SLACK_SLOTS
        ) {
          await releaseLock();
          return json(
            {
              ok: true,
              tx: issued.tx,
              signature: issued.signature,
              amountSol: 0.02,
              lastValidBlockHeight: issued.lastValidBlockHeight,
              resumed: true,
            },
            200,
            corsHeaders,
          );
        }
      } catch {
        // Corrupt issued record: fall through and mint fresh below.
      }
    }

    // 2. Daily cap (UTC day).
    const day = new Date().toISOString().slice(0, 10);
    const dayKey = `day:${day}`;
    const dayCount = Number((await env.DRIPPED.get(dayKey)) ?? "0");
    if (dayCount >= DAILY_CAP) {
      await releaseLock();
      return json({ ok: false, error: "daily-limit" }, 200, corsHeaders);
    }

    // 3. Funder reserve, from the KV drip counter (the funder is only
    // ever spent by this Worker, so the count is exact).
    const total = Number((await env.DRIPPED.get("drip-count")) ?? "0");
    if (total >= MAX_DRIPS) {
      await releaseLock();
      return json({ ok: false, error: "funder-low" }, 200, corsHeaders);
    }

    // 4. Build + sign the 0.02 SOL transfer with the browser's blockhash.
    const tx = new Transaction({
      feePayer: funder.publicKey,
      blockhash,
      lastValidBlockHeight: body.lastValidBlockHeight,
    }).add(
      SystemProgram.transfer({
        fromPubkey: funder.publicKey,
        toPubkey: recipient,
        lamports: DRIP_LAMPORTS,
      }),
    );
    tx.sign(funder);
    const signature = bs58.encode(tx.signature as Uint8Array);
    const txBase64 = uint8ToBase64(tx.serialize());

    // 5. Record the ISSUE (not the drip) before returning — the browser
    // retries the broadcast with this same transaction if sending fails,
    // and /confirm turns it into the permanent `dripped:` record once the
    // transfer lands. Counters are charged at issuance: an issued
    // transfer is a real liability on the funder. Release the lock too.
    const issued: IssuedDrip = {
      tx: txBase64,
      signature,
      lastValidBlockHeight: body.lastValidBlockHeight,
      issuedAt: Date.now(),
    };
    await env.DRIPPED.put(`issued:${recipient.toBase58()}`, JSON.stringify(issued));
    await env.DRIPPED.put(dayKey, String(dayCount + 1));
    await env.DRIPPED.put("drip-count", String(total + 1));
    await releaseLock();

    return json(
      {
        ok: true,
        tx: txBase64,
        signature,
        amountSol: 0.02,
        lastValidBlockHeight: body.lastValidBlockHeight,
      },
      200,
      corsHeaders,
    );
  } catch (e) {
    if (releaseLock) await releaseLock().catch(() => {});
    const msg = e instanceof Error ? e.message : String(e);
    return json({ ok: false, error: "drip-failed", detail: msg.slice(0, 200) }, 502, corsHeaders);
  }
}

/**
 * POST /confirm — mark an issued drip as landed (§23).
 * Body: { wallet, signature }. The signature must match the `issued:`
 * record this Worker signed for the wallet; otherwise nothing is written
 * (a caller cannot mark an arbitrary wallet as dripped). Idempotent:
 * confirming an already-confirmed wallet returns { ok: true, already: true }.
 */
async function handleConfirm(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let body: { wallet?: unknown; signature?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: "bad-json" }, 400, corsHeaders);
  }
  const recipient = parseWallet(body);
  if (!recipient || typeof body.signature !== "string") {
    return json({ ok: false, error: "bad-wallet" }, 400, corsHeaders);
  }
  const addr = recipient.toBase58();

  const already = await env.DRIPPED.get(`dripped:${addr}`);
  if (already) {
    return json({ ok: true, already: true }, 200, corsHeaders);
  }
  const issuedRaw = await env.DRIPPED.get(`issued:${addr}`);
  if (!issuedRaw) {
    return json({ ok: false, error: "no-issued-drip" }, 200, corsHeaders);
  }
  let issued: IssuedDrip;
  try {
    issued = JSON.parse(issuedRaw) as IssuedDrip;
  } catch {
    return json({ ok: false, error: "no-issued-drip" }, 200, corsHeaders);
  }
  if (issued.signature !== body.signature) {
    return json({ ok: false, error: "signature-mismatch" }, 200, corsHeaders);
  }

  // Serialise against a concurrent issue for the same wallet.
  const locked = await takeLock(env, addr);
  if ("error" in locked) {
    if (locked.error === "drip-in-progress") {
      return json({ ok: false, error: "drip-in-progress" }, 200, corsHeaders);
    }
    return json({ ok: false, error: "drip-failed", detail: "lock unavailable" }, 502, corsHeaders);
  }
  try {
    const claimedAgain = await env.DRIPPED.get(`dripped:${addr}`);
    if (claimedAgain) {
      return json({ ok: true, already: true }, 200, corsHeaders);
    }
    await env.DRIPPED.put(`dripped:${addr}`, body.signature);
    await env.DRIPPED.delete(`issued:${addr}`);
    return json({ ok: true }, 200, corsHeaders);
  } finally {
    await locked.release();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin");
    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Max-Age": "86400",
    };
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== "POST") {
      return json({ ok: false, error: "method-not-allowed" }, 405, corsHeaders);
    }
    if (origin !== env.ALLOWED_ORIGIN) {
      return json({ ok: false, error: "origin-not-allowed" }, 403, corsHeaders);
    }

    const url = new URL(request.url);
    if (url.pathname === "/confirm") {
      return handleConfirm(request, env, corsHeaders);
    }
    if (url.pathname === "/" || url.pathname === "") {
      return handleIssue(request, env, corsHeaders);
    }
    return json({ ok: false, error: "not-found" }, 404, corsHeaders);
  },
};
