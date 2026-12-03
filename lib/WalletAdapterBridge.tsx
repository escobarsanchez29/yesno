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

import { useEffect, useMemo, useSyncExternalStore, useCallback, useState } from "react";
import { ConnectionProvider, WalletProvider, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, useWalletModal } from "@solana/wallet-adapter-react-ui";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import "@solana/wallet-adapter-react-ui/styles.css";
import { RPC_URL } from "./constants";
import {
  clearConnectError,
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
  // §37 — "Connect wallet" attempts this session (see the not-installed
  // effect below): the modal is opened from the header, the pick happens
  // later, and a re-pick of an already-selected wallet is a no-op in the
  // adapter (changeWallet returns early when the name is unchanged), so
  // the attempt count — not a wallet change — is what re-triggers the
  // check on every try.
  const [connectAttempts, setConnectAttempts] = useState(0);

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

  // §37 P1 — a picked wallet that is NOT INSTALLED never reaches
  // `onError` at all, which is why the §36 fix did not surface in the
  // cloud browser. Verified against the installed adapter source
  // (@solana/wallet-adapter-react WalletProviderBase + the Phantom
  // adapter): the auto-connect effect returns early unless the
  // selected wallet's readyState is Installed/Loadable, and the
  // modal's handleWalletClick only calls select() + close — it never
  // calls connect(). So picking Phantom with no extension attempts
  // NO connect, throws NOTHING, and onError is never invoked: the
  // modal just closes silently and no failure is ever recorded.
  // Detect it here instead, from the selected wallet's own readyState:
  // NotDetected/Unsupported after a connect attempt this session means
  // the picked wallet is not installed. Declared AFTER the
  // registerAdapter effect above on purpose — that effect also runs
  // when the wallet changes (connected=false, connecting=false →
  // registerAdapter(null), which clears any recorded error), so this
  // effect must run later in the same commit to record after the wipe.
  // The gate is the attempt count, not the mount: a wallet restored
  // from localStorage must not nag before the user asks to connect.
  // If the extension injects late, readyState flips to Installed, the
  // auto-connect runs, and the success path clears the error.
  useEffect(() => {
    if (connectAttempts === 0 || !wallet) return;
    const name = wallet.adapter.name;
    if (
      wallet.readyState === WalletReadyState.NotDetected ||
      wallet.readyState === WalletReadyState.Unsupported
    ) {
      setConnectError(name, true);
    } else if (
      wallet.readyState === WalletReadyState.Installed ||
      wallet.readyState === WalletReadyState.Loadable
    ) {
      if (getExternalSnapshot().connectError?.walletName === name) {
        clearConnectError();
      }
    }
  }, [wallet, connectAttempts]);

  // Open the modal when the header's "Connect wallet" button asks.
  // §37 — also count the attempt (see the not-installed effect below).
  useEffect(() => {
    if (extState.connectRequested) {
      setConnectAttempts((n) => n + 1);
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
  // just logs to the console. Now the failure is recorded in the
  // shared store, and the header popover shows it with install
  // guidance. Solflare already surfaces its own install interstitial
  // when missing; this path covers every wallet the same way, so
  // Phantom matches it.
  // §37 — correction to the §36 diagnosis: a NOT-INSTALLED wallet
  // never reaches this onError (the provider never attempts the
  // connect — see the readyState effect in <Sync/>). This callback
  // stays for failures that do attempt a connect.
  const onError = useCallback((err: unknown) => {
    const name =
      getLastSelectedWalletName() ??
      (err instanceof Error && /phantom/i.test(err.message) ? "Phantom" : null) ??
      "Wallet";
    const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
    // "Not ready" is the adapter's signal for "no extension installed"
    // (PhantomWalletAdapter.connect throws WalletNotReadyError when
    // window.phantom is absent); anything else is a plain failure.
    // §37 — match the error NAME too: the message alone is not always
    // distinctive. (A not-installed wallet picked in the modal never
    // reaches this callback at all — see the readyState effect in
    // <Sync/> above; this stays as the fallback for failures that DO
    // attempt a connect, e.g. a rejected popup.)
    const notInstalled =
      (err instanceof Error && err.name === "WalletNotReadyError") ||
      /not\s?ready|not installed|not detected/i.test(msg);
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
