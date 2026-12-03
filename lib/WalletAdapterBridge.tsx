// §34 — the wallet-adapter providers, client-only.
//
// This component is loaded with next/dynamic ssr:false (see
// lib/WalletAdapterMount.tsx), so it NEVER runs during the static
// export's server render — the adapter packages touch `window` and
// render a modal, and the page content is NOT inside these providers
// (it cannot be: an ssr:false wrapper would blank the static HTML).
//
// Instead the <Sync/> component inside the providers copies the live
// adapter state into lib/externalWallet.ts, and the whole app reads
// that store (see lib/useActiveWallet.ts). The modal itself lives
// here too: it opens when the store's connectRequested flag flips
// (the header's "Connect wallet" button sets it).
"use client";

import { useEffect, useMemo, useSyncExternalStore, useCallback } from "react";
import { ConnectionProvider, WalletProvider, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, useWalletModal } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import "@solana/wallet-adapter-react-ui/styles.css";
import { RPC_URL } from "./constants";
import {
  consumeConnectRequest,
  getExternalSnapshot,
  getExternalServerSnapshot,
  getLastSelectedWalletName,
  noteSelectedWallet,
  registerAdapter,
  setConnectError,
  setExternalConnecting,
  subscribeExternal,
} from "./externalWallet";

/** Copies the adapter's live state into the shared store. */
function Sync() {
  const { publicKey, connected, connecting, signTransaction, signAllTransactions, disconnect, wallet } =
    useWallet();
  const { setVisible } = useWalletModal();
  const extState = useSyncExternalStore(subscribeExternal, getExternalSnapshot, getExternalServerSnapshot);

  // Keep the store's connecting flag current.
  useEffect(() => {
    setExternalConnecting(connecting);
  }, [connecting]);

  // Track which wallet the modal last selected, so the bridge's
  // onError handler can name it (§36 P1 — onError gets only the
  // error, not the wallet).
  useEffect(() => {
    noteSelectedWallet(wallet?.adapter.name ?? null);
  }, [wallet]);

  // Register (or clear) the adapter api whenever the wallet changes.
  useEffect(() => {
    if (connected && publicKey && signTransaction && signAllTransactions) {
      registerAdapter({
        publicKey,
        walletName: wallet?.adapter.name ?? "Wallet",
        signTransaction,
        signAllTransactions,
        disconnect,
      });
    } else if (!connected && !connecting) {
      registerAdapter(null);
    }
  }, [connected, connecting, publicKey, signTransaction, signAllTransactions, disconnect, wallet]);

  // Open the modal when the header's "Connect wallet" button asks.
  useEffect(() => {
    if (extState.connectRequested) {
      setVisible(true);
      consumeConnectRequest();
    }
  }, [extState.connectRequested, setVisible]);

  return null;
}

/** Devnet only. Phantom + Solflare, the two wallets the task names. */
export default function WalletAdapterBridge() {
  const wallets = useMemo(
    () => [new PhantomWalletAdapter(), new SolflareWalletAdapter()],
    [],
  );
  // §36 P1 — connect failures used to vanish silently. The adapter
  // modal closes the instant a wallet is picked (handleWalletClick
  // calls select() then closes, before connect runs), and a failed
  // connect only reaches this onError — previously the default, which
  // just logs to the console. Picking Phantom with no extension
  // installed throws WalletNotReadyError here and the user saw
  // nothing. Now the failure is recorded in the shared store, and the
  // header popover (still open behind the modal) shows it with
  // install guidance. Solflare already surfaces its own install
  // interstitial when missing; this path covers every wallet the
  // same way, so Phantom matches it.
  const onError = useCallback((err: unknown) => {
    const name =
      getLastSelectedWalletName() ??
      (err instanceof Error && /phantom/i.test(err.message) ? "Phantom" : null) ??
      "Wallet";
    const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
    // "Not ready" is the adapter's signal for "no extension installed"
    // (PhantomWalletAdapter.connect throws WalletNotReadyError when
    // window.phantom is absent); anything else is a plain failure.
    const notInstalled = /not\s?ready|not installed|not detected/i.test(msg);
    setConnectError(name, notInstalled);
  }, []);
  return (
    <ConnectionProvider endpoint={RPC_URL}>
      <WalletProvider wallets={wallets} autoConnect onError={onError}>
        <WalletModalProvider>
          <Sync />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
