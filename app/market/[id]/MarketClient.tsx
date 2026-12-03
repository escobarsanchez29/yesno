"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { notFound } from "next/navigation";
import Link from "next/link";
import { PublicKey } from "@solana/web3.js";
import type { SwapDirection } from "@pm-amm/sdk";
import { useActiveWallet } from "../../../lib/useActiveWallet";
import { useSettings } from "../../../lib/settings";
import { checkAmount, defaultAmountText, toRawCoins } from "../../../lib/tradeAmount";
import { recordTrade } from "../../../lib/tradeLog";
import { FundingNote } from "../../../lib/WalletBox";
import { getMarket } from "../../../lib/markets";
import { catClass } from "../../../lib/categoryStyle";
import { useFlash } from "../../../lib/useFlash";
import { BUILDER_WALLET, EXPLORER_TX } from "../../../lib/constants";
import {
  fetchMarketViews,
  fetchPosition,
  fmtPct,
  getConnection,
  timeLeft,
  type MarketView,
  type Position,
} from "../../../lib/solana";
import {
  usePolling,
  withTimeout,
  TICK_ATTEMPT_TIMEOUT_MS,
  FIRST_READ_ATTEMPT_TIMEOUT_MS,
  FIRST_READ_ATTEMPTS,
  FIRST_READ_RETRY_GAP_MS,
} from "../../../lib/usePolling";
import { FreshnessLine } from "../../../lib/FreshnessLine";
import { minOutput, postTradePrice, postTradePriceFromState, quoteSwap, quoteSwapFromState, type MarketState, type SwapQuote } from "../../../lib/pm-amm-helpers";
import {
  getPricePoints,
  moveToday,
  recordPrice,
  type PricePoint,
} from "../../../lib/priceHistory";
import { cachedState, loadView, saveView } from "../../../lib/marketViewCache";
import { useBtcRound, selectLastRound, type BtcRound } from "../../../lib/useBtcRound";
import {
  deriveRoundExpiry,
  isRoundGap,
  resolveRoundPageState,
  type RoundExpiryStatus,
  type RoundPageState,
} from "../../../lib/roundExpired";
import { tradeLanded } from "../../../lib/tradeOutcome";
import { friendlyErrorMessage } from "../../../lib/friendlyError";
import {
  CLAIM_MAX_ATTEMPTS,
  claimLanded,
  claimWithRetries,
} from "../../../lib/claimRetry";
import {
  effectiveOutcome,
  getLatchedWinner,
  recordResolved,
} from "../../../lib/resolvedLatch";
import { useSeqGuard } from "../../../lib/useSeqGuard";
import { useNow } from "../../../lib/useNow";
import { MarketImage } from "../../../lib/MarketImage";

const POLL_MS = 15_000;
const AMOUNTS = [10, 25, 50, 100];

/** The dynamic BTC round market — its pda / marketId / end time come
 * from the yesno-rounds Worker at runtime, never from the static data. */
const ROUND_ID = "btc-updown-15m";

type TradeSide = "yes" | "no";
type Notice = { kind: "ok" | "err" | "busy"; text: string; sig?: string };

import { formatLocalDateTime } from "../../../lib/formatLocal";

/** The market's decision time, in the visitor's local time. */
function formatDecisionTime(unixSecs: number): string {
  return formatLocalDateTime(unixSecs);
}

/**
 * F2 — one plain line, no axes, no candles. Points are the snapshots this
 * app recorded while you watched (see lib/priceHistory.ts); the current
 * price is appended so the line always ends at "now".
 */
