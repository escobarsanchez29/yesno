// Sticky-header wallet pill: short address + live play-coin balance.
//
// §19 finding #6: the pill SHOWS the wallet, so clicking it must open
// the WALLET — a popover with the full address + copy button, coin +
// SOL balances, faucet/drip status and a Refresh button. It used to be
// a link to /positions, which confused everyone (the pill says
// "wallet", the click went to "positions"). "My positions" stays a
// separate nav link (app/layout.tsx) and still works.
//
// §34 — the pill shows the ACTIVE wallet: the play (burner) wallet by
// default, or a connected Phantom / Solflare wallet. "Connect wallet"
// lives ONLY in the popover (it opens the wallet modal) — never as a
// second button in the header next to the pill (§35: the two side by
// side crowded the header and pushed the pill onto a second row).
// Disconnecting returns to the play wallet. "Positions" and "Settings"
// are linked from the popover too, so they stay reachable at ≤640px
// where the header nav links hide.
//
// A green dot means the wallet can trade right now.
"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useActiveWallet } from "./useActiveWallet";
import { friendlyErrorMessage } from "./friendlyError";
import {
  clearConnectError,
  requestConnectWallet,
  useExternalWallet,
} from "./externalWallet";

export function HeaderWallet() {
  const wallet = useActiveWallet();
  const { publicKey, balances, canTrade, status, error, fundNotice, drip, refresh, source, walletName } =
    wallet;
  // §36 P1 — the last connect failure, if any (recorded by the bridge's
  // onError). Shown in the popover, which is still open behind the
  // adapter modal when the failure happens.
  const { connectError } = useExternalWallet();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [funding, setFunding] = useState(false);
  const [fundedMsg, setFundedMsg] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Close on outside click / Escape.
  // §37 — the wallet-adapter modal is a portal OUTSIDE this wrapper:
  // a mousedown on it used to count as "outside" and close the popover
  // the instant the user picked a wallet in the modal — so even a
  // recorded connect failure was hidden behind a closed popover. Clicks
  // inside the modal never close the popover now.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (t instanceof Element && t.closest(".wallet-adapter-modal")) return;
      if (wrapRef.current && !wrapRef.current.contains(t)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open ]);

  if (!publicKey) {
    return (
      <span className="wallet-pill">
        <span className="skeleton" style={{ minWidth: 96 }}>
          &nbsp;
        </span>
      </span>
    );
  }

  const addr = publicKey.toBase58();

  const copyAddress = async () => {
    try {
      await navigator.clipboard.writeText(addr);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (old browser / permissions) — the address
      // below is plain selectable text, so the user can still copy it.
    }
  };

  const onRefresh = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refresh();
      // Same confirmation the hero box gives (§20 finding #2): the old
      // popover Refresh changed nothing on screen, so a click looked dead.
      setRefreshedAt(Date.now());
      setTimeout(() => setRefreshedAt(null), 3000);
    } catch (e) {
      // §40 — never surface the raw error in the popover (same class
      // as the §39 click-test claim error): one short plain sentence.
      setRefreshError(friendlyErrorMessage(e));
    } finally {
      setRefreshing(false);
    }
  };

  const onConnect = () => {
    setConnecting(true);
    requestConnectWallet();
    // The modal opens from the bridge; this button just asked for it.
    // Reset the label after a moment so a later click still works.
    setTimeout(() => setConnecting(false), 2000);
  };

  const onDisconnect = async () => {
    await wallet.disconnectExternal();
    setOpen(false);
  };

  const onGetCoins = async () => {
    setFunding(true);
    setFundedMsg(null);
    try {
      await wallet.retryFunding();
      setFundedMsg("Asked the faucet for 1,000 free coins — see your balance above for the result.");
    } finally {
      setFunding(false);
    }
  };

  // One honest status line: an RPC failure, a faucet refusal, a failed SOL
  // drip, or ready to trade — never a bare error that hides the wallet.
  const statusLine =
    source === "external"
      ? `Connected with ${walletName ?? "your wallet"} — trades sign in your wallet, one approval per trade. Play money only, devnet only.`
      : status === "error"
        ? `Couldn't read your wallet: ${error ?? "unknown error"}`
        : !canTrade && fundNotice
          ? fundNotice.message
          : drip?.attempted && !drip.ok
            ? `The free SOL drip didn't go through (${drip.reason ?? "try again"}).`
            : canTrade
              ? "Ready to trade. Play money only — no real value."
              : "Setting up your free play wallet…";

  // §37 — a recorded connect failure forces the popover visible: the
  // adapter modal closes the moment a wallet is picked, and the failure
  // is only known AFTER that close — so gating the popover on `open`
  // alone hid the message until the user manually reopened it (and the
  // §36 click-test reopened it to nothing). While a failure is recorded
  // the popover stays up; Dismiss (or a fresh attempt / success) clears
  // it and the popover follows `open` again.
  const popoverOpen = open || connectError !== null;

  return (
    <div className="wallet-wrap" ref={wrapRef}>
      <button
        type="button"
        className="wallet-pill"
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
        title={source === "external" ? `Connected with ${walletName ?? "your wallet"}` : "Your play wallet"}
      >
        <span className={`dot ${canTrade ? "dot-live" : "dot-loading"}`} />
        <span className="mono">
          {addr.slice(0, 4)}…{addr.slice(-4)}
        </span>
        <strong>{balances?.usdc?.toFixed(1) ?? "…"} coins</strong>
      </button>
      {popoverOpen && (
        <div className="wallet-pop" role="dialog" aria-label="Your wallet">
          <p className="small" style={{ marginTop: 0 }}>
            {source === "external"
              ? `Connected with ${walletName ?? "your wallet"}`
              : "Your play wallet"}
          </p>
          <p className="mono">{addr}</p>
          <p>
            <button type="button" className="chip" onClick={copyAddress}>
              {copied ? "Copied!" : "Copy address"}
            </button>
          </p>
          <p>
            Balance:{" "}
            <strong>{balances?.usdc?.toFixed(1) ?? "…"} play coins</strong>
            {" · "}
            {balances?.sol == null ? "…" : `${balances.sol.toFixed(3)} SOL for fees`}
          </p>
          <p className="small">{statusLine}</p>
          <p>
            <button
              type="button"
              className="chip"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {refreshing ? "Refreshing…" : "Refresh balance"}
            </button>{" "}
            {refreshedAt !== null && <span>✓ Balance updated just now</span>}
            {refreshError && <span className="error">{refreshError}</span>}
          </p>
          {source === "external" ? (
            <>
              {(balances?.usdc ?? 0) < 10 && (
                <p>
                  <button type="button" className="chip" onClick={onGetCoins} disabled={funding}>
                    {funding ? "Asking…" : "Get 1,000 free coins"}
                  </button>
                  {fundedMsg && <span className="small"> {fundedMsg}</span>}
                </p>
              )}
              <p>
                <button type="button" className="chip" onClick={onDisconnect}>
                  Switch to play wallet
                </button>{" "}
                <span className="small">Disconnects {walletName ?? "your wallet"}.</span>
              </p>
            </>
          ) : (
            <p>
              <button type="button" className="chip" onClick={onConnect}>
                {connecting ? "Opening…" : "Connect wallet"}
              </button>{" "}
              <span className="small">Phantom or Solflare, devnet only.</span>
            </p>
          )}
          {/* §36 P1 — a failed connect used to close the modal silently
              (the adapter modal closes on pick, before connect runs, and
              the error only reached onError). Say what happened and how
              to fix it, right here in the popover — with the install
              link for the wallet that was picked. Matches the install
              interstitial Solflare already shows when it is missing.
              §37 — why the §36 message never surfaced in the cloud
              browser: (1) a not-installed wallet never reaches onError
              at all (the provider never attempts the connect — the
              bridge now records it from the wallet's readyState), and
              (2) the popover used to close on the modal's own mousedown
              (portal outside this wrapper) and only rendered while
              `open` — so the message had nowhere to appear. Both are
              fixed: the popover ignores modal clicks and stays up while
              a failure is recorded. */}
          {connectError && (
            <p className="error" role="alert">
              {connectError.notInstalled ? (
                <>
                  {connectError.walletName} is not installed in this browser.{" "}
                  <a
                    href={
                      connectError.walletName === "Solflare"
                        ? "https://solflare.com/download"
                        : "https://phantom.com/download"
                    }
                    target="_blank"
                    rel="noreferrer"
                  >
                    Install {connectError.walletName}
                  </a>{" "}
                  and try again — or keep playing with the free play wallet, no install needed.
                </>
              ) : (
                <>
                  {connectError.walletName} could not connect just now. Check the wallet
                  is unlocked and on devnet, then try again.
                </>
              )}{" "}
              <button type="button" className="chip" onClick={clearConnectError}>
                Dismiss
              </button>
            </p>
          )}
          <p className="small">
            <Link href="/positions" onClick={() => setOpen(false)}>
              My positions →
            </Link>{" "}
            ·{" "}
            <Link href="/settings" onClick={() => setOpen(false)}>
              Settings →
            </Link>
          </p>
        </div>
      )}
    </div>
  );
}
