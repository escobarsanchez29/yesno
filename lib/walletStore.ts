// Shared burner-wallet store — ONE wallet instance per page, shared by
// every component that needs it (sticky-header pill, home wallet box,
// market pages, positions page).
//
// Why a store instead of one useBurnerWallet() call per component:
// every call used to run its OWN funding flow (its own ensureFunded, its
// own drip request, its own balances). Two consequences, both found by a
// real-browser audit (2 Dec 2026, §17):
//   1. The header pill showed the pre-trade balance until a page change,
//      because the header's instance never re-read balances after a trade
//      made by the page's instance.
//   2. Two instances funding in parallel both asked the drip Worker for
//      0.02 SOL before either one's KV record landed — the same wallet
//      received 0.04 SOL (double drip).
// With one store, funding runs exactly once per page load, refresh() after
// a trade updates every subscriber at once, and the drip is requested once.
//
// Shape: a tiny external store (useSyncExternalStore). The snapshot object
// is only rebuilt when state actually changes, so subscribers re-render
// only on real updates. No localStorage access during render — the keypair
// is created in ensureStarted(), called from an effect (client only).
"use client";

import { Connection, Keypair, type PublicKey } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  DEVNET,
  type Balances,
  type DripResult,
  createBurnerClient,
  ensureFunded,
  exportBurner,
  getBalances,
  importBurner,
  loadOrCreateBurner,
  resetBurner,
} from "./burner";

export type BurnerStatus = "loading" | "funding" | "ready" | "error";

/** Last-known balances, cached in localStorage so a returning visitor sees
 * their wallet instantly (§19 finding #5) instead of "Setting up your
 * wallet…" while the RPC + funding sequence runs. The cache is only a
 * first-paint hint: fund() always re-reads in the background, and Buy
 * stays honest because a trade that exceeds the real balance fails
 * on-chain with a clear error. */
const BAL_CACHE_SUFFIX = ":balances-v1";
interface BalCache {
  usdc: number;
  sol: number;
  at: number;
}
function readBalCache(storageKey: string): Balances | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(storageKey + BAL_CACHE_SUFFIX);
    if (!raw) return null;
    const c = JSON.parse(raw) as BalCache;
    if (!Number.isFinite(c.usdc) || !Number.isFinite(c.sol) || c.usdc < 0 || c.sol < 0) return null;
    return { usdc: c.usdc, sol: c.sol };
  } catch {
    return null;
  }
}
function writeBalCache(storageKey: string, b: Balances): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      storageKey + BAL_CACHE_SUFFIX,
      JSON.stringify({ usdc: b.usdc, sol: b.sol, at: Date.now() }),
    );
  } catch {
    // Storage full/blocked — the cache is a hint, never fatal.
  }
}
function clearBalCache(storageKey: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(storageKey + BAL_CACHE_SUFFIX);
  } catch {
    // ignore
  }
}

/** A faucet refusal, in plain words, with when it can be tried again. */
export interface FundNotice {
  message: string;
  /** Epoch ms when the faucet should accept a retry, or null if unknown. */
  retryAt: number | null;
}

export interface WalletSnapshot {
  publicKey: PublicKey | null;
  client: PmAmmClient | null;
  connection: Connection;
  balances: Balances | null;
  status: BurnerStatus;
  error: string | null;
  /** A faucet refusal, if any — calm notice, never an error state. */
  fundNotice: FundNotice | null;
  /** The SOL drip attempt, if one ran — ok / failed + reason. */
  drip: DripResult | null;
  /** True only when a trade can actually be sent (coins + SOL for fees). */
  canTrade: boolean;
  /**
   * True while a background funding check is running AFTER the cached
   * balance is already shown (§20 finding #8: the old code flipped
   * status to "funding" on every page load, so the market page showed
   * "Setting up your free play wallet…" and Buy looked blocked for ~10s
   * even though the cached balance was already there).
   */
  backgroundRefreshing: boolean;
  /**
   * Honest first-visit progress ("Getting your 1,000 free coins…") —
   * shown only while no balance is known yet. Null otherwise.
   */
  fundingStep: string | null;
}

function parseRetryAt(reason: string, retryAfterSecs?: number): number | null {
  if (retryAfterSecs && retryAfterSecs > 0) return Date.now() + retryAfterSecs * 1000;
  // Faucet refusals carry the wait in words, e.g. "try again in 60 min".
  const m = reason.match(/(\d+)\s*min/);
  if (m) return Date.now() + Number(m[1]) * 60 * 1000;
  return null;
}