function PriceChart({ points, current }: { points: PricePoint[]; current: number }) {
  const W = 560;
  const H = 90;
  const all = [...points, { t: Date.now(), pct: current }];
  if (all.length < 2) return null;
  const vals = all.map((p) => p.pct);
  let lo = Math.min(...vals) - 1;
  let hi = Math.max(...vals) + 1;
  if (hi - lo < 4) {
    const mid = (hi + lo) / 2;
    lo = mid - 2;
    hi = mid + 2;
  }
  const x = (i: number) => (all.length === 1 ? W / 2 : (i / (all.length - 1)) * W);
  const y = (v: number) => H - 8 - ((v - lo) / (hi - lo)) * (H - 16);
  const line = all.map((p, i) => `${x(i).toFixed(1)},${y(p.pct).toFixed(1)}`).join(" ");
  // The line + the gradient area under it follow the leading side:
  // green while YES leads, red while NO leads.
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const color = current >= 50 ? "#059669" : "#e11d48";
  const area = `M ${x(0).toFixed(1)},${H} L ${all
    .map((p, i) => `${x(i).toFixed(1)},${y(p.pct).toFixed(1)}`)
    .join(" L ")} L ${x(all.length - 1).toFixed(1)},${H} Z`;
  return (
    <svg
      className="chart"
      viewBox={`0 0 ${W} ${H}`}
      width="100%"
      height="90"
      preserveAspectRatio="none"
      role="img"
      aria-label={`YES chance chart, now ${current.toFixed(1)} percent`}
    >
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.25" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gid})`} />
      <polyline
        points={line}
        fill="none"
        stroke={color}
        strokeWidth="2.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/**
 * §29 — the round that just ended, on the round page itself. Before
 * this, the page rolled to the next round at the close and showed NO
 * result for the round that just ended — only /positions did. §30:
 * the card shows the most recently ended round INCLUDING the current
 * round itself once it has ended, so the winner shows on the same
 * tick /positions shows it instead of waiting for the cron to publish
 * the next round. The winner comes from the last round's on-chain
 * account when it has arrived, else from the Worker history record
 * the resolver writes after the resolve tx; the prices are the
 * resolver's start/close prices (the close price appears once the
 * Worker record lands). Shown until the next round closes (then this
 * card shows that round instead).
 * Extracted (§36) so the `isRound && !round` early return below can
 * show it too: when the Worker has no current round to serve, the
 * page must still show the just-ended round's result and claim path
 * instead of looking dead between rounds.
 */
function LastRoundCard({
  lastRound,
  lastWinner,
}: {
  lastRound: BtcRound | null;
  lastWinner: "yes" | "no" | null;
}) {
  if (!lastRound) return null;
  return (
    <section className="card">
      <h2>Last round</h2>
      <p>
        Round #{lastRound.round}:{" "}
        {lastWinner ? (
          <>
            <strong>{lastWinner.toUpperCase()} won</strong>
            {lastRound.endPrice !== undefined && (
              <>
                {" "}· Bitcoin ${lastRound.startPrice.toLocaleString("en-US")} → $
                {lastRound.endPrice.toLocaleString("en-US")}
              </>
            )}
          </>
        ) : (
          <>ended — the result is being decided</>
        )}
      </p>
      <p className="small">
        Ended {formatLocalDateTime(lastRound.endsAt)} in your local time.{" "}
        {lastWinner
          ? "Winners can claim from My positions."
          : "Winners will be able to claim once it is resolved."}{" "}
        <Link href="/positions">My positions →</Link>
      </p>
    </section>
  );
}

export default function MarketClient({ id }: { id: string }) {
  const curated = getMarket(id);
  const wallet = useActiveWallet();
  // §34 — settings: slippage guards every trade's minOutput, the
  // default amount seeds the ticket, requireConfirm adds a second tap.
  const { settings } = useSettings();
  const { client, publicKey, balances, status, error, canTrade, retryFunding, refresh, refreshExpecting, connection, backgroundRefreshing, fundingStep } = wallet;
  // §26 — 1-second clock for the countdown (see the chip below): the
  // countdown must tick every second from the fixed end time, not only
  // when the 15s poll lands.
  const now = useNow();
  // The BTC round market (§21 item 5): the current round comes from the
  // Worker — pda, marketId and end time change every ~15 minutes.
  const isRound = id === ROUND_ID;
  const {
    round,
    history,
    loading: roundLoading,
    lastUpdated: roundLastUpdated,
    stale: roundStale,
    refresh: refreshRound,
  } = useBtcRound();

  const [view, setView] = useState<MarketView | null>(null);
  // §29 — the previous round's on-chain view (same batched read as the
  // current round, no extra RPC call): the source of truth for the
  // "Last round" result below. Falls back to the Worker history record
  // (which the resolver writes after the resolve tx) when the view has
  // not arrived yet.
  const [prevView, setPrevView] = useState<MarketView | null>(null);
  // Last-known market state from the previous visit (numbers only,
  // localStorage, max 1h) — lets the quote + Buy work at first paint.
  const [cached, setCached] = useState<MarketState | null>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [points, setPoints] = useState<PricePoint[]>([]);
  const [side, setSide] = useState<TradeSide>("yes");
  // §34 — the amount is TEXT in the input (so "7." stays typed while
  // the user types) and a NUMBER everywhere else. Chips write the
  // text; typing overrides the chips; the preview, fee and Buy button
  // all read the parsed number, so they follow the typed value live.
  // The initial value is the default-trade-amount setting.
  const [amountText, setAmountText] = useState(() => String(settings.defaultAmount));
  // §37 — whether the user has edited the amount (chip tap or typing).
  // The initializer above runs on the FIRST render, which during
  // hydration still sees the server settings snapshot (defaultAmount
  // 10); the stored setting (e.g. 25) arrives only after hydration.
  // Until the user touches the amount, follow the setting — so a fresh
  // load and a client-side navigation start at the same amount, and
  // changing the setting updates a fresh ticket. Never overwrites a
  // user-typed amount.
  const amountTouchedRef = useRef(false);
  useEffect(() => {
    if (
      !amountTouchedRef.current &&
      amountText !== String(settings.defaultAmount)
    ) {
      setAmountText(
        defaultAmountText(amountText, settings.defaultAmount, amountTouchedRef.current),
      );
    }
  }, [settings.defaultAmount, amountText]);
  // Confirm toggle (§34b): the Buy button arms on the first tap and
  // sends on the second. Disarmed whenever the trade changes.
  const [confirmArmed, setConfirmArmed] = useState(false);
  // §36 P1#5 — the fresh quote for the confirm step (set by
  // onBuyClick): the shares for the CURRENT live price, re-read on
  // the first tap, so the second tap never sends on a stale preview.
  // Null while no fresh re-quote has been done for this arm.
  const [freshQuoteNote, setFreshQuoteNote] = useState<string | null>(null);
  // "Checking the live price…" while the first-tap re-quote runs.
  const [checkingQuote, setCheckingQuote] = useState(false);
  useEffect(() => {
    setConfirmArmed(false);
    setFreshQuoteNote(null);
  }, [side, amountText]);
  /** Parsed amount + inline validation against the live balance. */
  const amountCheck = checkAmount(amountText, balances?.usdc ?? null);
  const amountValue = amountCheck.value;
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  // Chart range (§20 finding #6): filters the locally recorded points by
  // age — 1D / 1W / 1M / All. All is the default (everything recorded).
  const [range, setRange] = useState<"1D" | "1W" | "1M" | "ALL">("ALL");
  // Funding-retry feedback (§20 finding #3): the old href="#" link did
  // nothing visible when the wallet was already funded.
  const [fundMsg, setFundMsg] = useState<string | null>(null);
  const [fundRetrying, setFundRetrying] = useState(false);

  // ADOPT #1: the % pill on a market card opens the trade with that side
  // pre-selected — /market/<id>?side=yes|no. Read on mount (static
  // export: window.location, no useSearchParams / Suspense needed).
  useEffect(() => {
    try {
      const s = new URLSearchParams(window.location.search).get("side");
      if (s === "yes" || s === "no") setSide(s);
    } catch {
      // Ignore — the default side is YES.
    }
  }, []);

  const pda = useMemo(() => {
    if (isRound) return round ? new PublicKey(round.pda) : null;
    return curated?.pda ? new PublicKey(curated.pda) : null;
  }, [curated, isRound, round]);
  // The round's end time comes from the Worker; regular markets use the
  // curated end time. (The static round entry has endsAt 0 on purpose —
  // using it would mark every round "ended" before the first read.)
  const effectiveEndsAt = isRound ? (round?.endsAt ?? 0) : (curated?.endsAt ?? 0);
  const effectiveMarketId = isRound ? (round?.marketId ?? null) : (curated?.marketId ?? null);

  // §29 — the round that just ended (for the batched previous-round
  // read below): the newest history entry that is not the current
  // round and whose close has passed. Kept as its own memo because
  // its pda drives the load deps; the DISPLAYED round (§30) is
  // lastRound below, which also includes the current round itself
  // once it has ended.
  const prevRound = useMemo(() => {
    if (!isRound) return null;
    const nowSec = now / 1000;
    return history.find((r) => (!round || r.round !== round.round) && r.endsAt > 0 && r.endsAt <= nowSec) ?? null;
  }, [isRound, history, round, now]);
  const prevRoundPda = prevRound?.pda ?? null;
  // The pda is kept as a STRING for the load deps: the Worker re-parse
  // creates new round objects every 15s, and a PublicKey object dep
  // would churn the poll callback for no reason.
  // §30 — the round the "Last round" card shows: the most recently
  // ended round, INCLUDING the current round itself once it has
  // ended. §29: the card lagged ~1.5 min because it only ever showed
  // a history entry that is not the current round — and the Worker
  // `current` flips to the next round only after the cron settles the
  // old one (several txs) + creates the new one + publishes (76s in
  // the §29 test). The current round's on-chain view is already in
  // this page's batched read, so its winner arrives on the same tick
  // /positions shows it. The close price still comes from the Worker
  // record (the on-chain account carries no price), so the "$X → $Y"
  // arrow appears once that record lands; the winner never waits.
  const lastRound = useMemo(
    () => (isRound ? selectLastRound(round, history, now / 1000) : null),
    [isRound, round, history, now],
  );
  // The on-chain view for the last round: the current round's own view
  // when it IS the last round, else the previous round's batched view.
  const lastRoundView =
    lastRound && round && lastRound.round === round.round ? view : prevView;
  // Winner: the on-chain account first (§27 — one source of truth),
  // the Worker history record (written by the resolver after the
  // resolve tx) while the view has not arrived yet. §31 — the latch
  // sits between them: a stale pre-resolution view must never push the
  // card back to "being decided" after it showed the winner.
  const lastLatched = lastRound ? getLatchedWinner(lastRound.pda) : null;
  const lastWinner: "yes" | "no" | null =
    lastRoundView?.state.resolved && lastRoundView.state.winner
      ? lastRoundView.state.winner
      : (lastLatched ?? lastRound?.winner ?? null);
  // cached in localStorage (max 1h), so the quote exists from the first
  // paint and Buy is clickable at once. The re-quote right before
  // sending (§19) still guards the trade, so a stale cached price can
  // never cause a bad trade. Only applied when the cached pda matches
  // the current one — a new BTC round must never inherit the old round's
  // price. The 15s poll overwrites the cache with live data either way.
  useEffect(() => {
    if (!pda) return;
    const c = loadView(id);
    setCached(c && c.pda === pda.toBase58() ? cachedState(c) : null);
    setPoints(getPricePoints(id));
  }, [pda, id]);

  // Realtime: one batched read every 15s, pause while hidden, reload on
  // focus, backoff + honest stale label when the RPC fails (lib/usePolling).
  // load throws when the market itself could not be read; a failed position
  // read is non-fatal and retried on the next poll.
  // §27 — whether this market has ended but its on-chain resolution is
  // not confirmed yet. Kept in a ref because usePolling is called before
  // `resolved`/`expired` are derived below; the effect next to that
  // derivation keeps it current.
  const awaitingResolutionRef = useRef(false);
  // §31 — sequence guard for the views load (lib/useSeqGuard): a focus
  // refresh or the websocket subscription can start a second tick
  // while one is in flight.
  const seqGuard = useSeqGuard();
  const load = useCallback(async () => {
    if (!pda) return;
    // §29 — the previous round rides in the SAME batched read (one
    // getMultipleAccounts call, no extra RPC): its view is the
    // on-chain source of truth for the "Last round" result.
    // §31 — sequence guard: the older tick's slow response must never
    // overwrite the newer tick's fresher view (round 17 flipped
    // resolved → awaiting → resolved within a minute on /positions).
    const seq = seqGuard.begin();
    const pdas = prevRoundPda ? [pda, new PublicKey(prevRoundPda)] : [pda];
    const views = await fetchMarketViews(pdas);
    if (!seqGuard.isCurrent(seq)) return;
    const [v] = views;
    if (v) {
      setView(v);
      saveView(id, pda.toBase58(), v.state, v.account.endTs.toNumber());
      // F2 — snapshot the price for the history line (local only).
      recordPrice(id, v.yesPct);
      setPoints(getPricePoints(id));
    }
    if (prevRoundPda) setPrevView(views[1] ?? null);
    if (publicKey) {
      // §38 — the position read rides OUTSIDE the market tick: it is
      // auxiliary (the stamp attests the MARKET read), and awaiting it
      // inside the timed attempt let one slow position read veto the
      // whole tick. That is the §37 click-test's ~4.5 min frozen stamp
      // at the start of a new round ("Live · updated 23:33:36" while
      // the price sat at exactly 50%): the market read and the
      // position read are two sequential RPC calls, and in a 429
      // storm each can burn ~16s in web3.js' own 429 retries — two of
      // them exceed the 20s attempt ceiling, so the tick failed even
      // though the market read had succeeded. Home does one RPC call
      // per tick, which is why its feed kept ticking in the same
      // storm. The market read above decides the tick; the position
      // lands whenever its own read answers (its own 20s ceiling, a
      // stale answer dropped by the sequence guard), and the next poll
      // retries it. Hypothesis (a) from the click-test — "the stamp
      // only advances when the price changes" — is NOT in the code:
      // applyTickResult stamps every successful tick unconditionally.
      const seqAtLoad = seq;
      void withTimeout(
        fetchPosition(pda, publicKey),
        TICK_ATTEMPT_TIMEOUT_MS,
      )
        .then((pos) => {
          if (seqGuard.isCurrent(seqAtLoad)) setPosition(pos);
        })
        .catch(() => {
          // ignore; retry on next poll
        });
    }
  }, [pda, publicKey, id, prevRoundPda, seqGuard]);
  const {
    lastUpdated,
    status: pollStatus,
    refreshing: pollRefreshing,
    refresh: pollRefresh,
  } = usePolling(load, POLL_MS, {
    // §27 — while this market has ended but its on-chain resolution is
    // not confirmed yet, retry failed polls in 3s (see
    // lib/usePolling.ts): same staleness that left /positions showing
    // "awaiting resolution" ~2 min after round 11 resolved on-chain.
    fastRetryWhileAwaiting: () => awaitingResolutionRef.current,
  });

  // A new BTC round has a new pda — drop the old round's view/position
  // and fetch the new one at once instead of waiting for the next tick.
  // §39 — the fetch uses the fast first-read attempt plan
  // (lib/usePolling.ts FIRST_READ_*): the §38 click-test showed the
  // new round's first price taking ~1 min to land (round #148
  // published 00:09, still "Loading live price…" at 00:10, stamp
  // frozen since 00:08:40) because the rollover tick was the normal
  // 3 × 20s plan — one tick can take ~64s in a 429 storm — and this
  // refresh ran a SECOND tick concurrently with the scheduled one.
  // The fast plan (5 attempts × 8s, 1s gaps) lands the first price
  // in under a second when the RPC answers, and single-flight
  // polling (usePolling) keeps it to one tick at a time, so the
  // "Updating…" line stays honest while the read is in flight.
  useEffect(() => {
    if (!isRound) return;
    // §40 — an error from the old round (e.g. a failed claim) must
    // never linger on the new round: the §39 click-test showed a
    // "Failed to fetch" claim error still on screen 00:46:43–00:50:24
    // after the page auto-switched to the new round. Clear error
    // notices the moment the page switches rounds; ok/busy notices
    // are untouched (a just-landed claim's success may stay).
    setNotice((prev) => (prev && prev.kind === "err" ? null : prev));
    setView(null);
    setPosition(null);
    setPrevView(null);
    if (pda) void pollRefresh({
      timeoutMs: FIRST_READ_ATTEMPT_TIMEOUT_MS,
      attempts: FIRST_READ_ATTEMPTS,
      gapMs: FIRST_READ_RETRY_GAP_MS,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pda?.toBase58()]);

  // §20 finding #1: same first-tick race as the positions page — the
  // poll's first load can run before the wallet is known, so load the
  // position the moment the wallet arrives instead of waiting ≤15s.
  useEffect(() => {
    if (!pda || !publicKey) return;
    void (async () => {
      try {
        setPosition(await fetchPosition(pda, publicKey));
      } catch {
        // Retry on the next poll.
      }
    })();
  }, [pda, publicKey]);

  // Realtime complement: subscribe to this market's account over websocket,
  // so a trade anywhere shows up here within seconds instead of at the next
  // 15s poll. If the websocket is unavailable the poll keeps working —
  // the subscription is best-effort only.
  useEffect(() => {
    if (!pda) return;
    let subId: number | null = null;
    let cancelled = false;
    const conn = getConnection();
    void (async () => {
      try {
        const id = await conn.onAccountChange(
          pda,
          () => {
            void pollRefresh();
          },
          "confirmed",
        );
        if (cancelled) {
          void conn.removeAccountChangeListener(id).catch(() => {});
        } else {
          subId = id;
        }
      } catch {
        // WS unavailable — the 15s poll is the reliable path.
      }
    })();
    return () => {
      cancelled = true;
      if (subId !== null) {
        void conn.removeAccountChangeListener(subId).catch(() => {});
      }
    };
  }, [pda, pollRefresh]);

  // §31 — latch resolved views (lib/resolvedLatch.ts): once a market's
  // on-chain account says resolved, this browser never shows it as
  // "awaiting resolution" again — not after a slow/stale poll, not
  // after the row id flips at rollover, not after a reload.
  useEffect(() => {
    for (const v of [view, prevView]) {
      if (v && v.state.resolved && v.state.winner) {
        recordResolved(v.pda.toBase58(), v.state.winner);
      }
    }
  }, [view, prevView]);

  // Live quote for the selected buy. The live view wins; on a return
  // visit the cached state quotes instead (§21 item 7) so Buy works
  // from the first paint — the trade itself still re-quotes fresh
  // before sending, so the cached price is only a first-paint hint.
  // §34 — fractional coins work: the raw amount is floored to whole
  // 6-dp units (7.5 coins = 7,500,000), and the preview uses the same
  // floored value the swap sends, so preview and execution agree.
  const quote = useMemo(() => {
    const s = view?.state ?? cached;
    if (!s || s.resolved || s.expired) return null;
    if (amountValue === null) return null;
    try {
      const dir: SwapDirection = side === "yes" ? "usdcToYes" : "usdcToNo";
      const raw = toRawCoins(amountValue);
      return view
        ? quoteSwap(view.account, dir, raw)
        : quoteSwapFromState(cached!, dir, raw);
    } catch {
      return null;
    }
  }, [view, cached, side, amountValue]);

  const sellQuote = useCallback(
    (s: TradeSide) => {
      if (!view || !position) return null;
      const held = s === "yes" ? position.yes : position.no;
      if (held <= 0 || view.state.resolved) return null;
      try {
        const dir: SwapDirection = s === "yes" ? "yesToUsdc" : "noToUsdc";
        return { held, q: quoteSwap(view.account, dir, Math.floor(held * 1_000_000)) };
      } catch {
        return null;
      }
    },
    [view, position],
  );

  // Expected price AFTER this buy — the price impact, shown before the
  // user commits (§19 finding #4: a 10-coin buy moved btc-65k 69% → 78%
  // and nothing on screen said so). Same math as the quote, verified exact
  // against a real trade (predicted 77.667% vs actual 77.667%).
  const postPrice = useMemo(() => {
    const s = view?.state ?? cached;
    if (!s || s.resolved || s.expired) return null;
    if (amountValue === null) return null;
    try {
      const dir: SwapDirection = side === "yes" ? "usdcToYes" : "usdcToNo";
      const raw = toRawCoins(amountValue);
      return view
        ? postTradePrice(view.account, dir, raw)
        : postTradePriceFromState(cached!, dir, raw);
    } catch {
      return null;
    }
  }, [view, cached, side, amountValue]);

  // Chart range (§20 finding #6, fixed §21 item 0): the recorded points
  // are filtered by age. The data is local (recorded while you watch,
  // persisted across sessions in localStorage), so every range shows
  // real points — never a dead button. The label below the buttons
  // always changes with the range (range + point count), and a range
  // with too few points says so honestly instead of drawing a flat line.
  const shownPoints = useMemo(() => {
    if (range === "ALL") return points;
    const span =
      range === "1D"
        ? 24 * 3600_000
        : range === "1W"
          ? 7 * 24 * 3600_000
          : 30 * 24 * 3600_000;
    const cutoff = Date.now() - span;
    return points.filter((p) => p.t >= cutoff);
  }, [points, range]);
  const rangeLabel =
    range === "ALL"
      ? "All time"
      : range === "1D"
        ? "Last 24 hours"
        : range === "1W"
          ? "Last 7 days"
          : "Last 30 days";

  if (!curated) {
    notFound();
  }

  // §22 finding #1 (CRITICAL) — Rules of hooks: useFlash MUST run on
  // every render, BEFORE any early return. It used to sit below the
  // round fallback, so the first render (round still loading) ran one
  // fewer hook than the render after the Worker answered — React threw
  // "Rendered more hooks than during the previous render", the page
  // crashed, and the round page NEVER showed its trade UI even while a
  // round was live. The price is computed here for the same reason.
  const yesPct = view ? view.yesPct : cached ? cached.price * 100 : curated.seedPriceBps / 100;
  const flash = useFlash(yesPct);

  // ended/resolved come from the live on-chain view; on a return visit
  // the cached state stands in until the first poll lands; when neither
  // has arrived yet, the curated end time is the honest fallback —
  // §20 finding #5: a market whose end time has passed must say so
  // from the first paint, never show the funding prompt while waiting
  // for the RPC. (Resolved can only be known from the chain.)
  // §22 finding #1 (CRITICAL) — this derivation AND the effect below
  // MUST run on every render, BEFORE any early return: the round
  // fallback below returns early while the Worker has no round yet, so
  // a hook placed after it would change the hook count between renders
  // and crash the page ("Rendered more hooks than during the previous
  // render" — the §22 crash).
  // §31 — the outcome comes from effectiveOutcome (lib/resolvedLatch),
  // never from the view/cached state alone: a live resolved view wins;
  // otherwise the latch stands in for a stale view or a cached
  // pre-resolution state. Round 17 flipped resolved → awaiting →
  // resolved within a minute on /positions; this page shares the view
  // path, so it gets the same guard.
  const state = view?.state ?? cached;
  // §36 P1 — a real price exists only from a live view or the cached
  // last-known state. Before either arrives, the page shows a loading
  // state — never the 50% seed price as if it were live (the seed is
  // a creation parameter, not a price). `yesPct` above keeps the seed
  // only as a numeric fallback for code that needs a number; every
  // DISPLAY below gates on hasPrice.
  const hasPrice = state != null;
  const { resolved, winner } = effectiveOutcome(
    state?.resolved ?? false,
    state?.winner ?? null,
    pda ? pda.toBase58() : "",
  );
  // §36 — `expired` for rounds (lib/roundExpired.ts). The old rule
  // trusted `round.endsAt` against the clock unconditionally — and
  // `round` can go STALE (a hung Worker fetch used to freeze it on
  // the previous round forever, because the fetch had no timeout and
  // never reached the `finally` that schedules the next poll). A
  // stale record's `endsAt` is the previous round's close, so the
  // clock check against it closed live round 135 for 12 minutes.
  // Now: a live view for the current round's pda decides by its own
  // `state.expired` (computed from the on-chain `endTs`); the clock
  // check applies only when the round record is fresh; a stale
  // record with no live view is "loading", never "closed".
  // Regular (non-round) markets keep the §28 derivation exactly:
  // §28: `expired` is ALSO decided by the clock, not only by the
  // view — a view held in state is whatever the last successful poll
  // returned, and its `expired` was computed at READ time, so a stale
  // view keeps an ended market looking live (and keeps the §27
  // awaiting predicate false) until a poll succeeds. The 1s clock
  // (`now`, already in scope) flips it within 1s of the close even
  // when every poll is failing.
  // Residual tension, stated honestly: for rounds, a stale VIEW can
  // now keep an ended round looking live for up to one poll cycle
  // (its `expired` was computed at read time). That is the safe
  // direction — the trade path re-quotes fresh before sending, so no
  // bad trade can result — and it is what stops the false "Trading
  // closed" that was the P0 bug.
  const roundExpiry: RoundExpiryStatus | null = isRound
    ? deriveRoundExpiry({
        resolved,
        hasLiveView: view !== null,
        viewExpired: view?.state.expired ?? false,
        roundFresh: !roundStale,
        endsAtSec: effectiveEndsAt,
        nowMs: now,
      })
    : null;
  const expired = isRound
    ? roundExpiry === "closed"
    : state
      ? state.expired || effectiveEndsAt * 1000 <= now
      : effectiveEndsAt * 1000 <= now;
  // §36 — stale round record + no live view: show a checking/retry
  // state (below), never the trade ticket on a possibly-ended round
  // and never "Trading closed".
  const roundStaleNoView = isRound && roundExpiry === "loading";
  // §37 — what the round page may honestly show before any round
  // record exists (see lib/roundExpired.resolveRoundPageState): the
  // "being created" gap state only when the Worker answered (freshly)
  // that there is no current round — never on the first paint, while
  // the first fetch is still in flight, or after a failed first
  // fetch. Those states render a neutral "Checking…" instead (the
  // early return below). A live round is "live" here regardless of
  // the fetch state, so a late Worker answer can never hide its ticket.
  const roundPageState: RoundPageState = isRound
    ? resolveRoundPageState({
        hasRound: round !== null,
        loading: roundLoading,
        lastUpdatedMs: roundLastUpdated,
        nowMs: now,
      })
    : "live";
  // §37 — the genuine between-rounds gap, now reachable: the Worker
  // keeps serving the ENDED round as `current` until the cron
  // publishes the replacement, so `round` is non-null through the
  // whole gap and the old `isRound && !round` early return never
  // fired — the page showed a dead "Trading is closed" instead of the
  // designed gap state. An ended, not-yet-resolved round IS the gap:
  // last-round card + "next round is being created", with the
  // position/claim UI kept below.
  // §38 — resolution does NOT end the gap (lib/roundExpired
  // isRoundGap): the old round resolving on-chain is not the new
  // round arriving. The §37 click-test showed the gap card vanish the
  // moment the old round resolved, flashing the ended-market footer
  // ("This market has ended — trading is closed.") until the Worker
  // published the next round. The gap now persists from the old
  // round's end until the Worker serves a new round — resolved or
  // not — and the claim path stays visible below it the whole time.
  const roundGap = isRoundGap({
    isRound,
    hasRound: round !== null,
    expired,
  });
  // §27 — keep the "awaiting resolution" predicate current (see the ref
  // declared above `load`): while this market has ended but the chain
  // has not confirmed the outcome, failed polls retry in 3s.
  useEffect(() => {
    awaitingResolutionRef.current = expired && !resolved;
  }, [expired, resolved]);

  // The BTC round has no static pda — while the Worker has no round to
  // serve (between rounds, or the script hasn't published one yet) the
  // page says so honestly instead of showing an empty market.
  // §36 — the page must never look dead between rounds: the last-round
  // card (from history / selectLastRound, which already includes the
  // current round itself once it has ended) stays visible above the
  // "next round is being created" state, so a just-ended round's
  // result and claim path stay on screen.
  // §37 — the "being created" state is gated on roundPageState: it
  // renders ONLY when the Worker answered (freshly) that there is no
  // current round. Before the first answer — first paint, first fetch
  // in flight, or a failed first fetch — the page renders a neutral
  // "Checking the latest round…" instead: the old bare `!round` check
  // showed "being created" for a LIVE round for ~20s on first load.
  // The ended-round gap (Worker still serving the ended round) does
  // NOT come through here — see roundGap in the main render below.
  if (isRound && roundPageState === "checking") {
    return (
      <main>
        <p>
          <Link href="/">← All markets</Link>
        </p>
        <h1>{curated.question}</h1>
        <LastRoundCard lastRound={lastRound} lastWinner={lastWinner} />
        <h2>Checking the latest round…</h2>
        <p>
          The latest round is being read right now — the trade ticket
          appears as soon as it arrives. If this takes a while, the
          round may be changing over; the Live strip on the{" "}
          <Link href="/">home page</Link> shows the same round.
        </p>
      </main>
    );
  }
  if (isRound && roundPageState === "gap") {
    return (
      <main>
        <p>
          <Link href="/">← All markets</Link>
        </p>
        <h1>{curated.question}</h1>
        <LastRoundCard lastRound={lastRound} lastWinner={lastWinner} />
        <p>
          A new round starts every 15 minutes. The next one is being created
          right now — check back in a moment, or watch the Live strip on the{" "}
          <Link href="/">home page</Link>.
        </p>
      </main>
    );
  }

  if (!pda) {
    return (
      <main>
        <p>
          <Link href="/">← All markets</Link>
        </p>
        <h1>{curated.question}</h1>
        <p>This market isn&apos;t live on-chain yet. Check back soon.</p>
      </main>
    );
  }

  // ended/resolved are derived above (before the early returns — §22
  // Rules of hooks; see the comment there). `state` is the live view
  // when it has arrived, else the cached state from a return visit.
  // Size of the predicted price move, in points (§20 finding #9d): the
  // old copy said every trade "shifts odds a little", which was wrong
  // for a 100-coin buy (69% → ~100%). The wording now follows the size.
  const movePts = postPrice !== null ? (postPrice - yesPct / 100) * 100 : null;
  const winningBalance =
    position && winner ? (winner === "yes" ? position.yes : position.no) : 0;
  const pairRedeemable =
    position && !resolved ? Math.min(position.yes, position.no) : 0;
  // ADOPT #2 — the multiplier, only inside the ticket (never on cards):
  // buying at 69% pays ~1.4x if it wins. And "To win", the one number a
  // beginner reads, in large green type.
  const toWin = quote ? quote.out / 1_000_000 : null;
  const multiplier = toWin !== null && amountValue !== null && amountValue > 0 ? toWin / amountValue : null;
  // The ticket is the Buy target for the sticky mobile bar.
  const scrollToTicket = () => {
    document.getElementById("trade-ticket")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  /** Soft note shown with a success when the post-trade balance read
   * did not confirm yet (§29): the trade landed, the balance is just
   * still catching up — never an error. */
  const BALANCE_NOTE = "Balance updating — it will catch up in a moment.";

  /**
   * Post-trade balance + market refresh. NEVER throws and NEVER sets an
   * error notice: after a landed trade, a failed balance read is a
   * stale header, not a failed trade (§29, round 14). Returns whether
   * the balance read confirmed the expected post-trade amount, and the
   * confirmed balances (null when unconfirmed, so callers fall back to
   * the quoted estimate instead of reporting a stale number as real).
   */
  const refreshAfterTrade = async (
    expectedUsdc?: number | null,
  ): Promise<{ confirmed: boolean; balances: import("../../../lib/burner").Balances | null }> => {
    try {
      if (expectedUsdc !== null && expectedUsdc !== undefined) {
        const after = await refreshExpecting(expectedUsdc);
        if (after) {
          const tol = 0.05 + 0.02 * Math.abs(expectedUsdc);
          if (Math.abs(after.usdc - expectedUsdc) <= tol) {
            return { confirmed: true, balances: after };
          }
        }
        return { confirmed: false, balances: null };
      }
      const b = await refresh();
      return { confirmed: b !== null, balances: b };
    } catch {
      return { confirmed: false, balances: null };
    } finally {
      // Market data refresh is best-effort here; the 15s poll covers it.
      try {
        await pollRefresh();
      } catch {
        // pollRefresh never throws by design — belt and braces.
      }
    }
  };

  /**
   * Run a trade, refresh everything, and return the tx signature +
   * the verified post-trade balances (null on failure). The caller
   * reports the ACTUAL result from fresh on-chain reads — never the
   * pre-trade quote (§17.1: the preview and the executed amount must
   * never be confused again; the preview IS the same quoteSwap the
   * trade uses, proven exact by simulation + reconstruction).
   *
   * §29 — the trade and the refresh are now TWO SEPARATE steps.
   * `sendAndConfirm` resolving means the trade is confirmed on-chain,
   * so the success notice is set from the swap FIRST; a later
   * balance-read failure (RPC 429) can never overwrite it with an
   * error — round 14 showed "failed to get balance … 429" for a buy
   * that had landed, and the user had to recover the signature from
   * Solscan. If the swap call itself THROWS, the outcome is unknown
   * (confirmation may have timed out while the tx landed), so the
   * optional `verify` callback checks the on-chain position before
   * any error is shown — a blind "try again" after a landed trade
   * would double-buy.
   */
  async function run(
    fn: () => Promise<string>,
    okText?: string,
    expectedUsdc?: number | null,
    verify?: () => Promise<{ landed: boolean; okText?: string }>,
    // §40 — claim path only (doClaim): retry transient sends with
    // backoff (lib/claimRetry.ts) instead of failing on the first
    // RPC blip. Buys/sells/redeems pass nothing here — their sends
    // are never retried blindly; the `verify` callback above is
    // their only landed-check. onRetry updates the busy notice so
    // the user sees the retries happening ("Claiming… retrying").
    retry?: {
      maxAttempts?: number;
      delaysMs?: number[];
      isRetryable?: (e: unknown) => boolean;
      onRetry?: (attempt: number, maxAttempts: number) => void;
    },
  ): Promise<{ sig: string | null; balances: import("../../../lib/burner").Balances | null; balanceConfirmed: boolean } | null> {
    if (!client) return null;
    setBusy(true);
    setNotice({ kind: "busy", text: "Waiting for the network…" });
    let sig: string | null = null;
    try {
      if (retry) {
        // §40 — the §39 click-test needed 5 manual claim attempts
        // ("Failed to fetch" 2×, then a raw error) before the 5th
        // succeeded. claimWithRetries re-sends transient failures
        // itself, and checks on-chain before every retry that the
        // claim did not already land while confirming — a retry can
        // never double-claim. It throws only after every attempt
        // failed AND the claim is verified not landed, so the catch
        // below still runs its verify + friendly error.
        const out = await claimWithRetries(fn, {
          maxAttempts: retry.maxAttempts ?? CLAIM_MAX_ATTEMPTS,
          delaysMs: retry.delaysMs,
          isRetryable: retry.isRetryable,
          verifyLanded: async () => {
            if (!verify) return false;
            try {
              return (await verify()).landed;
            } catch {
              return false;
            }
          },
          onRetry: (attempt, total) => retry.onRetry?.(attempt, total),
        });
        // Landed, with a signature — or verified-landed without one
        // (the send threw after the tx confirmed). Either way the
        // payout is real; the success path below reports it.
        sig = out.value;
      } else {
        sig = await fn();
      }
    } catch (e) {
      if (verify) {
        try {
          const v = await verify();
          if (v.landed) {
            const r = await refreshAfterTrade(expectedUsdc);
            const text = v.okText ?? "Your trade went through — check your position below.";
            setNotice({ kind: "ok", text: r.confirmed ? text : `${text} (${BALANCE_NOTE})` });
            setBusy(false);
            return { sig: null, balances: r.balances, balanceConfirmed: r.confirmed };
          }
        } catch {
          // Verification read failed too — fall through to the error.
        }
        setNotice({
          kind: "err",
          text: "The trade didn't go through, or we couldn't confirm it — check your position below before trying again.",
        });
        setBusy(false);
        return null;
      }
      // §40 — never surface the raw error: the §39 click-test
      // showed "failed to get info about account 38G3…: TypeError:
      // Failed to fetch" to the user. friendlyErrorMessage maps
      // every failure to one short plain sentence (no addresses, no
      // "TypeError"/"Error" names, no stack text).
      setNotice({
        kind: "err",
        text: friendlyErrorMessage(e),
      });
      setBusy(false);
      return null;
    }
    // The swap landed — say so FIRST, before any balance read.
    if (okText) setNotice({ kind: "ok", text: okText, sig: sig ?? undefined });
    const r = await refreshAfterTrade(expectedUsdc);
    if (okText && !r.confirmed) {
      setNotice({ kind: "ok", text: `${okText} (${BALANCE_NOTE})`, sig: sig ?? undefined });
    }
    setBusy(false);
    return { sig, balances: r.balances, balanceConfirmed: r.confirmed };
  }

  const doBuy = async () => {
    if (!client || !quote || !canTrade || !publicKey || !pda || busy) return;
    // §34 — a typed amount that does not parse (or is over balance)
    // has no quote, so this guard is belt and braces; the inline
    // error under the input is what the user actually sees.
    if (amountValue === null) return;
    const dir: SwapDirection = side === "yes" ? "usdcToYes" : "usdcToNo";
    // Re-quote from a FRESH on-chain read right before sending (§19
    // finding #3): the preview and the execution use the exact same
    // quoteSwap, but a preview rendered up to 15s ago can be stale if
    // someone else traded in between. The fresh quote drives minOutput;
    // the success notice still reports the ACTUAL shares from a fresh
    // position read, never the quote.
    setBusy(true);
    setNotice({ kind: "busy", text: "Checking the live price…" });
    let freshQuote = quote;
    try {
      // §38 — the re-quote races the same 20s ceiling as the poll
      // (lib/usePolling withTimeout): a hung read used to sit on
      // "Checking the live price…" forever — the catch below only
      // runs when the read REJECTS, and a hung RPC never rejects.
      const [v] = await withTimeout(
        fetchMarketViews([pda]),
        TICK_ATTEMPT_TIMEOUT_MS,
      );
      if (v) {
        setView(v);
        freshQuote = quoteSwap(v.account, dir, toRawCoins(amountValue));
      }
    } catch {
      // Fresh read failed (RPC) — fall back to the displayed quote; the
      // slippage guard (settings) still protects the trade.
    }
    const usdcBefore = balances?.usdc ?? 0;
    // Snapshot the position BEFORE the trade: the verify callback
    // compares this against a fresh on-chain read if the swap call
    // itself throws (§29 — a confirmation timeout during an RPC 429
    // storm does not mean the trade failed; the poll may already have
    // picked the landed trade up into `position`, so the snapshot must
    // be taken here, before sending).
    const posBefore = position ? { yes: position.yes, no: position.no } : { yes: 0, no: 0 };
    const res = await run(
      // §34 — the slippage guard comes from settings, and the raw
      // amount is floored to whole 6-dp units (fractional coins work).
      () => client.send.swap(pda, dir, toRawCoins(amountValue), minOutput(freshQuote, settings.slippageBps)),
      undefined,
      // A buy spends exactly `amountValue` mUSDC (the 2% fee is inside it).
      usdcBefore - amountValue,
      // §29 — if the swap call throws, check whether the trade already
      // landed on-chain before any error is shown (a blind retry would
      // double-buy). Never throws: an unreadable position counts as
      // "not verified", and run() then shows the careful error.
      async () => {
        try {
          const afterPos = await fetchPosition(pda, publicKey);
          const expected = freshQuote.out / 1_000_000;
          const held = side === "yes" ? afterPos.yes : afterPos.no;
          return {
            landed: tradeLanded(posBefore, { yes: afterPos.yes, no: afterPos.no }, side, expected),
            okText: `Bought ${side.toUpperCase()}! You now own ${held.toFixed(1)} ${side.toUpperCase()} shares.`,
          };
        } catch {
          return { landed: false };
        }
      },
    );
    // null = failed (error notice already set by run()); null sig =
    // verified-landed (success notice already set by run()).
    if (!res || !res.sig) return;
    const sig = res.sig;
    // Report what the trade REALLY bought (fresh position read), not the
    // pre-trade quote.
    try {
      const pos = await fetchPosition(pda, publicKey);
      const held = side === "yes" ? pos.yes : pos.no;
      // §34 — record the trade for the Activity log (/positions).
      recordTrade({
        sig,
        wallet: publicKey.toBase58(),
        marketId: id,
        pda: pda.toBase58(),
        kind: "buy",
        side,
        amountIn: amountValue,
        amountOut: Math.max(0, held - (side === "yes" ? posBefore.yes : posBefore.no)),
        at: Date.now(),
      });
      setNotice({
        kind: "ok",
        text: `Bought ${side.toUpperCase()}! You now own ${held.toFixed(1)} ${side.toUpperCase()} shares.${res.balanceConfirmed ? "" : ` (${BALANCE_NOTE})`}`,
        sig,
      });
    } catch {
      recordTrade({
        sig,
        wallet: publicKey.toBase58(),
        marketId: id,
        pda: pda.toBase58(),
        kind: "buy",
        side,
        amountIn: amountValue,
        amountOut: freshQuote.out / 1_000_000,
        at: Date.now(),
      });
      setNotice({
        kind: "ok",
        text: `Bought ${side.toUpperCase()}! Your new position is below.${res.balanceConfirmed ? "" : ` (${BALANCE_NOTE})`}`,
        sig,
      });
    }
  };

  // §34 — the confirm toggle: with requireConfirm on, the first tap
  // arms the button ("Tap again to confirm") and only the second tap
  // sends. Changing the side or the amount disarms it (see the effect
  // by the amount state).
  //
  // §36 P1#5 — the first tap ALSO re-quotes from a FRESH on-chain
  // read and shows the fresh shares BEFORE the second tap sends.
  // Why (measured live 3 Dec 2026, scripts/investigate-preview-36.cjs,
  // hidden_files/quote-investigation-36-2026-12-03.json): the quote
  // math is exact — the helper reproduces the program (proven §17,
  // simulation vs program 0.00003%) — but the preview is a
  // point-in-time quote from a tiny pool (effective liquidity ~43
  // coins on round 137 / btc-65k), so ONE other trader's few-coin
  // trade moves the YES price ~10 points and the 10-coin quote ~16%.
  // The click-test preview said ~12.9 (btc-65k at 71.5% quotes
  // 12.855) and execution gave 15.0 — a ~5-coin opposing trade in
  // between explains the whole gap. The other error sources do NOT:
  // a 15s-stale poll moves the quote 0.04 shares, 60s of liquidity
  // decay 0.07, a 60s-stale cached state overstates by 0.07 — all
  // the wrong size AND the wrong sign (decay/caching overstate the
  // preview; the click-test preview UNDERSTATED it). So the fix is
  // not better math but a fresher quote at the decision point: the
  // first tap re-reads the market and shows the fresh shares, and
  // doBuy still re-quotes fresh before sending — a price move between
  // the two taps is now visible in the confirm text instead of silent.
  const onBuyClick = async () => {
    if (settings.requireConfirm && !confirmArmed) {
      setCheckingQuote(true);
      let freshShares: number | null = null;
      try {
        if (pda && amountValue !== null) {
          // §38 — same 20s ceiling as the poll (see doBuy above): a
          // hung re-quote must fail fast, not sit on "Checking the
          // live price…" forever.
          const [v] = await withTimeout(
            fetchMarketViews([pda]),
            TICK_ATTEMPT_TIMEOUT_MS,
          );
          if (v && !v.state.resolved) {
            setView(v);
            const dir: SwapDirection = side === "yes" ? "usdcToYes" : "usdcToNo";
            freshShares = quoteSwap(v.account, dir, toRawCoins(amountValue)).out / 1_000_000;
          }
        }
      } catch {
        // Fresh read failed (RPC) — arm anyway with the displayed
        // quote; doBuy re-quotes fresh again before sending.
      } finally {
        setCheckingQuote(false);
      }
      setConfirmArmed(true);
      setFreshQuoteNote(
        freshShares !== null
          ? `Live price checked just now — about ${freshShares.toFixed(1)} ${side.toUpperCase()} shares for ${amountValue} coins. Tap Buy again to send.`
          : null,
      );
      return;
    }
    setConfirmArmed(false);
    setFreshQuoteNote(null);
    void doBuy();
  };

  const doSell = async (s: TradeSide) => {
    if (!client || !publicKey || !pda || busy) return;
    const held = s === "yes" ? position?.yes ?? 0 : position?.no ?? 0;
    if (held <= 0) return;
    const dir: SwapDirection = s === "yes" ? "yesToUsdc" : "noToUsdc";
    // Same fresh re-quote as doBuy (§19 finding #3).
    setBusy(true);
    setNotice({ kind: "busy", text: "Checking the live price…" });
    let sq: { held: number; q: SwapQuote } | null = null;
    try {
      // §38 — same 20s ceiling as the poll (see doBuy above).
      const [v] = await withTimeout(
        fetchMarketViews([pda]),
        TICK_ATTEMPT_TIMEOUT_MS,
      );
      if (v && !v.state.resolved) {
        setView(v);
        sq = { held, q: quoteSwap(v.account, dir, Math.floor(held * 1_000_000)) };
      }
    } catch {
      // Fresh read failed — fall back to the displayed quote below.
    }
    if (!sq) sq = sellQuote(s);
    if (!sq) {
      setBusy(false);
      setNotice(null);
      return;
    }
    const sell = sq;
    const usdcBefore = balances?.usdc ?? 0;
    const res = await run(
      () =>
        client.send.swap(
          pda,
          dir,
          Math.floor(sell.held * 1_000_000),
          // §34 — the slippage guard comes from settings.
          minOutput(sell.q, settings.slippageBps),
        ),
      undefined,
      // A sell should land about the quoted amount (within the
      // slippage guard) — refreshExpecting verifies the read (§26).
      usdcBefore + sell.q.out / 1_000_000,
    );
    if (!res || !res.sig) return;
    const sig = res.sig;
    // Report the coins that REALLY landed (the verified post-trade
    // balances run() returns — no extra read that could race). run()
    // only returns balances when the read confirmed the expected
    // amount (§29), so `gained` here is real, never a stale 0.00.
    const gained = res.balances
      ? res.balances.usdc - usdcBefore
      : sell.q.out / 1_000_000;
    // §34 — record the trade for the Activity log (/positions).
    recordTrade({
      sig,
      wallet: publicKey.toBase58(),
      marketId: id,
      pda: pda.toBase58(),
      kind: "sell",
      side: s,
      amountIn: gained,
      amountOut: sell.held,
      at: Date.now(),
    });
    if (res.balances) {
      setNotice({
        kind: "ok",
        text: `Sold all your ${s.toUpperCase()} for ${gained.toFixed(2)} coins.`,
        sig,
      });
    } else {
      setNotice({
        kind: "ok",
        text: `Sold all your ${s.toUpperCase()} for about ${(sell.q.out / 1_000_000).toFixed(2)} coins.`,
        sig,
      });
    }
  };

  const doClaim = async () => {
    if (!client || !publicKey || !pda) return;
    const usdcBefore = balances?.usdc ?? 0;
    const winningBefore = winningBalance ?? 0;
    const winnerSide = winner;
    const res = await run(
      () => client.send.claimWinnings(pda),
      `Claimed! Your ${winner?.toUpperCase()} shares paid 1 coin each.`,
      // A claim pays exactly the winning balance (1 share = 1 coin).
      usdcBefore + (winningBalance ?? 0),
      // §40 — if the claim call throws, check whether it landed
      // anyway before any error is shown (same §29 case as a buy:
      // the tx may have confirmed while the RPC was not answering).
      // Never throws: an unreadable position counts as "not
      // verified", and run() then shows the careful error.
      async () => {
        try {
          const after = await fetchPosition(pda, publicKey);
          const afterWinning =
            winnerSide === "yes" ? after.yes : winnerSide === "no" ? after.no : null;
          return {
            landed: claimLanded(winningBefore, afterWinning),
            okText: `Claimed! Your ${winnerSide?.toUpperCase()} shares paid 1 coin each.`,
          };
        } catch {
          return { landed: false };
        }
      },
      // §40 — retry transient claim sends with backoff (the §39
      // click-test needed 5 manual attempts in a flaky-RPC window):
      // run() re-sends through claimWithRetries, which verifies
      // on-chain before every retry that the claim did not already
      // land — a retry can never double-claim. The busy notice
      // shows the retries honestly while they run.
      {
        onRetry: (attempt, total) =>
          setNotice({
            kind: "busy",
            text: `Claiming… retrying (${attempt} of ${total})…`,
          }),
      },
    );
    // §34 — record the claim for the Activity log (/positions).
    if (res?.sig) {
      recordTrade({
        sig: res.sig,
        wallet: publicKey.toBase58(),
        marketId: id,
        pda: pda.toBase58(),
        kind: "claim",
        side: winner,
        amountIn: winningBalance,
        amountOut: winningBalance,
        at: Date.now(),
      });
    }
  };

  const doRedeemPair = async () => {
    if (!client || pairRedeemable <= 0 || !publicKey || !pda) return;
    const usdcBefore = balances?.usdc ?? 0;
    const res = await run(
      () =>
        client.send.redeemPair(pda, Math.floor(pairRedeemable * 1_000_000)),
      `Redeemed ${pairRedeemable.toFixed(1)} YES+NO pairs for ${pairRedeemable.toFixed(1)} coins. A pair always pays 1 coin, whichever side wins.`,
      // A pair always pays exactly 1 coin.
      usdcBefore + pairRedeemable,
    );
    // §34 — record the redeem for the Activity log (/positions).
    if (res?.sig) {
      recordTrade({
        sig: res.sig,
        wallet: publicKey.toBase58(),
        marketId: id,
        pda: pda.toBase58(),
        kind: "redeem",
        side: null,
        amountIn: pairRedeemable,
        amountOut: pairRedeemable,
        at: Date.now(),
      });
    }
  };

  return (
    <main>
      <p>
        <Link href="/">← All markets</Link>
      </p>
      <span className={`tag ${catClass(curated.category)}`}>{curated.category}</span>
      {/* §21 item 6 — larger hero image on the detail page (the card
          shows the small thumb). Same image, same treatment. */}
      <div className="market-head" style={{ marginTop: 10 }}>
        <MarketImage market={curated} size={64} />
        <h1 style={{ fontSize: 28, lineHeight: 1.25, margin: 0, flex: 1 }}>
          {curated.question}
        </h1>
      </div>
      {isRound && round && (
        <p className="small">
          Bitcoin was <strong>${round.startPrice.toLocaleString("en-US")}</strong> when
          this round started. UP wins if it is higher at the end of the
          round; DOWN wins if it is the same or lower. A new round starts
          every 15 minutes.
        </p>
      )}

      <div className="center" style={{ margin: "20px 0 4px" }}>
        <div className={`bigpct${flash ? ` flash-${flash}` : ""}`}>
          {state ? fmtPct(yesPct) : "…"}
          <small> YES</small>
        </div>
        <p className="small">
          {roundStaleNoView ? (
            // §36 — the round record is stale, so its endsAt must not
            // drive this chip: it would read "Ended" for a round that
            // may still be live. Say we are checking instead.
            <span className="count-chip">Checking…</span>
          ) : state ? (
            <span className="count-chip">
              {/* §26 — tick every second from the fixed end time
                  (useNow), not only when the 15s poll lands. */}
              {effectiveEndsAt > 0
                ? timeLeft(Math.max(effectiveEndsAt - now / 1000, 0))
                : timeLeft(state.secondsLeft)}
            </span>
          ) : (
            "Loading live price…"
          )}
          {resolved && winner ? ` · Ended — ${winner.toUpperCase()} won` : ""}
        </p>
        {hasPrice ? (
          <div className="bar" style={{ maxWidth: 420, margin: "12px auto" }}>
            <div style={{ width: `${Math.max(1, Math.min(100, yesPct))}%` }} />
          </div>
        ) : (
          <div className="bar" style={{ maxWidth: 420, margin: "12px auto" }}>
            <div style={{ width: "50%", background: "#e8e6e1" }} />
          </div>
        )}
        {/* ADOPT #5 + ADAPT #8 — one live AMM price, plainly: the price
            is the chance, in percent, for both sides. No odds formats,
            no order book, no Limit UI anywhere. */}
        <p className="small">
          {hasPrice ? (
            <>
              Price now: <strong>{fmtPct(yesPct)} YES</strong> ·{" "}
              <strong>{fmtPct(100 - yesPct)} NO</strong> — one share costs about{" "}
              {(yesPct / 100).toFixed(2)} coins for YES, {((100 - yesPct) / 100).toFixed(2)} for NO.
            </>
          ) : (
            "Loading live price…"
          )}
        </p>
        <FreshnessLine
          lastUpdated={lastUpdated}
          status={pollStatus}
          refreshing={pollRefreshing}
          onRetry={() => void pollRefresh()}
        />
      </div>

      {/* §29 — the round that just ended, on the round page itself.
          See LastRoundCard above (extracted §36 so the `isRound &&
          !round` early return can show it too). */}
      {isRound && <LastRoundCard lastRound={lastRound} lastWinner={lastWinner} />}

      {notice && (
        <div className="card" style={{ borderColor: notice.kind === "err" ? "#be123c" : undefined }}>
          <p className={notice.kind === "err" ? "error" : undefined}>{notice.text}</p>
          {notice.sig && (
            <p className="small">
              Transaction:{" "}
              <a href={EXPLORER_TX(notice.sig)} target="_blank" rel="noreferrer" className="mono">
                {notice.sig.slice(0, 12)}…
              </a>
            </p>
          )}
        </div>
      )}

      {/* §36 — stale round record + no live on-chain view: we cannot
          tell whether this round has ended, so the page says it is
          checking and retries — it never shows "Trading closed" from
          a record we do not trust, and the trade ticket stays hidden
          until the round is known live (a trade needs a live view
          for its quote anyway). The round poll retries on its own
          every 15s; the button fetches the round + the market now. */}
      {roundStaleNoView && (
        <section className="card">
          <h2>Checking the latest round…</h2>
          <p>
            The round data is out of date — the last update was more
            than 30 seconds ago. The round may still be live, so it is
            not shown as ended. Checking again automatically.
          </p>
          <p>
            <button
              type="button"
              className="chip"
              onClick={() => {
                refreshRound();
                void pollRefresh();
              }}
            >
              Retry now
            </button>
          </p>
        </section>
      )}

      {!resolved && !expired && !roundStaleNoView && (
        <section className="card" id="trade-ticket">
          <h2>What do you think?</h2>
          <div className="yn-grid">
            <button
              className="btn-yes"
              onClick={() => setSide("yes")}
              style={{ outline: side === "yes" ? "3px solid #065f46" : "none" }}
            >
              YES
            </button>
            <button
              className="btn-no"
              onClick={() => setSide("no")}
              style={{ outline: side === "no" ? "3px solid #881337" : "none" }}
            >
              NO
            </button>
          </div>
          {/* §34 — manual amount: type any number of coins (7.5 works),
              or tap a chip to fill the input. Typing overrides the
              chips; the preview, fee and Buy button all read the typed
              value live. inputMode="decimal" brings the numeric
              keyboard on phones. */}
          <p className="small" style={{ marginBottom: 4 }}>
            <label htmlFor="trade-amount">How many play coins?</label>
          </p>
          <div className="amount-row">
            {AMOUNTS.map((a) => (
              <button
                key={a}
                type="button"
                className={`chip${amountValue === a ? " on" : ""}`}
                onClick={() => {
                  amountTouchedRef.current = true;
                  setAmountText(String(a));
                }}
              >
                {a}
              </button>
            ))}
            <span className="small" style={{ alignSelf: "center" }}>
              Balance: {balances?.usdc?.toFixed(1) ?? "…"} coins
            </span>
          </div>
          <div className="input-row">
            <input
              id="trade-amount"
              className="text-input amount-input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder={String(settings.defaultAmount)}
              value={amountText}
              onChange={(e) => {
                amountTouchedRef.current = true;
                setAmountText(e.target.value);
              }}
              aria-label="Amount in play coins"
              aria-invalid={amountCheck.error !== null}
              aria-describedby={amountCheck.error ? "amount-error" : undefined}
            />
            <span className="small">coins</span>
          </div>
          {amountCheck.error && (
            <p className="error" id="amount-error" role="alert">
              {amountCheck.error}
            </p>
          )}
          {quote && (
            <>
              {/* ADOPT #2 — "To win", live as the amount changes, in
                  large green type. The quote box below keeps the full
                  breakdown; this is the headline a beginner reads. */}
              <p className="towin">
                To win
                <strong>
                  ~{toWin!.toFixed(1)} coins
                  {multiplier !== null ? ` · pays ~${multiplier.toFixed(1)}x` : ""}
                </strong>
              </p>
              <div className="quote">
                <div>
                  <span>You pay</span>
                  <span>{amountValue} coins</span>
                </div>
                <div>
                  <span>You get about</span>
                  <span>{(quote.out / 1_000_000).toFixed(1)} {side.toUpperCase()} shares</span>
                </div>
                <div>
                  <span>You get at least ({(settings.slippageBps / 100).toFixed(settings.slippageBps % 100 === 0 ? 0 : 1)}% slippage)</span>
                  <span>{(minOutput(quote, settings.slippageBps) / 1_000_000).toFixed(1)} {side.toUpperCase()} shares</span>
                </div>
                <div>
                  <span>If {side.toUpperCase()} wins, you get</span>
                  <span>{(quote.out / 1_000_000).toFixed(1)} coins</span>
                </div>
                <div>
                  <span>If {side.toUpperCase()} loses, you lose</span>
                  <span>{amountValue} coins</span>
                </div>
                <div>
                  <span>Fee (2%, shared with the market creator)</span>
                  <span>{(quote.fee / 1_000_000).toFixed(2)} coins</span>
                </div>
                {postPrice !== null && (
                  <div>
                    <span>Price after your trade</span>
                    <span>
                      ~{(postPrice * 100).toFixed(0)}% (now {yesPct.toFixed(0)}%)
                    </span>
                  </div>
                )}
              </div>
              <p className="small">
                In plain words: {amountValue} coins turn into about{" "}
                {(quote.out / 1_000_000).toFixed(1)} if {side.toUpperCase()} wins.
                If it loses, those {amountValue} coins are gone — that is the most
                you can lose.
                {postPrice !== null && movePts !== null && (
                  <>
                    {" "}Your trade moves the price to about{" "}
                    {(postPrice * 100).toFixed(0)}% —{" "}
                    {Math.abs(movePts) < 2
                      ? "a small shift, normal in a market this size."
                      : Math.abs(movePts) < 5
                        ? "a noticeable shift — this market's pool is still small, so even a modest trade moves the price."
                        : "a big shift — this market's pool is still small. Smaller trades move it less."}
                  </>
                )}
              </p>
            </>
          )}
          <button
            className={`cta ${side === "yes" ? "green" : "red"}`}
            onClick={onBuyClick}
            disabled={busy || checkingQuote || !canTrade || !quote || amountCheck.error !== null}
          >
            {busy
              ? "Working…"
              : checkingQuote
                ? "Checking the live price…"
                : confirmArmed
                  ? `Tap again to confirm — buy ${side.toUpperCase()} for ${amountValue} coins`
                  : amountValue !== null
                    ? `Buy ${side.toUpperCase()} for ${amountValue} coins`
                    : `Buy ${side.toUpperCase()}`}
          </button>
          {/* §34 — the confirm toggle's second tap, stated plainly.
              §36 P1#5 — with the fresh quote from the first tap: the
              shares the user is about to buy are the just-checked
              ones, not the up-to-15s-old preview. */}
          {confirmArmed && !busy && (
            <p className="small">
              {freshQuoteNote ??
                `Tap Buy again to send this trade — ${amountValue} coins for ${side.toUpperCase()}.`}{" "}
              Change the side or the amount to cancel.
            </p>
          )}
          {/* Buy is also disabled while the first live price has not arrived
              yet — say so, instead of leaving a dead button (§20 finding
              #8). The quote only exists once the market is read (live, or
              from the last cached view on a return visit). The amount
              error above explains an invalid amount, so this line only
              shows when the amount itself is fine. */}
          {!quote && !resolved && !expired && amountCheck.error === null && (
            <p className="small">
              Reading the live price from Solana devnet — usually a few
              seconds on your first visit, while your free wallet is set
              up. The Buy button appears as soon as the price arrives.
            </p>
          )}
          {/* §20 finding #8: "Setting up…" only when NO balance is known
              at all. A returning visitor sees the cached balance at once
              and Buy is enabled from it; the background funding check
              runs silently behind it. First visits show the honest
              funding step instead of a static "Setting up…". */}
          {balances === null ? (
            <p className="small">
              {fundingStep ?? "Setting up your free play wallet…"}
            </p>
          ) : backgroundRefreshing ? (
            <p className="small">Updating your balance…</p>
          ) : status === "error" ? (
            <p className="small">
              <span className="error">Wallet problem: {error}</span>
            </p>
          ) : !canTrade ? (
            /* Calm funding note (countdown + real retry) instead of the old
               "Wallet unavailable" dead end. */
            <FundingNote wallet={wallet} />
          ) : null}
        </section>
      )}

      {(roundGap || ((expired || resolved) && !resolved)) && (
        <section className="card">
          {roundGap ? (
            // §38 — the gap card stays up from the old round's end
            // until the Worker serves the new round — including after
            // the old round resolves on-chain. The old gate
            // (`!resolved`) dropped this card the moment the resolve
            // tx landed, flashing the ended-market footer below
            // until the next round appeared. The claim path (Your
            // position, below) stays visible under it the whole time.
            <>
              <h2>The next round is being created</h2>
              <p>
                Round #{round?.round} has ended
                {resolved && winner ? ` — ${winner.toUpperCase()} won` : ""}.
                The next round starts in a moment — this page will switch to it automatically.
                {resolved && winner && winningBalance > 0
                  ? " You won — claim your coins from Your position below."
                  : resolved
                    ? " Winners can claim from My positions."
                    : ""}
              </p>
            </>
          ) : (
            <>
              <h2>This market has ended</h2>
              <p>Trading is closed. The YesNo team resolves it using the source below, then winners can claim.</p>
            </>
          )}
        </section>
      )}

      {position && (position.yes > 0 || position.no > 0 || position.usdc > 0) && (
        <section className="card">
          <h2>Your position</h2>
          <p>
            YES shares: <strong>{position.yes.toFixed(1)}</strong> · NO shares:{" "}
            <strong>{position.no.toFixed(1)}</strong> · Coins:{" "}
            <strong>{position.usdc.toFixed(1)}</strong>
          </p>
          {!resolved && !expired && (
            <>
              {(["yes", "no"] as TradeSide[]).map((s) => {
                const sq = sellQuote(s);
                if (!sq) return null;
                return (
                  <p key={s}>
                    <button className="chip" onClick={() => doSell(s)} disabled={busy}>
                      Sell all {s.toUpperCase()} (~{(sq.q.out / 1_000_000).toFixed(2)} coins)
                    </button>
                  </p>
                );
              })}
              {pairRedeemable > 0 && (
                <p>
                  <button className="chip" onClick={doRedeemPair} disabled={busy}>
                    Cash in {pairRedeemable.toFixed(1)} YES+NO pairs → {pairRedeemable.toFixed(1)} coins
                  </button>
                  <br />
                  <span className="small">A YES + a NO together are always worth 1 coin.</span>
                </p>
              )}
              {/* §29 — why the sell price falls: verified against the
                  pm-AMM decay curve (round 14: combined sell 14.6 →
                  11.0 at a steady 44% while the position stayed worth
                  19.7). The market's liquidity shrinks as the close
                  approaches, so selling near the end pays less even
                  when the chance does not move — that is not money
                  lost, it is the price of cashing out early. Holding
                  to the end pays the full 1 coin per winning share. */}
              <p className="small">
                Selling now pays less than holding to the end: the
                market&apos;s liquidity shrinks as the close approaches,
                so the sell price falls even when the chance stays the
                same. Your position is still worth the value above.
              </p>
            </>
          )}
          {resolved && winner && winningBalance > 0 && (
            <button className="cta green" onClick={doClaim} disabled={busy}>
              {busy ? "Working…" : `Claim ${winningBalance.toFixed(1)} coins — you won!`}
            </button>
          )}
          {resolved && winner && winningBalance <= 0 && (
            <p>This time the other side won. Your losing shares pay nothing — that is how prediction markets work.</p>
          )}
        </section>
      )}

      <section className="card">
        <h2>How the price moved</h2>
        {state && (
          <p>{moveToday(points, yesPct, curated.seedPriceBps / 100)}</p>
        )}
        {/* Chart range (§20 finding #6, fixed §21 item 0): 1D / 1W / 1M /
            All filter the locally recorded points by age — every button
            changes the chart for real; nothing here is decorative. The
            history is recorded while you browse (home poll included) and
            kept across sessions, so the ranges accumulate real data. */}
        <div className="chips" role="group" aria-label="Chart range">
          {(["1D", "1W", "1M", "ALL"] as const).map((r) => (
            <button
              key={r}
              type="button"
              className={`chip${range === r ? " on" : ""}`}
              onClick={() => setRange(r)}
            >
              {r === "ALL" ? "All" : r}
            </button>
          ))}
        </div>
        <p className="range-note">
          Showing <strong>{rangeLabel}</strong> — <strong>{shownPoints.length}</strong>{" "}
          price point{shownPoints.length === 1 ? "" : "s"}
          {shownPoints.length < 2
            ? " — the chart needs at least 2 points to draw a line."
            : ""}
        </p>
        {shownPoints.length >= 1 && state ? (
          <PriceChart points={shownPoints} current={yesPct} />
        ) : (
          <p className="small">
            Not enough history{" "}
            {range === "ALL"
              ? "yet"
              : range === "1D"
                ? "in the last 24 hours yet"
                : range === "1W"
                  ? "in the last 7 days yet"
                  : "in the last 30 days yet"}{" "}
            — it builds up while you watch this market. Check back in a
            few minutes.
          </p>
        )}
        <p className="small">
          The line is the YES chance over time, from the prices this app has
          seen. No trading jargon, no candles — just the direction.
        </p>
      </section>

      <section className="card">
        <h2>What YES and NO mean</h2>
        <p>
          <strong>YES:</strong> {curated.yesMeans}
        </p>
        <p>
          <strong>NO:</strong> {curated.noMeans}
        </p>
      </section>

      <section className="card decide">
        <h2>How this market is decided</h2>
        {/* ADOPT #6 — a short Timeline: start / close / payout. */}
        <div className="kv">
          <span>Opens</span>
          <span>
            {isRound && round
              ? formatDecisionTime(round.startsAt)
              : "When the market was listed"}
          </span>
        </div>
        <div className="kv">
          <span>Closes</span>
          <span>{formatDecisionTime(effectiveEndsAt)}</span>
        </div>
        <div className="kv">
          <span>Payout</span>
          <span>
            Right after the result is decided — winners claim 1 coin per
            winning share.
          </span>
        </div>
        <div className="kv">
          <span>Source of truth</span>
          <span>{curated.decidedBy.split("Resolver:")[0].trim().replace(/\.$/, "")}</span>
        </div>
        <div className="kv">
          <span>Decided by</span>
          <span>
            YesNo team (<span className="mono">{BUILDER_WALLET.slice(0, 8)}…</span>)
          </span>
        </div>
        <div className="kv">
          <span>Decided when</span>
          <span>{formatDecisionTime(effectiveEndsAt)} — right after trading ends</span>
        </div>
        <p className="small">
          Markets on this engine are resolved by their creator — there is no
          oracle yet, so we state the source of truth up front.{" "}
          <Link href="/about">Why we use this engine? →</Link>
        </p>
        <p className="small">
          Market on-chain:{" "}
          <a
            href={`https://solscan.io/account/${pda.toBase58()}?cluster=devnet`}
            target="_blank"
            rel="noreferrer"
            className="mono"
          >
            {pda.toBase58().slice(0, 12)}…
          </a>{" "}
          ·{" "}
          <a
            href={`https://pm-amm-devnet.vercel.app/market/${effectiveMarketId ?? ""}`}
            target="_blank"
            rel="noreferrer"
          >
            View on the pm-AMM reference app
          </a>
        </p>
      </section>

      {/* §20 finding #5: an ended market must explain trading is closed
          (and where to claim) — never show the funding prompt. §20
          finding #3: the old "Try funding your wallet again" was a dead
          href="#" — it now really retries, and reports the result. */}
      {(expired || resolved) ? (
        <p className="small">
          {roundGap ? (
            <>
              Round #{round?.round} has ended — the next round is being
              created.{" "}
              Winners claim from their position — see{" "}
              <Link href="/positions">My positions</Link>.
            </>
          ) : (
            <>
              This market has ended — trading is closed.{" "}
              {position && (position.yes > 0 || position.no > 0) ? (
                <>
                  {resolved && winner && winningBalance > 0
                    ? "You won — claim your coins from Your position above."
                    : "If you won, claim your coins from Your position above or on My positions."}
                </>
              ) : (
                <>
                  Winners claim from their position — see{" "}
                  <Link href="/positions">My positions</Link>.
                </>
              )}
            </>
          )}
        </p>
      ) : (
        <p className="small">
          Need the free play wallet first?{" "}
          <button
            type="button"
            className="chip"
            onClick={async () => {
              setFundRetrying(true);
              setFundMsg(null);
              try {
                await retryFunding();
                // Honest result, whatever happened: the wallet box above
                // shows the live balances after the retry.
                setFundMsg("Tried the free faucet again — see your wallet balance above for the result.");
              } finally {
                setFundRetrying(false);
              }
            }}
            disabled={fundRetrying}
          >
            {fundRetrying ? "Trying…" : "Try funding your wallet again"}
          </button>{" "}
          or go back <Link href="/">home</Link> — it is created automatically.
          {fundMsg && <span> {fundMsg}</span>}
        </p>
      )}

      {/* ADAPT #7 — the ticket pinned at the bottom on phones: price +
          Buy YES / Buy NO. Tapping a side selects it and scrolls to the
          ticket — it never buys by itself. Desktop keeps the ticket
          inline (the bar is hidden there).
          §36 P1 — why the click-test saw NO bar at 390px on the live
          round page: this bar renders exactly when the ticket does
          (!resolved && !expired), and the P0 bug marked live round 135
          expired from a stale Worker endsAt — so the ticket AND the bar
          both vanished, and the page said "Trading closed". The bar
          itself (fixed, shown ≤640px in globals.css) was never broken:
          with the P0 derivation fixed, a live market shows it. The
          condition below is deliberately the ticket's own condition, so
          the bar can never appear on an ended market or disappear from
          a live one. Verified in the built HTML (test-p1-36). */}
      {!resolved && !expired && !roundStaleNoView && (
        <>
          <div className="trade-bar">
            <div className="trade-bar-inner">
              <span className="trade-bar-price">
                {hasPrice ? (
                  <>YES {fmtPct(yesPct)} · NO {fmtPct(100 - yesPct)}</>
                ) : (
                  "Loading live price…"
                )}
              </span>
              <button
                type="button"
                className="pill-yes"
                onClick={() => {
                  setSide("yes");
                  scrollToTicket();
                }}
              >
                Buy YES
              </button>
              <button
                type="button"
                className="pill-no"
                onClick={() => {
                  setSide("no");
                  scrollToTicket();
                }}
              >
                Buy NO
              </button>
            </div>
          </div>
          <div className="trade-bar-spacer" aria-hidden="true" />
        </>
      )}
    </main>
  );
}
