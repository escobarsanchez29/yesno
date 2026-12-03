// §34 — connected-wallet bridge (Phantom / Solflare via
// @solana/wallet-adapter), WITHOUT importing any adapter package.
//
// Why a store instead of useWallet() at the call sites: the adapter
// providers live in a client-only mount (lib/WalletAdapterBridge.tsx,
// dynamically imported with ssr:false so the static export's server
// render never touches wallet code), and the page content is NOT
// inside those providers — so no page component can call useWallet()
// directly. Instead the bridge (inside the providers) registers the
// adapter's live functions here, and every component reads this one
// store. The pattern mirrors lib/walletStore.ts.
//
// Signer split (explicit, §34a):
// - Burner active (no external wallet): trades sign with the burner
//   keypair, exactly as before — lib/burner.ts is untouched.
// - External wallet connected: trades sign with the adapter wallet.
//   getExternalClient() builds a PmAmmClient from an AnchorProvider
//   whose wallet IS the adapter (publicKey + signTransaction /
//   signAllTransactions). The SDK's send.* path builds a legacy
//   Transaction and calls provider.sendAndConfirm — i.e. it signs
//   through the adapter popup and sends + confirms through the app's
//   own connection (getConnection(), with the §33 Helius fallback).
//   That is the SDK's documented adapter integration
//   (PmAmmClient.fromProvider "from a wallet adapter"); there is no
//   separate sendTransaction call to make, because send.swap builds
//   the transaction internally. The effect is the same: the user
//   approves each trade in Phantom/Solflare, and the transaction
//   travels on the app's connection.
// - The external wallet NEVER gets burner funding (no faucet claim,
//   no SOL drip for it) and its secret key is never read, stored or
//   requested. Disconnecting returns to the play (burner) wallet.
//
// Devnet only, like everything else in this app.
"use client";

import { useSyncExternalStore } from "react";
import type { Transaction, VersionedTransaction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import { PmAmmClient as PmAmmClientClass } from "@pm-amm/sdk";
import { PROGRAM_ID, USDC_MINT } from "./constants";
import { getConnection } from "./solana";

export interface AdapterApi {
  publicKey: PublicKey;
  walletName: string;
  signTransaction: <T extends Transaction | VersionedTransaction>(tx: T) => Promise<T>;
  signAllTransactions: <T extends Transaction | VersionedTransaction>(txs: T[]) => Promise<T[]>;
  disconnect: () => Promise<void>;
}

export interface ExternalWalletState {
  connected: boolean;
  connecting: boolean;
  publicKey: PublicKey | null;
  walletName: string | null;
  /** True while a "Connect wallet" click is waiting for the modal. */
  connectRequested: boolean;
  /**
   * §36 P1 — the last connect failure, or null. The wallet-adapter
   * modal closes the moment a wallet is picked (before connect even
   * runs), and a failed connect only reaches the `onError` callback —
   * with no listener that failure was silent: picking Phantom with
   * no extension installed closed the modal and nothing happened.
   * The bridge records the failure here and the header popover shows
   * it with install guidance instead.
   */
  connectError: { walletName: string; notInstalled: boolean } | null;
}

const initialState: ExternalWalletState = {
  connected: false,
  connecting: false,
  publicKey: null,
  walletName: null,
  connectRequested: false,
  connectError: null,
};

let state: ExternalWalletState = { ...initialState };
let api: AdapterApi | null = null;
let cachedClient: { key: string; client: PmAmmClient } | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

export function subscribeExternal(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getExternalSnapshot(): ExternalWalletState {
  return state;
}

export function getExternalServerSnapshot(): ExternalWalletState {
  return initialState;
}

/** Live external-wallet state for any component (header popover, ticket). */
export function useExternalWallet(): ExternalWalletState {
  return useSyncExternalStore(subscribeExternal, getExternalSnapshot, getExternalServerSnapshot);
}

/** Ask the bridge to open the wallet modal (the "Connect wallet" button). */
export function requestConnectWallet(): void {
  if (state.connected) return;
  // A fresh attempt clears the previous failure — the popover shows
  // the new outcome, never a stale one.
  state = { ...state, connectRequested: true, connectError: null };
  emit();
}

/** The bridge calls this when a connect attempt fails (onError). */
export function setConnectError(walletName: string, notInstalled: boolean): void {
  state = { ...state, connectError: { walletName, notInstalled } };
  emit();
}

/** Clear a shown connect failure (a later successful connect also clears it). */
export function clearConnectError(): void {
  if (!state.connectError) return;
  state = { ...state, connectError: null };
  emit();
}

/**
 * The name of the wallet most recently selected in the adapter modal.
 * The `onError` callback receives only the error — not which wallet
 * was picked — so the bridge tracks the selection here (Sync updates
 * it whenever useWallet()'s selected wallet changes) and the error
 * handler reads it back to name the wallet in the message.
 */
let lastSelectedWalletName: string | null = null;

export function noteSelectedWallet(name: string | null): void {
  lastSelectedWalletName = name;
}

export function getLastSelectedWalletName(): string | null {
  return lastSelectedWalletName;
}

/** The bridge calls this once it has opened the modal. */
export function consumeConnectRequest(): void {
  if (!state.connectRequested) return;
  state = { ...state, connectRequested: false };
  emit();
}

/**
 * Called by the bridge (inside the adapter providers) whenever the
 * adapter wallet changes — connect, disconnect, account switch.
 * Passing null clears the external wallet (back to the burner).
 */
export function registerAdapter(next: AdapterApi | null): void {
  api = next;
  cachedClient = null;
  state = next
    ? {
        connected: true,
        connecting: false,
        publicKey: next.publicKey,
        walletName: next.walletName,
        connectRequested: false,
        // A successful connect clears any earlier failure (§36 P1).
        connectError: null,
      }
    : { ...initialState };
  emit();
}

/** Called by the bridge while the adapter is still connecting. */
export function setExternalConnecting(connecting: boolean): void {
  if (state.connecting === connecting) return;
  state = { ...state, connecting };
  emit();
}

/** Disconnect the external wallet (the user is back on the burner). */
export async function disconnectExternal(): Promise<void> {
  const d = api?.disconnect;
  if (d) {
    try {
      await d();
    } catch {
      // The adapter failed to disconnect cleanly — clear locally
      // anyway so the UI is back on the play wallet.
    }
  }
  registerAdapter(null);
}

/**
 * The signing pm-AMM client for the connected wallet, or null when no
 * external wallet is connected. Built from an AnchorProvider whose
 * wallet is the adapter: every send.* call signs in Phantom/Solflare
 * and sends through the app's connection (with the §33 fallback).
 * Cached per public key; rebuilt when the wallet changes.
 */
export function getExternalClient(): PmAmmClient | null {
  if (!api || !state.connected || !state.publicKey) return null;
  const key = state.publicKey.toBase58();
  if (cachedClient && cachedClient.key === key) return cachedClient.client;
  const wallet = {
    publicKey: api.publicKey,
    signTransaction: api.signTransaction,
    signAllTransactions: api.signAllTransactions,
  };
  const provider = new AnchorProvider(getConnection(), wallet as never, {
    commitment: "confirmed",
  });
  const client = PmAmmClientClass.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  cachedClient = { key, client };
  return client;
}