class WalletStore {
  readonly connection: Connection;
  private keypair: Keypair | null = null;
  private client: PmAmmClient | null = null;
  private balances: Balances | null = null;
  private status: BurnerStatus = "loading";
  private error: string | null = null;
  private fundNotice: FundNotice | null = null;
  private drip: DripResult | null = null;
  private backgroundRefreshing = false;
  private fundingStep: string | null = null;
  private started = false;
  private fundPromise: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private snapshot: WalletSnapshot;

  constructor(
    private storageKey: string,
    rpc: string,
  ) {
    this.connection = new Connection(rpc, "confirmed");
    this.snapshot = this.buildSnapshot();
  }

  private buildSnapshot(): WalletSnapshot {
    return {
      publicKey: this.keypair?.publicKey ?? null,
      client: this.client,
      connection: this.connection,
      balances: this.balances,
      status: this.status,
      error: this.error,
      fundNotice: this.fundNotice,
      drip: this.drip,
      canTrade: (this.balances?.usdc ?? 0) > 0 && (this.balances?.sol ?? 0) > 0,
      backgroundRefreshing: this.backgroundRefreshing,
      fundingStep: this.fundingStep,
    };
  }

  private emit() {
    this.snapshot = this.buildSnapshot();
    this.listeners.forEach((l) => l());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WalletSnapshot => this.snapshot;

  /** Same initial snapshot for server render (static export). */
  getServerSnapshot = (): WalletSnapshot => this.snapshot;

  /** Create/load the keypair and run the funding flow — exactly once. */
  ensureStarted() {
    if (this.started) return;
    this.started = true;
    this.keypair = loadOrCreateBurner(this.storageKey);
    this.client = createBurnerClient(this.connection, this.keypair);
    // Show the CACHED balances immediately (§19 finding #5): a returning
    // visitor with a funded wallet is "ready" on first paint, and Buy is
    // enabled from the cache. The funding flow still runs in the
    // background to verify and top up.
    const cached = readBalCache(this.storageKey);
    if (cached && cached.usdc > 0 && cached.sol > 0) {
      this.balances = cached;
      this.status = "ready";
    }
    this.emit();
    void this.fund();
  }

  /**
   * One funding attempt: read balances, top up via the faucet if low on
   * mUSDC, and via the drip Worker if low on SOL. Single-flight: parallel
   * callers share the one in-flight attempt (this is what stops the
   * double drip — two hook instances used to fund in parallel).
   * Only a failure to READ the balances at all (RPC down) is an error
   * state; a faucet refusal only sets fundNotice.
   *
   * §20 finding #8: when a cached balance is already on screen, the
   * background check must NOT flip status to "funding" — the old flip
   * made every page load show "Setting up your free play wallet…" and
   * Buy looked blocked for ~10s even though the wallet was ready. The
   * visible status only changes when there is nothing to show yet.
   */
  fund = (): Promise<void> => {
    if (this.fundPromise) return this.fundPromise;
    if (!this.keypair) return Promise.resolve();
    const keypair = this.keypair;
    const hadBalances = this.balances !== null;
    if (hadBalances) {
      this.backgroundRefreshing = true;
    } else {
      this.status = "funding";
      this.fundingStep = "Creating your play wallet…";
    }
    this.emit();
    this.fundPromise = (async () => {
      try {
        const {
          balances: next,
          fund: res,
          drip: dres,
        } = await ensureFunded(this.connection, keypair.publicKey, (s) => {
          if (!hadBalances) {
            this.fundingStep = s;
            this.emit();
          }
        });
        this.balances = next;
        writeBalCache(this.storageKey, next);
        this.error = null;
        this.status = "ready";
        this.drip = dres ?? null;
        this.fundNotice =
          res && !res.funded
            ? {
                message: res.reason,
                retryAt: parseRetryAt(res.reason, res.retryAfterSecs),
              }
            : null;
      } catch (e) {
        this.error =
          e instanceof Error ? e.message : "Could not read your wallet. Try again.";
        this.status = "error";
      } finally {
        this.backgroundRefreshing = false;
        this.fundingStep = null;
        this.emit();
      }
    })().finally(() => {
      this.fundPromise = null;
    });
    return this.fundPromise;
  };

  /** Re-read balances (call after a trade) — every subscriber updates. */
  refresh = async (): Promise<Balances | null> => {
    if (!this.keypair) return null;
    this.balances = await getBalances(this.connection, this.keypair.publicKey);
    writeBalCache(this.storageKey, this.balances);
    this.emit();
    return this.balances;
  };

  /**
   * Re-read balances until the read reflects the trade that just
   * happened (§26). A plain refresh() right after a swap/claim can
   * race the RPC: the public devnet RPC is load-balanced, so a read
   * landing on a node that has not seen the tx yet returns the
   * PRE-trade balance — and that stale number then gets cached and
   * shown everywhere until the next reload (a real-browser finding:
   * the home header showed 980.0 after a claim while /positions
   * showed 1,002.0). Retrying until the expected balance is observed
   * (or a short timeout) makes the post-trade balance land correctly
   * every time. Returns the last read balances, or null when no
   * attempt managed to read at all.
   *
   * §29 — this MUST NEVER THROW. During a public RPC 429 storm every
   * balance read can fail, and the trade/claim/sell callers used to
   * `await` it inside the same try block as the swap — so a 429 from
   * `getBalance` surfaced as a TRADE error ("failed to get balance of
   * account … 429") even though the swap had already landed on-chain
   * (round 14 browser test: the user saw an error for a successful
   * 16.8-share buy and had to recover the signature from Solscan).
   * A failed READ is not a failed TRADE: each attempt is now guarded,
   * a throw counts as "not yet" and retries after the gap, and when
   * no attempt reads at all this resolves null quietly — the balance
   * catches up on the next poll. Callers set their success notice
   * from the swap itself and must never let this overwrite it.
   */
  refreshExpecting = async (
    expectedUsdc: number,
    tries = 4,
    gapMs = 1500,
  ): Promise<Balances | null> => {
    if (!this.keypair) return null;
    // Tolerance: claims pay exactly (1 share = 1 coin), sells land
    // within the 1% slippage guard of the quote — 2% + 0.05 covers both.
    const tol = 0.05 + 0.02 * Math.abs(expectedUsdc);
    let last: Balances | null = null;
    for (let i = 0; i < tries; i++) {
      try {
        last = await getBalances(this.connection, this.keypair.publicKey);
      } catch {
        // Read failed (e.g. RPC 429) — not a trade failure. Retry
        // after the gap; the last successful read (if any) stands.
      }
      if (last && Math.abs(last.usdc - expectedUsdc) <= tol) break;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, gapMs));
    }
    if (last) {
      this.balances = last;
      writeBalCache(this.storageKey, last);
      this.emit();
    }
    return last;
  };

  /** Really try the faucet again (the "Try again" button). */
  retryFunding = (): Promise<void> => this.fund();

  /** Base58 secret, e.g. for a "copy my wallet" button. */
  exportKey = (): string | null => exportBurner(this.storageKey);

  /** Switch to an exported wallet (e.g. the same user on another device). */
  importKey = (secret: string): void => {
    this.keypair = importBurner(secret, this.storageKey);
    this.client = createBurnerClient(this.connection, this.keypair);
    this.balances = null;
    clearBalCache(this.storageKey);
    this.fundNotice = null;
    this.drip = null;
    this.backgroundRefreshing = false;
    this.fundingStep = null;
    this.emit();
    void this.fund();
  };

  /** Drop this wallet and start over with a new, freshly funded one. */
  reset = (): void => {
    resetBurner(this.storageKey);
    this.keypair = loadOrCreateBurner(this.storageKey);
    this.client = createBurnerClient(this.connection, this.keypair);
    this.balances = null;
    clearBalCache(this.storageKey);
    this.fundNotice = null;
    this.drip = null;
    this.backgroundRefreshing = false;
    this.fundingStep = null;
    this.emit();
    void this.fund();
  };
}

const stores = new Map<string, WalletStore>();

/** One store per (storageKey, rpc) — the whole page shares it. */
export function getWalletStore(
  storageKey = "yesno-burner",
  rpc: string = DEVNET.rpc,
): WalletStore {
  const key = `${storageKey}::${rpc}`;
  let store = stores.get(key);
  if (!store) {
    store = new WalletStore(storageKey, rpc);
    stores.set(key, store);
  }
  return store;
}

export type { WalletStore };
