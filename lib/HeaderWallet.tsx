"use client";

import { useEffect, useRef, useState } from "react";
import { useBurnerWallet } from "./useBurnerWallet";

/**
 * Sticky-header wallet pill: short address + live play-coin balance.
 *
 * §19 finding #6: the pill SHOWS the wallet, so clicking it must open the
 * WALLET — a popover with the full address + copy button, coin + SOL
 * balances, faucet/drip status and a Refresh button. It used to be a link
 * to /positions, which confused everyone (the pill says "wallet", the
 * click went to "positions"). "My positions" stays a separate nav link
 * (app/layout.tsx) and still works.
 *
 * A green dot means the wallet can trade right now.
 */
export function HeaderWallet() {
  const wallet = useBurnerWallet();
  const { publicKey, balances, canTrade, status, error, fundNotice, drip, refresh } =
    wallet;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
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
      setRefreshError(e instanceof Error ? e.message : "Couldn't refresh — try again.");
    } finally {
      setRefreshing(false);
    }
  };

  // One honest status line: an RPC failure, a faucet refusal, a failed SOL
  // drip, or ready to trade — never a bare error that hides the wallet.
  const statusLine =
    status === "error"
      ? `Couldn't read your wallet: ${error ?? "unknown error"}`
      : !canTrade && fundNotice
        ? fundNotice.message
        : drip?.attempted && !drip.ok
          ? `The free SOL drip didn't go through (${drip.reason ?? "try again"}).`
          : canTrade
            ? "Ready to trade. Play money only — no real value."
            : "Setting up your free play wallet…";

  return (
    <div className="wallet-wrap" ref={wrapRef}>
      <button
        type="button"
        className="wallet-pill"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
        title="Your play wallet"
      >
        <span className={`dot ${canTrade ? "dot-live" : "dot-loading"}`} />
        <span className="mono">
          {addr.slice(0, 4)}…{addr.slice(-4)}
        </span>
        <strong>{balances?.usdc?.toFixed(1) ?? "…"} coins</strong>
      </button>
      {open && (
        <div className="wallet-pop" role="dialog" aria-label="Your play wallet">
          <p className="small" style={{ marginTop: 0 }}>
            Your play wallet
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
        </div>
      )}
    </div>
  );
}
