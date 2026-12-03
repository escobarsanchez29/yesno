"use client";
/**
 * The play-wallet box, shared by Home and Positions (and the funding note
 * under the Buy button on market pages).
 *
 * Rules (QA fix, 2 Dec 2026): the address + live balances are ALWAYS shown
 * once the wallet exists — even when the faucet refuses. A faucet refusal
 * is a calm note with a live countdown + a real "Try again" button, never
 * a bare red error that hides the wallet. Trading is gated on `canTrade`
 * (coins AND SOL for fees), not on the faucet succeeding.
 */
import { useEffect, useState } from "react";
import type { ActiveWallet } from "./useActiveWallet";

/** Tick so the faucet countdown counts down while the page is open. */
function useNow(intervalMs = 5_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** "in 59 min" / "in 42 sec" / null when the wait is over (or unknown). */
function countdownText(retryAt: number | null, now: number): string | null {
  if (retryAt === null) return null;
  const ms = retryAt - now;
  if (ms <= 0) return null;
  if (ms >= 60_000) return `in ${Math.ceil(ms / 60_000)} min`;
  return `in ${Math.ceil(ms / 1_000)} sec`;
}

/**
 * The faucet-refusal note in plain words. Three honest states:
 * - coins but no SOL: you hold coins, but every trade needs a little SOL
 *   for the network fee — and the faucet's SOL is empty right now. If the
 *   SOL drip was also tried and failed, say so + the manual path.
 * - no coins at all: the wallet is empty until the faucet allows a retry.
 * - faucet resting but the wallet can still trade: just a heads-up.
 */
export function FundingNote({ wallet }: { wallet: ActiveWallet }) {
  const now = useNow();
  const { balances, fundNotice, drip, canTrade, status, retryFunding } = wallet;
  const [retrying, setRetrying] = useState(false);
  const dripFailed = drip?.attempted === true && !drip.ok;
  // The faucet-resting note is only relevant when the wallet CANNOT trade.
  // Once the balance is enough, it is noise — hide it entirely (§17.5).
  if (canTrade) return null;
  // §34 — a CONNECTED wallet never gets the burner funding story (no
  // SOL drip for it, no faucet cooldown for it): its note is about its
  // own balances, and "Try again" claims the faucet for ITS address.
  if (wallet.source === "external") {
    const usdc = balances?.usdc ?? 0;
    const sol = balances?.sol ?? 0;
    const text =
      usdc > 0 && sol <= 0
        ? `You have ${usdc.toFixed(0)} play coins, but no SOL to pay the network fee on a trade — every Solana transaction needs a little SOL. Paste the address above into faucet.solana.com for free devnet SOL.`
        : "Your connected wallet has no play coins yet — tap the button below to get 1,000 free coins from the faucet.";
    return (
      <div className="notice">
        <p>{text}</p>
        <p>
          <button
            className="chip"
            onClick={async () => {
              setRetrying(true);
              try {
                await retryFunding();
              } finally {
                setRetrying(false);
              }
            }}
            disabled={retrying || status === "funding"}
          >
            {retrying || status === "funding" ? "Trying…" : "Get 1,000 free coins"}
          </button>
        </p>
      </div>
    );
  }
  if (!fundNotice && !dripFailed) return null;
  const usdc = balances?.usdc ?? 0;
  const sol = balances?.sol ?? 0;
  const cd = fundNotice ? countdownText(fundNotice.retryAt, now) : null;

  let text: string;
  if (canTrade) {
    text = cd
      ? `The free faucet is resting — try again ${cd}. You can still trade with the coins you have.`
      : "The free faucet is resting for now — you can still trade with the coins you have.";
  } else if (usdc > 0 && sol <= 0) {
    const dripWhy =
      drip?.reason === "already-dripped"
        ? "this wallet already used its one free SOL drip"
        : drip?.reason === "drip-in-progress"
          ? "a SOL drip for this wallet is already on its way"
          : (drip?.reason ?? "try again");
    text = dripFailed
      ? `You have ${usdc.toFixed(0)} play coins, but no SOL to pay the network fee on a trade — every Solana transaction needs a little SOL. We tried to send a little SOL for fees, but it didn't go through (${dripWhy}). Paste the address above into faucet.solana.com for free devnet SOL.`
      : cd
        ? `You have ${usdc.toFixed(0)} play coins, but no SOL to pay the network fee on a trade — every Solana transaction needs a little SOL. The free faucet can be tried again ${cd}, or paste the address above into faucet.solana.com for free devnet SOL.`
        : `You have ${usdc.toFixed(0)} play coins, but no SOL to pay the network fee on a trade — every Solana transaction needs a little SOL. Try the free faucet again, or paste the address above into faucet.solana.com for free devnet SOL.`;
  } else {
    text = cd
      ? `Your play wallet is empty for now — the free faucet can be used again ${cd}.`
      : "Your play wallet is empty for now — the free faucet should be ready again, try now.";
  }

  const onRetry = async () => {
    setRetrying(true);
    try {
      await retryFunding();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="notice">
      <p>{text}</p>
      <p>
        <button className="chip" onClick={onRetry} disabled={retrying || status === "funding"}>
          {retrying || status === "funding" ? "Trying…" : "Try again"}
        </button>
      </p>
    </div>
  );
}

/**
 * The wallet box: address + live balances always, funding note when the
 * faucet refused. `compact` (Positions page) is one line instead of a card.
 */
export function WalletBox({
  wallet,
  compact = false,
}: {
  wallet: ActiveWallet;
  compact?: boolean;
}) {
  const {
    publicKey,
    balances,
    status,
    error,
    retryFunding,
    backgroundRefreshing,
    fundingStep,
  } = wallet;
  const [retrying, setRetrying] = useState(false);

  if (!publicKey) {
    return <p>Setting up your free play wallet…</p>;
  }

  const address = publicKey.toBase58();
  const usdc = balances?.usdc ?? null;
  const sol = balances?.sol ?? null;

  const onRetry = async () => {
    setRetrying(true);
    try {
      await retryFunding();
    } finally {
      setRetrying(false);
    }
  };

  if (compact) {
    return (
      <div>
        <p className="small">
          Wallet <span className="mono">{address.slice(0, 8)}…{address.slice(-8)}</span>
          {" · "}
          {usdc === null ? "…" : `${usdc.toFixed(1)} play coins`}
          {" · "}
          {sol === null ? "…" : `${sol.toFixed(3)} SOL for fees`}
        </p>
        <FundingNote wallet={wallet} />
        {status === "error" && (
          <p>
            <span className="error">Couldn&apos;t read your play wallet: {error}</span>{" "}
            <button className="chip" onClick={onRetry} disabled={retrying}>
              {retrying ? "Trying…" : "Try again"}
            </button>
          </p>
        )}
      </div>
    );
  }

  return (
    <div>
      {/* "Setting up…" only when no balance is known yet (§19 finding #5,
          §20 finding #8): a returning visitor sees the cached balance at
          once, with a small "Updating…" while the background check runs —
          Buy is never blocked on the full setup sequence when the cache
          says funded. First visits show the honest funding step instead
          of a static "Setting up…". */}
      {usdc === null && sol === null ? (
        <p>{fundingStep ?? "Setting up your free play wallet…"}</p>
      ) : backgroundRefreshing ? (
        <p className="small">Updating your balance…</p>
      ) : null}
      <p>
        Balance:{" "}
        <strong>{usdc === null ? "…" : `${usdc.toFixed(1)} play coins`}</strong>
        {" · "}
        {sol === null ? "…" : `${sol.toFixed(3)} SOL for fees`}
      </p>
      <p className="small">
        {wallet.source === "external" ? (
          <>
            Wallet <span className="mono">{address}</span> — connected with{" "}
            {wallet.walletName ?? "your wallet"}. Trades sign in your wallet,
            devnet only, play money.
          </>
        ) : (
          <>
            Wallet <span className="mono">{address}</span> — made in your browser,
            no sign-up, no install. It starts with 1,000 free play coins; the
            free faucet tops it up when you run low.
          </>
        )}
      </p>
      <FundingNote wallet={wallet} />
      {status === "error" && (
        <p>
          <span className="error">Couldn&apos;t read your play wallet: {error}</span>{" "}
          <button className="chip" onClick={onRetry} disabled={retrying}>
            {retrying ? "Trying…" : "Try again"}
          </button>
        </p>
      )}
    </div>
  );
}
