// §34 — the ACTIVE wallet: burner (play) wallet, or a connected real
// wallet (Phantom / Solflare), in ONE shape.
//
// The return type is BurnerWallet + `source`, so every existing call
// site (market ticket, /positions, home, header pill, wallet box)
// keeps working unchanged — it just reads the active wallet instead
// of always the burner. When no external wallet is connected the
// object IS the burner wallet, byte for byte: the burner flow is
// untouched.
//
// When an external wallet IS connected:
// - publicKey / client / balances / canTrade all come from it. The
//   client is the adapter-backed PmAmmClient (lib/externalWallet.ts):
//   trades sign in Phantom/Solflare and send through the app's
//   connection. Positions, balances and the "Your picks" slip all read
//   for the external address, so nothing shows the burner's numbers.
// - refresh / refreshExpecting re-read the external balances with
//   getBalances (never throw — same §29 contract as the burner path).
//   The cross-tab balance ping is burner-only (keyed by the burner
//   storage key), so the external path skips it.
// - retryFunding claims the pm-AMM faucet's 1,000 play coins FOR the
//   external address (the faucet accepts any wallet address). SOL for
//   fees still has to come from the user — the YesNo SOL drip is once
//   per burner wallet and never touches a connected wallet.
// - exportKey / importKey / reset still act on the burner wallet
//   (they are burner concepts — a connected wallet's keys are never
//   read, stored or requested). The UI never offers them while an
//   external wallet is active.
"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fundBurner, getBalances, type Balances } from "./burner";
import { useBurnerWallet, type BurnerStatus, type BurnerWallet } from "./useBurnerWallet";
import { getConnection } from "./solana";
import { friendlyErrorMessage } from "./friendlyError";
import {
  disconnectExternal,
  getExternalClient,
  getExternalSnapshot,
  getExternalServerSnapshot,
  subscribeExternal,
} from "./externalWallet";
import type { FundNotice } from "./walletStore";

export type ActiveWallet = BurnerWallet & {
  /** Which wallet is active right now. */
  source: "burner" | "external";
  /** Adapter name ("Phantom" / "Solflare") when external, else null. */
  walletName: string | null;
  /** Disconnect the external wallet — back to the play wallet. */
  disconnectExternal: () => Promise<void>;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function useActiveWallet(): ActiveWallet {
  const burner = useBurnerWallet();
  const ext = useSyncExternalStore(subscribeExternal, getExternalSnapshot, getExternalServerSnapshot);
  const [extBalances, setExtBalances] = useState<Balances | null>(null);
  const [extStatus, setExtStatus] = useState<BurnerStatus>("loading");
  const [extError, setExtError] = useState<string | null>(null);
  const extBalancesRef = useRef<Balances | null>(null);
  extBalancesRef.current = extBalances;

  // Read the external wallet's balances whenever it (dis)connects.
  useEffect(() => {
    if (!ext.connected || !ext.publicKey) {
      setExtBalances(null);
      setExtStatus("loading");
      setExtError(null);
      return;
    }
    const pk = ext.publicKey;
    let cancelled = false;
    setExtStatus("funding");
    void (async () => {
      try {
        const b = await getBalances(getConnection(), pk);
        if (cancelled) return;
        setExtBalances(b);
        setExtStatus("ready");
        setExtError(null);
      } catch (e) {
        if (cancelled) return;
        // §40 — never surface the raw error (same class as the §39
        // click-test claim error): one short plain sentence.
        setExtError(friendlyErrorMessage(e));
        setExtStatus("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ext.connected, ext.publicKey]);

  const refreshExt = useCallback(async (): Promise<Balances | null> => {
    const pk = getExternalSnapshot().publicKey;
    if (!pk) return null;
    try {
      const b = await getBalances(getConnection(), pk);
      setExtBalances(b);
      setExtStatus("ready");
      setExtError(null);
      return b;
    } catch (e) {
      // §40 — never surface the raw error (same class as the §39
      // click-test claim error): one short plain sentence.
      setExtError(friendlyErrorMessage(e));
      setExtStatus("error");
      throw e;
    }
  }, []);

  // Same contract as the burner's refreshExpecting (§26/§29): re-read
  // until the read shows the expected post-trade amount, NEVER throw —
  // a failed balance read is not a failed trade.
  const refreshExpectingExt = useCallback(
    async (expectedUsdc: number, tries = 4, gapMs = 1500): Promise<Balances | null> => {
      const pk = getExternalSnapshot().publicKey;
      if (!pk) return null;
      const tol = 0.05 + 0.02 * Math.abs(expectedUsdc);
      let last: Balances | null = null;
      for (let i = 0; i < tries; i++) {
        try {
          last = await getBalances(getConnection(), pk);
        } catch {
          // Read failed (e.g. RPC 429) — not a trade failure. Retry.
        }
        if (last && Math.abs(last.usdc - expectedUsdc) <= tol) break;
        if (i < tries - 1) await sleep(gapMs);
      }
      if (last) {
        setExtBalances(last);
        setExtStatus("ready");
        setExtError(null);
      }
      return last;
    },
    [],
  );

  // Claim the faucet's 1,000 play coins for the CONNECTED address.
  const retryFundingExt = useCallback(async (): Promise<void> => {
    const pk = getExternalSnapshot().publicKey;
    if (!pk) return;
    setExtStatus("funding");
    try {
      await fundBurner(getConnection(), pk);
    } catch {
      // fundBurner never throws by design; this is belt and braces.
    }
    try {
      await refreshExt();
    } catch {
      // A failed re-read leaves the old balances; the next poll retries.
    }
  }, [refreshExt]);

  if (!ext.connected || !ext.publicKey) {
    return {
      ...burner,
      source: "burner",
      walletName: null,
      disconnectExternal,
    };
  }

  const pk = ext.publicKey;
  const canTrade = (extBalances?.usdc ?? 0) > 0 && (extBalances?.sol ?? 0) > 0;
  const fundNotice: FundNotice | null =
    extStatus === "ready" && (extBalances?.usdc ?? 0) < 10
      ? {
          message: "Your connected wallet is low on play coins — get 1,000 free from the faucet.",
          retryAt: null,
        }
      : null;

  return {
    publicKey: pk,
    client: getExternalClient(),
    connection: getConnection(),
    balances: extBalances,
    status: extStatus,
    error: extError,
    fundNotice,
    drip: null,
    canTrade,
    backgroundRefreshing: extStatus === "funding" && extBalances !== null,
    fundingStep:
      extStatus === "funding" && extBalances === null
        ? "Reading your connected wallet…"
        : null,
    refresh: refreshExt,
    refreshExpecting: refreshExpectingExt,
    retryFunding: retryFundingExt,
    exportKey: burner.exportKey,
    importKey: burner.importKey,
    reset: burner.reset,
    source: "external",
    walletName: ext.walletName,
    disconnectExternal,
  };
}
