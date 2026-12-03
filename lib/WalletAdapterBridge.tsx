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

import { useEffect, useMemo, useSyncExternalStore } from "react";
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
  registerAdapter,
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
  return (
    <ConnectionProvider endpoint={RPC_URL}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <Sync />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
