"use client";
/**
 * React hook: a funded devnet burner wallet + a signing pm-AMM client.
 *
 *   const { client, publicKey, balances, status, error, refresh } = useBurnerWallet();
 *   await client?.send.swap(market, "usdcToYes", 5_000_000, minOut);
 *   refresh();
 *
 * Thin wrapper over the shared wallet store (lib/walletStore.ts): every
 * component on the page — sticky-header pill, home wallet box, market
 * pages, positions page — reads the SAME wallet instance. Funding runs
 * exactly once per page load and refresh() after a trade updates every
 * subscriber at once (the header pill used to show the pre-trade balance
 * until a page change, and two parallel funding flows double-dripped
 * 0.04 SOL — both fixed by the single store, §17).
 *
 * Wallet UX rules (fixed 2 Dec 2026 after a real-browser QA found the box
 * showing only a red error, no address, no balance, and a dead Buy button):
 * - The box ALWAYS shows the wallet address + live balances, even when the
 *   faucet refuses (lib/WalletBox.tsx renders from these fields).
 * - `status` is "error" ONLY when the balances themselves could not be read
 *   (RPC down). A faucet refusal is not an error state: it is `fundNotice`.
 * - `canTrade` is the honest gate for the Buy/Sell/Claim buttons: coins > 0
 *   AND SOL > 0. A swap needs SOL for fees, and the pm-AMM faucet's SOL
 *   drip is 0 (reserve empty) — so new wallets get their SOL from the
 *   YesNo drip Worker (0.02 SOL, once per wallet; see lib/burner.ts).
 *   `drip` reports that attempt (ok / failed + reason) for the UI.
 * - `retryFunding()` really retries the faucet (the old "Try again" button
 *   only re-read balances, which never fixed anything).
 *
 * See burner.ts for the DEVNET-ONLY caveat.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { DEVNET } from "./burner";
import { getWalletStore } from "./walletStore";

export type { BurnerStatus, FundNotice } from "./walletStore";

export function useBurnerWallet(opts: { storageKey?: string; rpc?: string } = {}) {
  const { storageKey = "yesno-burner", rpc = DEVNET.rpc } = opts;
  const store = getWalletStore(storageKey, rpc);
  const snap = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );

  // Create/load the keypair + run the funding flow once (client only).
  useEffect(() => {
    store.ensureStarted();
  }, [store]);

  // §26 — self-correct a stale balance when the user comes back: the
  // header pill reads this same store, but a balance read that raced a
  // just-sent trade can cache the pre-trade number, and nothing
  // re-reads it until the next reload. On return to a visible tab
  // (or window focus) re-read — throttled to once per 15s so a
  // focus/blur flurry never spams the RPC.
  const lastAutoRefresh = useRef(0);
  useEffect(() => {
    const maybeRefresh = () => {
      if (document.hidden) return;
      if (Date.now() - lastAutoRefresh.current < 15_000) return;
      lastAutoRefresh.current = Date.now();
      void store.refresh().catch(() => {
        // A failed background refresh is not an error state — the
        // shown balance stays, and the next return retries.
      });
    };
    const onVis = () => {
      if (!document.hidden) maybeRefresh();
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", maybeRefresh);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", maybeRefresh);
    };
  }, [store]);

  return {
    publicKey: snap.publicKey,
    client: snap.client,
    connection: snap.connection,
    balances: snap.balances,
    status: snap.status,
    error: snap.error,
    /** A faucet refusal, if any — calm notice, never an error state. */
    fundNotice: snap.fundNotice,
    /** The SOL drip attempt, if one ran — ok / failed + reason. */
    drip: snap.drip,
    /** True only when a trade can actually be sent (coins + SOL for fees). */
    canTrade: snap.canTrade,
    /** True while a background funding check runs behind a shown balance. */
    backgroundRefreshing: snap.backgroundRefreshing,
    /** Honest first-visit progress, or null once a balance is known. */
    fundingStep: snap.fundingStep,
    /** Re-read balances — every subscriber (incl. the header pill) updates. */
    refresh: store.refresh,
    /** Re-read balances until the read shows the expected post-trade
     * amount (§26 — kills the stale-balance race after a trade/claim). */
    refreshExpecting: store.refreshExpecting,
    retryFunding: store.retryFunding,
    /** Base58 secret, e.g. for a "copy my wallet" button. */
    exportKey: store.exportKey,
    /** Switch to an exported wallet (e.g. the same user on another device). */
    importKey: store.importKey,
    /** Drop this wallet and start over with a new, freshly funded one. */
    reset: store.reset,
  };
}

export type BurnerWallet = ReturnType<typeof useBurnerWallet>;
