"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PublicKey } from "@solana/web3.js";
import { useActiveWallet } from "../lib/useActiveWallet";
import { useSettings } from "../lib/settings";
import { useFavorites } from "../lib/favorites";
import {
  filterMarkets,
  loadSort,
  matchesQuery,
  preLoadResolved,
  saveSort,
  selectDailyMarket,
  sortMarkets,
  type MarketInfo,
  type SortKey,
} from "../lib/marketDiscovery";
import { WalletBox } from "../lib/WalletBox";
import { Logo } from "../lib/Logo";
import { MarketImage } from "../lib/MarketImage";
import { Sparkline } from "../lib/Sparkline";
import { catClass } from "../lib/categoryStyle";
import { useFlash } from "../lib/useFlash";
import { CountdownChip } from "../lib/CountdownChip";
import { CURATED_MARKETS, getMarket, type CuratedMarket } from "../lib/markets";
import {
  fetchAllPositions,
  fetchMarketViews,
  fmtPct,
  timeLeft,
  type MarketView,
} from "../lib/solana";
import { quoteSwap } from "../lib/pm-amm-helpers";
import { grossValue, netSellValue } from "../lib/positionValue";
import { getPricePoints, recordPrice } from "../lib/priceHistory";
import { useBtcRound } from "../lib/useBtcRound";
import { useNow } from "../lib/useNow";
import { usePolling } from "../lib/usePolling";
import { FreshnessLine } from "../lib/FreshnessLine";
import { formatLocalDateTime } from "../lib/formatLocal";
import {
  VIEW_FRESH_MS,
  loadFrozen,
  mergeFrozen,
  recordCloseValue,
  recordFrozenValue,
  type FrozenMap,
} from "../lib/frozenValues";
import {
  effectiveOutcome,
  getLatchedWinner,
  recordResolved,
} from "../lib/resolvedLatch";
import { useSeqGuard } from "../lib/useSeqGuard";

const POLL_MS = 15_000;

/** The six real categories (Demo is shown under "All" only). */
const CATEGORIES = ["Crypto", "Sports", "Economy", "Forex", "Stocks", "Tech"] as const;
type CategoryFilter = "All" | (typeof CATEGORIES)[number];

/** The dynamic BTC round market — shown only in the Live strip while a
 * round is active, never in the main list (its pda changes every 15 min). */
const ROUND_ID = "btc-updown-15m";

/**
 * F1 — plain-language payoff preview for a 10-coin buy, from the exact
 * on-chain quote. No "payout", no "shares" jargon on the card: just
 * "10 coins → about 19 if YES wins".
 */
function payoffPreview(v: MarketView | null): string | null {
  if (!v || v.state.resolved || v.state.expired) return null;
  try {
    const q = quoteSwap(v.account, "usdcToYes", 10_000_000);
    return `10 coins → about ${(q.out / 1_000_000).toFixed(0)} if YES wins`;
  } catch {
    return null;
  }
}

function MarketCard({
  m,
  v,
  fav,
  onToggleFav,
}: {
  m: CuratedMarket;
  v: MarketView | null;
  fav: boolean;
  onToggleFav: () => void;
}) {
  const router = useRouter();
  // §37 — a card with no view shows a skeleton, never the seed price:
  // every curated market seeds at 50% (seedPriceBps 5000), and the old
  // `loading && !v` rule suppressed the skeleton on repeat visits
  // (everLoaded from sessionStorage), so a reload showed every card at
  // a fake 50% until the first poll landed. The seed is NOT a
  // last-known price — it is the market-creation default — so it must
  // never render as a price. `pct` below is only displayed when `v`
  // exists; the skeleton branch shows no number at all.
  const pct = v ? v.yesPct : m.seedPriceBps / 100;
  const flash = useFlash(pct);
  // §31 — the card's outcome consults the resolved latch
  // (lib/resolvedLatch): a stale pre-resolution view must never make a
  // resolved market's card say "Trade now →" with YES/NO pills again.
  // `m.pda` is the base58 market address — the latch is keyed by PDA.
  const cardOutcome = m.pda
    ? effectiveOutcome(v?.state.resolved ?? false, v?.state.winner ?? null, m.pda)
    : { resolved: false, winner: null };
  // §26 — the countdown ticks every second from the fixed end time,
  // not only when the 15s poll lands: after returning to a
  // backgrounded tab it kept showing the old "8m 21s left" until the
  // next poll finished, which looked frozen. §36 P1 — the tick lives
  // in <CountdownChip> (lib/CountdownChip.tsx), not in this card: the
  // card itself must not re-render every second.
  const payoff = cardOutcome.resolved ? null : payoffPreview(v);
  // Loading state is a skeleton shimmer — never a misleading placeholder
  // price (a seed 50% shown as if it were the live price). §37: the
  // skeleton shows whenever there is no view at all, not only while
  // the global `loading` flag is set — see the note at `pct` above.
  const showSkeleton = !v;
  // YES + NO always sum to 100% in this AMM (the two tokens are
  // complementary) — the NO pill shows 100 − YES, never a second number
  // from a different source.
  const noPct = 100 - pct;
  // §31 — tradable consults the latch too: a stale pre-resolution view
  // must never make a resolved market's card offer YES/NO pills again.
  const tradable = !m.pda
    ? false
    : !v
      ? !cardOutcome.resolved
      : !cardOutcome.resolved && !v.state.expired;
  const go = () => {
    if (m.pda) router.push(`/market/${m.id}`);
  };
  const goSide = (side: "yes" | "no") => {
    if (m.pda) router.push(`/market/${m.id}?side=${side}`);
  };
  const body = (
    <>
      <div className="market-head">
        <MarketImage market={m} size={56} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <span className={`tag ${catClass(m.category)}`}>{m.category}</span>
          <h3>{m.question}</h3>
        </div>
        {/* §34 — favourite star: toggles without opening the market
            (stopPropagation — the card itself is a link). */}
        <button
          type="button"
          className="star-btn"
          aria-pressed={fav}
          aria-label={fav ? `Remove "${m.question}" from favorites` : `Save "${m.question}" to favorites`}
          title={fav ? "Saved to favorites" : "Save to favorites"}
          onClick={(e) => {
            e.stopPropagation();
            onToggleFav();
          }}
        >
          {fav ? "★" : "☆"}
        </button>
      </div>
      {showSkeleton ? (
        <>
          <div className="odds">
            <span className="skeleton" style={{ minWidth: 110, minHeight: 32 }}>
              &nbsp;
            </span>
          </div>
          <div className="bar">
            <div style={{ width: "50%", background: "#e8e6e1" }} />
          </div>
        </>
      ) : (
        <>
          <div className="odds">
            <span className={`pct${flash ? ` flash-${flash}` : ""}`}>{fmtPct(pct)}</span>
            <span className="lbl">chance of YES</span>
          </div>
          <div className="bar">
            <div style={{ width: `${Math.max(1, Math.min(100, pct))}%` }} />
          </div>
        </>
      )}
      {payoff && <p className="payoff">{payoff}</p>}
      {/* ADOPT #1 — the % pill as the single tap target: one pill per
          outcome showing the % that both displays the probability and
          opens the trade with that side pre-selected. */}
      {tradable && !showSkeleton && (
        <div className="pills">
          <button
            type="button"
            className="pill-yes"
            onClick={(e) => {
              e.stopPropagation();
              goSide("yes");
            }}
          >
            YES {fmtPct(pct)}
          </button>
          <button
            type="button"
            className="pill-no"
            onClick={(e) => {
              e.stopPropagation();
              goSide("no");
            }}
          >
            NO {fmtPct(noPct)}
          </button>
        </div>
      )}
      <div className="meta">
        <CountdownChip
          endsAt={m.endsAt}
          fallback={v ? timeLeft(v.state.secondsLeft) : "Coming soon"}
        />
        <span>{cardOutcome.resolved ? `Ended: ${cardOutcome.winner?.toUpperCase()} won` : "Trade now →"}</span>
      </div>
    </>
  );
  if (!m.pda) {
    return (
      <div key={m.id} className="market soon">
        {body}
        <p className="small">Coming soon — this market isn&apos;t on-chain yet.</p>
      </div>
    );
  }
  return (
    <div
      key={m.id}
      className="market"
      role="link"
      tabIndex={0}
      onClick={go}
      onKeyDown={(e) => {
        if (e.key === "Enter") go();
      }}
      style={{ cursor: "pointer" }}
    >
      {body}
    </div>
  );
}

/** Compact row for the discovery strips (ending soon / most active / new).
 * §36 P1 — memoised: Home re-renders every second on its 1s clock, but
 * this card's props only change on the 15s poll, so the <Link> is never
 * re-rendered by the tick; the countdown tick lives in <CountdownChip>. */
const MiniCard = memo(function MiniCard({
  m,
  v,
}: {
  m: CuratedMarket;
  v: MarketView | null;
}) {
  // §37 — no view, no price: the seed 50% must never render (see
  // MarketCard above). A skeleton shows until the first live read.
  const pct = v ? v.yesPct : m.seedPriceBps / 100;
  const flash = useFlash(pct);
  const showSkeleton = !v;
  return (
    <Link className="mini" href={`/market/${m.id}`}>
      <span className="mini-top">
        <span className="mini-q">{m.question}</span>
        {showSkeleton ? (
          <span className="skeleton" style={{ minWidth: 56 }}>
            &nbsp;
          </span>
        ) : (
          <span className={`mini-pct${flash ? ` flash-${flash}` : ""}`}>{fmtPct(pct)}</span>
        )}
      </span>
      <span className="mini-meta">
        {m.category} ·{" "}
        <CountdownChip
          endsAt={m.endsAt}
          fallback={v ? timeLeft(v.state.secondsLeft) : "Coming soon"}
        />
      </span>
    </Link>
  );
});

/** Live-strip card: image + LIVE dot + live countdown, ticking with the
 * 15s poll (§21 item 4). One card per live-now market.
 * §36 P1 — memoised + the countdown tick isolated in <CountdownChip>:
 * this is the link the click-test found nearly unclickable. Home's 1s
 * clock used to re-render this whole <Link> every second (useNow in
 * the card) while the countdown text inside it changed width, shifting
 * the card under the finger. Now the card re-renders only when its
 * props change (the 15s poll), and only the chip's text node ticks. */
const LiveCard = memo(function LiveCard({
  m,
  v,
  label,
  endsAt,
}: {
  m: CuratedMarket;
  v: MarketView | null;
  label: string;
  endsAt?: number;
}) {
  // §37 — no view, no price: the seed 50% must never render (see
  // MarketCard above). A skeleton shows until the first live read.
  const pct = v ? v.yesPct : m.seedPriceBps / 100;
  const flash = useFlash(pct);
  // §22 finding #5: never show a fake "Ended" — without live data the
  // countdown is unknown. Fall back to the curated end time when the
  // market has one (daily / ending-soon); the round's static endsAt is 0
  // on purpose, so no view + no endsAt means "Loading…", not "Ended".
  const endsAtSec = endsAt ?? (m.endsAt > 0 ? m.endsAt : 0);
  const showSkeleton = !v;
  return (
    <Link className="live-card" href={`/market/${m.id}`}>
      <span className="live-top">
        <MarketImage market={m} size={44} />
        <span className="live-q">{m.question}</span>
        {showSkeleton ? (
          <span className="skeleton" style={{ minWidth: 48 }}>
            &nbsp;
          </span>
        ) : (
          <span className={`live-pct${flash ? ` flash-${flash}` : ""}`}>{fmtPct(pct)}</span>
        )}
      </span>
      <span className="live-meta">
        <span>
          <span className="live-dot" aria-hidden="true" />
          {label}
        </span>
        {showSkeleton ? (
          <span className="count-chip">Loading…</span>
        ) : (
          <CountdownChip
            endsAt={endsAtSec}
            fallback={v ? timeLeft(v.state.secondsLeft) : "Loading…"}
          />
        )}
      </span>
    </Link>
  );
});

/** Market of the day (§21 ADAPT #11): one static hero card, never a
 * rotating carousel — the daily market, with a mini price sparkline. */
function MarketOfTheDay({
  m,
  v,
}: {
  m: CuratedMarket;
  v: MarketView | null;
}) {
  // §37 — no view, no price: the seed 50% must never render (see
  // MarketCard above). The odds, the bar and the sparkline's "current"
  // point all stay placeholders until a real read lands; the
  // sparkline's current point falls back to the last RECORDED point
  // (real data), never the seed.
  const pct = v ? v.yesPct : m.seedPriceBps / 100;
  const flash = useFlash(pct);
  // §26 — tick every second from the fixed end time. §36 P1 — the tick
  // lives in <CountdownChip>, not in this card (see MarketCard).
  const payoff = payoffPreview(v);
  // History recorded while browsing (home poll records every market) —
  // the sparkline is empty until a few points exist, and says so.
  const points = useMemo(() => getPricePoints(m.id), [v, m.id]);
  const sparkCurrent = v ? pct : (points.length > 0 ? points[points.length - 1].pct : pct);
  return (
    <section className="card motd">
      <span className="motd-badge">Market of the day</span>
      <div className="market-head">
        <MarketImage market={m} size={64} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <span className={`tag ${catClass(m.category)}`}>{m.category}</span>
          <h3 style={{ margin: "0 0 8px", fontSize: 19, lineHeight: 1.3 }}>{m.question}</h3>
        </div>
      </div>
      {!v ? (
        <div className="odds">
          <span className="skeleton" style={{ minWidth: 110, minHeight: 32 }}>
            &nbsp;
          </span>
        </div>
      ) : (
        <div className="odds">
          <span className={`pct${flash ? ` flash-${flash}` : ""}`}>{fmtPct(pct)}</span>
          <span className="lbl">chance of YES</span>
        </div>
      )}
      {!v ? (
        <div className="bar">
          <div style={{ width: "50%", background: "#e8e6e1" }} />
        </div>
      ) : (
        <div className="bar">
          <div style={{ width: `${Math.max(1, Math.min(100, pct))}%` }} />
        </div>
      )}
      {points.length >= 2 || v ? (
        <Sparkline points={points} current={sparkCurrent} />
      ) : (
        <p className="small">
          Price history builds up while you watch this market — check back
          in a few minutes.
        </p>
      )}
      {payoff && <p className="payoff">{payoff}</p>}
      <p className="small" style={{ marginTop: 8 }}>
        <CountdownChip
          endsAt={m.endsAt}
          fallback={v ? timeLeft(v.state.secondsLeft) : "Coming soon"}
        />{" "}
        <Link href={`/market/${m.id}`}>Trade now →</Link>
      </p>
    </section>
  );
}

export default function Home() {
  const wallet = useActiveWallet();
  const { settings } = useSettings();
  const { favorites, isFavorite, toggle: toggleFavorite } = useFavorites();
  // §34 — discovery state: live search text, sort order, favourites-only.
  const [query, setQuery] = useState("");
  // §36 P1 — the sort choice persists in localStorage (lib/marketDiscovery
  // loadSort/saveSort, same pattern as settings/favorites) instead of
  // resetting to "Ending soon" on every reload.
  const [sort, setSort] = useState<SortKey>(() => loadSort());
  useEffect(() => {
    saveSort(sort);
  }, [sort]);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const { refresh, publicKey } = wallet;
  const { round, history, loading: roundLoading, lastUpdated: roundLastUpdated } = useBtcRound();
  const [views, setViews] = useState<Record<string, MarketView | null>>({});
  // §28 — WHEN the views in state were last read successfully (ms),
  // and a 1-second clock. A view held in state can be minutes old
  // (last good poll before a public RPC 429 storm) and can pre-date
  // the user's own trades — a non-null view is not proof of a fresh
  // price (round 12: a 50% view from 08:13:47 froze 18.4 while the
  // live price was already 29%). The freeze recorder only trusts
  // views read within VIEW_FRESH_MS, and the close self-heal only
  // trusts views read AFTER the close. The clock makes "ended" flip
  // within 1s of the close even when every poll is failing (a useMemo
  // only recomputes when its deps change — without the tick, a row
  // could keep looking live minutes after the close).
  const [viewsAt, setViewsAt] = useState(0);
  const nowTick = useNow();
  const [loading, setLoading] = useState(true);
  // §37 — the §20 #9e stale-while-revalidate rule is REMOVED: it kept
  // showing the "last-known values" on repeat visits, but those values
  // were the seed prices (every market seeds at 50%), not values ever
  // read live — so a reload showed every card at a fake 50% until the
  // first poll landed. Cards now show a skeleton whenever they have no
  // view at all (see MarketCard), and the poll fires at once on mount,
  // so the skeleton is brief. A repeat visit briefly skeletoning is
  // honest; a fake 50% is not.
  const [cat, setCat] = useState<CategoryFilter>("All");
  // "Refresh balance" feedback (audit fix): re-reading balances shows
  // nothing when nothing changed, so the button now confirms briefly.
  const [refreshedAt, setRefreshedAt] = useState<number | null>(null);
  const onRefreshBalance = useCallback(async () => {
    await refresh();
    setRefreshedAt(Date.now());
    setTimeout(() => setRefreshedAt(null), 3000);
  }, [refresh]);

  // "Your picks" slip (§21 ADAPT #14): the user's own positions, read
  // with the same batched call the positions page uses.
  const [picks, setPicks] = useState<Record<string, { yes: number; no: number }>>({});
  const [picksLoaded, setPicksLoaded] = useState(false);
  // §27 — whether this page is currently waiting on a round resolution
  // (an ended pick whose on-chain outcome is not confirmed yet). Fed to
  // usePolling's fastRetryWhileAwaiting so a failed poll retries in 3s
  // instead of backing off to 60–120s while the user waits for the
  // decision (round 11: home showed "you won" at 08:00:36, /positions
  // still "awaiting resolution" at 08:00:46 — the resolve tx had landed
  // 08:00:29, but /positions' poll had failed and backed off). Kept in
  // a ref because usePolling is called before pickRows is computed below.
  const awaitingResolutionRef = useRef(false);
  // §31 — sequence guard for the views load (lib/useSeqGuard): a focus
  // refresh can start a second tick while one is in flight.
  const seqGuard = useSeqGuard();
  const loadPicks = useCallback(async () => {
    if (!publicKey) return;
    try {
      const markets = CURATED_MARKETS.filter((m) => m.pda).map((m) => ({
        id: m.id,
        pda: new PublicKey(m.pda as string),
      }));
      if (round) markets.push({ id: ROUND_ID, pda: new PublicKey(round.pda) });
      // Older rounds (same distinct-id scheme as /positions) — a
      // position in round N must still show in the slip after round
      // N+1 starts.
      const seen = new Set(markets.map((x) => x.pda.toBase58()));
      for (const r of history) {
        if (r.round === round?.round || seen.has(r.pda)) continue;
        seen.add(r.pda);
        markets.push({ id: `${ROUND_ID}#${r.round}`, pda: new PublicKey(r.pda) });
      }
      const pos = await fetchAllPositions(publicKey, markets);
      const next: Record<string, { yes: number; no: number }> = {};
      pos.forEach((p) => {
        if (p.yes > 0 || p.no > 0) next[p.id] = { yes: p.yes, no: p.no };
      });
      setPicks(next);
      setPicksLoaded(true);
    } catch {
      // Positions read failed — the slip just stays hidden; the
      // positions page is the honest place for the error.
    }
  }, [publicKey, round, history]);

  const livePdas = useMemo(() => {
    const list = CURATED_MARKETS.filter((m) => m.pda).map((m) => ({
      id: m.id,
      pda: new PublicKey(m.pda as string),
    }));
    // The live BTC round is a real market too — its view is fetched with
    // the same batched read so the Live strip shows a live price.
    if (round) list.push({ id: ROUND_ID, pda: new PublicKey(round.pda) });
    // Older rounds: their views are needed so the "Your picks" slip can
    // value them (same distinct-id scheme as /positions).
    const seen = new Set(list.map((x) => x.pda.toBase58()));
    for (const r of history) {
      if (r.round === round?.round || seen.has(r.pda)) continue;
      seen.add(r.pda);
      list.push({ id: `${ROUND_ID}#${r.round}`, pda: new PublicKey(r.pda) });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round?.pda, history]);

  // Realtime: one batched read every 15s, pause while hidden, reload on
  // focus, backoff + honest stale label when the RPC fails (lib/usePolling).
  // load throws on failure so a failed poll is never mistaken for fresh data.
  const load = useCallback(async () => {
    if (livePdas.length === 0) {
      setLoading(false);
      return;
    }
    // No try/catch here on purpose: a failed read MUST throw so usePolling
    // counts the failure, backs off and shows it honestly (a swallowed
    // error would look like a successful "live" poll with no data).
    // §31 — sequence guard (lib/useSeqGuard): a focus refresh can start
    // a second tick while one is in flight, and the older tick's slow
    // response must never overwrite the newer tick's fresher view.
    const seq = seqGuard.begin();
    const res = await fetchMarketViews(livePdas.map((x) => x.pda));
    if (!seqGuard.isCurrent(seq)) return;
    const next: Record<string, MarketView | null> = {};
    livePdas.forEach((x, i) => {
      next[x.id] = res[i];
      // §21 item 0: record the price for EVERY market on every poll —
      // history accumulates while browsing home, not only while a
      // detail page is open, so the chart ranges have real data.
      if (res[i]) recordPrice(x.id, res[i].yesPct);
    });
    // §28 — stamp the read: only views this fresh may be frozen.
    setViewsAt(Date.now());
    setViews(next);
    // §22 finding #5: "loading" ends only on a SUCCESSFUL read. The
    // old finally{} cleared it after the first attempt even when the
    // RPC failed — the skeletons vanished and every card fell back to
    // the seed 50% + "Ended" for ~15–20s on a fresh load. While no
    // live data has arrived, the honest state is "still loading".
    // §37: the cards no longer consult this flag for their skeleton
    // (they skeleton whenever they have no view), but the "Loading
    // live prices…" line below still does.
    if (res.some((r) => r !== null)) {
      setLoading(false);
    }
    if (publicKey) void loadPicks();
  }, [livePdas, publicKey, loadPicks, seqGuard]);
  const {
    lastUpdated,
    status: pollStatus,
    refreshing: pollRefreshing,
    refresh: pollRefresh,
  } = usePolling(load, POLL_MS, {
    // §27 — while an ended pick still awaits its on-chain resolution,
    // retry failed polls in 3s (see usePolling.PollOptions).
    fastRetryWhileAwaiting: () => awaitingResolutionRef.current,
  });

  // A new round publishes every ~15 min — refetch immediately instead of
  // waiting for the next poll tick, so the Live strip never shows the
  // old round's price for a full cycle.
  useEffect(() => {
    if (round) void pollRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round?.pda]);

  // Fire the picks read the moment the wallet is known.
  useEffect(() => {
    if (publicKey) void loadPicks();
  }, [publicKey, loadPicks]);

  // "30 live" counts the curated markets + the live round — older
  // rounds in livePdas (for the picks slip) are not live markets.
  const liveCount =
    CURATED_MARKETS.filter((m) => m.pda).length + (round ? 1 : 0);

  /**
   * Live state with a seed-data fallback: before the first RPC poll returns
   * (or when the public RPC rate-limits), strips still render from the
   * curated endsAt / seed pool instead of staying blank. Live data refines
   * them as soon as it arrives.
   * Declared BEFORE filtered/poolTotal: both call stateOf during the
   * render, and a const declared after them would be a TDZ error.
   */
  const stateOf = (m: CuratedMarket) => {
    const v = views[m.id];
    if (v) {
      // §31 — the strips consult the latch too (lib/resolvedLatch): a
      // stale pre-resolution view must never put a resolved market back
      // into "ending soon" / "most active" / "new".
      const { resolved } = effectiveOutcome(v.state.resolved, v.state.winner, m.pda ?? "");
      return { secondsLeft: v.state.secondsLeft, resolved, pool: v.state.x + v.state.y };
    }
    // §36 P1 — hide-resolved BEFORE the first live read (the rule
    // lives in lib/marketDiscovery.preLoadResolved, pure + tested).
    return {
      secondsLeft: Math.max(m.endsAt - Date.now() / 1000, 0),
      resolved: preLoadResolved(
        m,
        m.pda ? getLatchedWinner(m.pda) !== null : false,
        Date.now(),
      ),
      pool: m.seedUsdc * 1_000_000,
    };
  };

  // §34 — the numbers the discovery sort/filter need, per market.
  const info = useMemo(() => {
    const out: Record<string, MarketInfo> = {};
    for (const m of CURATED_MARKETS) {
      const s = stateOf(m);
      out[m.id] = { pool: s.pool, secondsLeft: s.secondsLeft, resolved: s.resolved };
    }
    // §36 P1 — the live round's info: the static round entry has
    // endsAt 0, so stateOf gives it 0s left (it would sort last and
    // never be findable by time). When a round is live, its real end
    // time and pool come from the Worker + the live view.
    if (round) {
      const v = views[ROUND_ID];
      out[ROUND_ID] = {
        pool: v ? v.state.x + v.state.y : (getMarket(ROUND_ID)?.seedUsdc ?? 20) * 1_000_000,
        secondsLeft: Math.max(round.endsAt - Date.now() / 1000, 0),
        resolved: v?.state.resolved ?? false,
      };
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [views, round?.pda]);

  // The category filter (fixed 2 Dec 2026 — Nozi's bug report): the filter
  // used to change only the list far below the strips, so tapping a chip
  // looked like nothing happened. The filtered list is defined FIRST and
  // drives the pool total, the strips AND the list, so a tap changes
  // everything on screen at once. The BTC round never appears in the
  // list — it lives in the Live strip only.
  // The static round entry — the live round's pda/endsAt come from the
  // Worker, and the entry is excluded from the feed list (Live strip
  // only). Defined here, before `filtered`, because the filter memo
  // below reads it.
  const roundMarket = getMarket(ROUND_ID) ?? null;
  // §36 P1 — rounds are searchable: when the query matches the live
  // round's question ("Will Bitcoin be UP or DOWN in the next 15
  // minutes?"), the round joins the feed as a real, tradable card
  // (live pda + end time from the Worker, so the card links to the
  // round page instead of showing "not on-chain yet"). With no query
  // the round stays out of the list, as before.
  const roundSearchMarket = useMemo(() => {
    if (!query.trim() || !round || !roundMarket) return null;
    if (!matchesQuery(roundMarket, query)) return null;
    return { ...roundMarket, pda: round.pda, endsAt: round.endsAt, marketId: round.marketId };
  }, [query, round, roundMarket]);

  // §34 — category + favourites + hide-resolved + search compose into
  // this ONE list (lib/marketDiscovery.ts); the sort below orders the
  // list itself, while the strips keep their own orderings.
  const filtered = useMemo(
    () =>
      filterMarkets(
        [
          ...CURATED_MARKETS.filter((m) => m.id !== ROUND_ID),
          ...(roundSearchMarket ? [roundSearchMarket] : []),
        ],
        {
          category: cat,
          favoritesOnly,
          favorites,
          hideResolved: settings.hideResolved,
          query,
          info,
        },
      ),
    [cat, favoritesOnly, favorites, settings.hideResolved, query, info, roundSearchMarket],
  );

  // §34 — the list order: Ending soon (least time left), Most active
  // (biggest pool — the on-chain proxy for attention), Newest
  // (creation order, reversed). Ties keep the curated order.
  const sortedList = useMemo(
    () => sortMarkets(filtered, sort, info),
    [filtered, sort, info],
  );

  const viewOf = (m: CuratedMarket) => views[m.id] ?? null;

  const poolTotal = useMemo(() => {
    // §20 finding #9e: the old sum only counted markets whose live view
    // had arrived, so during the ~15s refresh the total flashed "0 play
    // coins in pools". stateOf falls back to the seed pool, so the total
    // now shows the last-known value and never drops to 0.
    let sum = 0;
    for (const m of filtered) sum += stateOf(m).pool / 1_000_000;
    return sum;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, views]);
  const isLive = (m: CuratedMarket) => !!m.pda && !stateOf(m).resolved;

  // F5 — discovery strips, always inside the active filter (see above):
  // ending soon = least time left; most active = biggest pool (the closest
  // on-chain proxy for attention); new = created last (array order is
  // creation order — the seed script appends in creation order).
  const endingSoon = useMemo(
    () =>
      filtered
        .filter((m) => {
          const s = stateOf(m);
          return m.pda && !s.resolved && s.secondsLeft > 0 && s.secondsLeft <= 48 * 3600;
        })
        .sort((a, b) => stateOf(a).secondsLeft - stateOf(b).secondsLeft)
        .slice(0, 3),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filtered, views],
  );
  const mostActive = useMemo(
    () =>
      filtered
        .filter((m) => isLive(m))
        .sort((a, b) => stateOf(b).pool - stateOf(a).pool)
        .slice(0, 3),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filtered, views],
  );
  const newest = useMemo(
    () => [...filtered].reverse().filter((m) => isLive(m)).slice(0, 3),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filtered, views],
  );

  // §21 item 4 — Live strip: what is live RIGHT NOW, ending soonest
  // first. The BTC round (if one is running), the daily market, the
  // lightning market (while live), then the soonest-ending markets.
  // The countdowns tick with the 15s poll (views re-render each tick).
  const roundLive = roundMarket && round && round.endsAt * 1000 > Date.now();
  // §36 — the round just ended but the next one is not published yet:
  // keep a "Next round starting soon" placeholder card in the strip
  // instead of letting the round item vanish entirely with no
  // replacement. The window is one round length + margin: the cron
  // normally publishes the next round within ~2 minutes of the close,
  // so a placeholder older than that means the Worker/cron is down,
  // not that a round is imminent — and the strip must not promise a
  // round that is not coming. `nowTick` (1s clock) flips it within a
  // second of the close.
  const roundEndedRecently =
    round !== null
      ? round.endsAt > 0 &&
        nowTick / 1000 > round.endsAt &&
        nowTick / 1000 - round.endsAt < 20 * 60
      : history.length > 0 &&
        history[0].endsAt > 0 &&
        nowTick / 1000 > history[0].endsAt &&
        nowTick / 1000 - history[0].endsAt < 20 * 60;
  const showRoundPlaceholder =
    roundMarket !== null && !roundLive && roundEndedRecently;
  // §37 — the round card must be present from the FIRST paint while the
  // round is still being checked: before the first Worker fetch lands,
  // `round` and `history` are both empty, so neither the live card nor
  // the §36 "next round" placeholder renders and the strip opens with
  // no round card at all (the §36 click-test's dropped card on reload).
  // Show a checking placeholder — same card shape, skeleton price, no
  // fake number — until the Worker has answered at least once
  // (lastUpdated !== null). A failed first fetch keeps the placeholder
  // (the hook retries every 3s while no round is known); a successful
  // answer of "no round" hides it, and the §36 placeholder takes over
  // when a round has ended recently.
  const roundUnknown = !round && history.length === 0;
  const showRoundChecking =
    roundMarket !== null &&
    roundUnknown &&
    (roundLoading || roundLastUpdated === null);
  // §36 P1 — "Market of the day" rotates (lib/marketDiscovery
  // selectDailyMarket): one live Crypto market per local day, never an
  // expired one. The old code hardcoded btc-daily-61000, which ended
  // 2 Dec and kept showing as "today's" on 3 Dec.
  const daily = useMemo(() => {
    const resolvedIds = new Set(
      CURATED_MARKETS.filter((m) => info[m.id]?.resolved).map((m) => m.id),
    );
    return selectDailyMarket(CURATED_MARKETS, Date.now(), resolvedIds);
  }, [info]);
  const liveItems = useMemo(() => {
    const items: { m: CuratedMarket; label: string; endsAt?: number }[] = [];
    if (roundLive && roundMarket) {
      items.push({ m: roundMarket, label: "BTC 15-min round", endsAt: round?.endsAt });
    }
    if (daily && isLive(daily)) items.push({ m: daily, label: "Daily market" });
    const lightning = CURATED_MARKETS.find((m) => m.id === "demo-2plus2");
    if (lightning && isLive(lightning)) items.push({ m: lightning, label: "Lightning · 10 min" });
    for (const m of endingSoon) {
      if (!items.some((i) => i.m.id === m.id)) items.push({ m, label: "Ending soon" });
    }
    return items.slice(0, 6);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, views, roundLive, daily]);

  // §22 finding #4: when the round card is prepended to the strip (the
  // Worker answer arrives after first paint), the browser keeps the
  // scroll offset — the round card sits off-screen left and the daily
  // card is first visible. Reset to the left whenever the first card
  // changes, so the live round is always visible on load.
  const stripRef = useRef<HTMLDivElement | null>(null);
  const firstLiveId = liveItems[0]?.m.id;
  useEffect(() => {
    stripRef.current?.scrollTo({ left: 0 });
  }, [firstLiveId, showRoundPlaceholder]);

  // "Your picks" slip (§21 ADAPT #14): what the user's positions are
  // WORTH, from the same definition /positions uses
  // (lib/positionValue.ts) — the GROSS mark-to-market, never the net
  // sell value. A slip, not a parlay: no combined odds, no multi-market
  // payout. §24: an ended pick freezes on its last live value (same bug
  // as /positions — an expired market makes quoteSwap throw, so the total
  // read 0.0 right after a round closed). The frozen value is shared
  // with /positions through lib/frozenValues.
  // §26 — the slip and /positions used to disagree (19.4 vs 15.5) because
  // the slip showed the NET sell value while /positions showed the GROSS
  // when its quote failed. Both now show the gross as the pick's value;
  // the net appears only as a secondary "selling now would pay" figure.
  // An ended pick STAYS in the slip with its frozen value until it is
  // resolved and claimed — it used to vanish for a poll cycle when the
  // next round published before the Worker's history caught up (fixed
  // in lib/useBtcRound.ts, which now remembers seen rounds).
  const [frozenPicks, setFrozenPicks] = useState<FrozenMap>(() => loadFrozen());
  const pickRows = useMemo(() => {
    const rows: { id: string; pda: string; yes: number; no: number; gross: number | null; net: number | null; ended: boolean; frozen: boolean; resolved: boolean; won: number; endsAt: number; closeGross: number | null }[] = [];
    // §25: frozen values are keyed by MARKET PDA (lib/frozenValues) —
    // a round pick's row id changes on rollover ("btc-updown-15m" →
    // "btc-updown-15m#N"), the PDA does not. The §24 version keyed by
    // id and lost the freeze exactly when the next round started.
    const pdaById = new Map(livePdas.map((x) => [x.id, x.pda.toBase58()]));
    for (const [id, p] of Object.entries(picks)) {
      const m = getMarket(id.split("#")[0]);
      if (!m) continue;
      const v = views[id];
      // §25: the PDA (not the row id) keys the frozen map — the row id
      // flips at rollover, the PDA does not. The resolved latch
      // (lib/resolvedLatch) is keyed by PDA for the same reason.
      const pda = pdaById.get(id) ?? "";
      // Ended is decided by TIME, not only by the view (a stale view
      // can keep an ended market looking live for a whole poll cycle).
      // §28: the 1s clock (nowTick) is a dep, so "ended" flips within
      // 1s of the close even when every poll is failing.
      const isRoundPick = id.startsWith("btc-updown-15m");
      const endsAt = isRoundPick
        ? (id.includes("#")
            ? (history.find((r) => r.round === Number(id.split("#")[1]))?.endsAt ?? 0)
            : (round?.endsAt ?? 0))
        : (m.endsAt ?? 0);
      // §31 — the outcome comes from effectiveOutcome
      // (lib/resolvedLatch), never from the view alone: a live resolved
      // view wins; otherwise the latch stands in for a missing / stale /
      // regressed view (round 17 flipped resolved → awaiting → resolved
      // within a minute on /positions; the slip shares the view path).
      const { resolved, winner } = effectiveOutcome(
        v?.state.resolved ?? false,
        v?.state.winner ?? null,
        pda,
      );
      const won = resolved && winner ? (winner === "yes" ? p.yes : p.no) : 0;
      const ended = !resolved && ((v?.state.expired ?? false) || (endsAt > 0 && nowTick / 1000 > endsAt));
      // §26 — gross is the pick's value; net is only the sell quote.
      let gross: number | null = null;
      let net: number | null = null;
      let frozen = false;
      // §28 — the TRUE close value: the gross from a view read AFTER
      // the close. After the close the reserves cannot move, so any
      // post-close read of an unresolved market IS the value when
      // trading ended. A pre-close read is never used here: it can
      // miss trades that land between the read and the close.
      const closeGross: number | null =
        ended && !resolved && v && viewsAt > endsAt * 1000
          ? grossValue(p.yes, p.no, v.yesPct / 100)
          : null;
      const entry = pda ? frozenPicks[pda] : undefined;
      if (resolved) {
        // Resolved: the pick is worth exactly its winnings (0 if lost).
        gross = won;
      } else if (closeGross !== null) {
        // Post-close read wins over any frozen entry: it is the most
        // accurate close value, and the recorder persists it (§28).
        gross = closeGross;
      } else if (v && !ended) {
        gross = grossValue(p.yes, p.no, v.yesPct / 100);
        net = netSellValue(v.account, p.yes, p.no);
      } else if (ended && entry) {
        gross = entry.value;
        frozen = true;
      }
      rows.push({ id, pda, yes: p.yes, no: p.no, gross, net, ended, frozen, resolved, won, endsAt, closeGross });
    }
    return rows;
  }, [picks, views, viewsAt, frozenPicks, round, history, livePdas, nowTick]);
  // Record the live gross value of every live pick so an ended pick can
  // freeze on it. §25: keyed by PDA (see above) — the gross is only
  // computed from a real view, so recording is already view-gated.
  // §26: one shared recorder (lib/frozenValues.recordFrozenValue), the
  // same one /positions uses — and the recorded value is the GROSS,
  // because the net sell value collapses near expiry as liquidity
  // decays (round 9: net 15.5 → 12.8 → 4.2 while gross stayed 19.7).
  // §28 — (c) FRESHNESS: a non-null view is not a fresh view. The
  // view in state is whatever the last SUCCESSFUL poll returned —
  // during a public RPC 429 storm that can be minutes old and can
  // pre-date the user's own trades (round 12: this page froze 18.4
  // from a 50% view read at 08:13:47, before the buys that moved the
  // price to 29%). Recording now requires the view to have been read
  // within VIEW_FRESH_MS. (d) CLOSE SELF-HEAL: for an ended pick, a
  // view read AFTER the close is the true close value — record it
  // when the stored entry is missing or not close-fresh. (e) The
  // shared map is re-read and merged on every run, so a newer value
  // written by /positions reaches this page without a reload.
  useEffect(() => {
    const viewFresh = viewsAt > 0 && Date.now() - viewsAt <= VIEW_FRESH_MS;
    for (const r of pickRows) {
      if (r.resolved || !r.pda) continue;
      if (!r.ended && r.gross !== null && viewFresh) {
        recordFrozenValue(r.pda, r.gross, viewsAt);
      } else if (r.ended && r.closeGross !== null && r.endsAt > 0) {
        // Self-heal the close value (see (d) above).
        recordCloseValue(r.pda, r.closeGross, r.endsAt, viewsAt);
      }
    }
    // §28 (e) — merge the disk map (see above); mergeFrozen returns
    // the same reference when nothing differs, so this never loops.
    setFrozenPicks((prev) => mergeFrozen(prev, loadFrozen()));
    // §27 — remember whether this page is waiting on a round
    // resolution, so the poll retries fast while it waits (see the
    // ref declared above the picks state). Runs every second now
    // (nowTick in the pickRows memo), so the predicate flips promptly
    // at the close even when every poll is failing.
    awaitingResolutionRef.current = pickRows.some((r) => r.ended && !r.resolved);
  }, [pickRows]);

  // §31 — latch every resolved view (lib/resolvedLatch.ts): once a
  // market's on-chain account says resolved, this browser never shows
  // it as "awaiting resolution" again — not after a slow/stale poll,
  // not after the row id flips at rollover, not after a reload.
  useEffect(() => {
    for (const v of Object.values(views)) {
      if (v && v.state.resolved && v.state.winner) {
        recordResolved(v.pda.toBase58(), v.state.winner);
      }
    }
  }, [views]);
  const picksTotal = useMemo(
    () => pickRows.reduce((s, r) => s + (r.gross ?? 0), 0),
    [pickRows],
  );
  // §27 — the slip total mixes two kinds of number, and the footer
  // must say which is which: an ended-but-unresolved pick contributes
  // its FROZEN value ("value when trading stopped"), a resolved pick
  // contributes its PAYOUT ("you won X"). Round 11 showed the total as
  // 16.9 (the YES payout) under the frozen-value label — the number and
  // the label disagreed. The footer below names each kind that is
  // present, so a payout is never shown under a frozen-value label.
  const picksHasEnded = useMemo(() => pickRows.some((r) => r.ended), [pickRows]);
  const picksHasResolved = useMemo(() => pickRows.some((r) => r.resolved), [pickRows]);
  // §36 P1 — a pick whose price has not been read yet has gross null,
  // and the total used to sum it as 0 — the slip read "Worth now:
  // about 0.0 coins" while prices loaded. A missing price is a
  // loading state, never a 0.0 value.
  const picksValuePending = useMemo(() => pickRows.some((r) => r.gross === null), [pickRows]);
  const picksNetTotal = useMemo(
    () => pickRows.reduce((s, r) => s + (r.net ?? 0), 0),
    [pickRows],
  );
  const picksHasLiveNet = pickRows.some((r) => r.net !== null);

  // F7 — featured: today's daily crypto market (rotating, §36 P1 — see
  // `daily` above) + the 10-minute lightning demo.
  const lightning = CURATED_MARKETS.find((m) => m.id === "demo-2plus2") ?? null;

  return (
    <main>
      <section className="hero">
        <Logo size={54} />
        <h1>
          Will it happen? <span className="grad-text">Yes or No.</span>
        </h1>
        <p>
          Pick a side. If you are right, each share pays 1 coin. The price is
          the crowd&apos;s chance — it moves every time someone trades.
        </p>
        <p>
          <strong>
            Playing in seconds — no sign-up, no wallet to install, no real
            money.
          </strong>{" "}
          Your play wallet is made in your browser and starts with 1,000 free
          coins.
        </p>
        <p>
          <a className="hero-cta" href="#markets">
            Browse the markets ↓
          </a>
        </p>
      </section>

      <section className="card">
        <h2>Your play wallet</h2>
        {/* Address + live balances always shown, even when the faucet
            refuses — the calm note + countdown live in WalletBox. */}
        <WalletBox wallet={wallet} />
        <p className="small">
          <button className="chip" onClick={() => void onRefreshBalance()}>
            Refresh balance
          </button>{" "}
          <Link href="/positions" className="chip" style={{ display: "inline-block", textDecoration: "none" }}>
            My positions →
          </Link>{" "}
          {refreshedAt !== null && <span>✓ Balance updated just now</span>}
        </p>
      </section>

      {picksLoaded && pickRows.length > 0 && (
        <section className="card">
          <h2>Your picks</h2>
          <p className="small" style={{ marginTop: 0 }}>
            What you&apos;re holding right now — each pick is its own market,
            nothing is combined.
          </p>
          {pickRows.map((r) => {
            const m = getMarket(r.id.split("#")[0]);
            if (!m) return null;
            const roundSuffix = r.id.includes("#")
              ? ` · round #${r.id.split("#")[1]}`
              : "";
            return (
              <div key={r.id} className="picks-row">
                <Link href={`/market/${m.id}`}>
                  {m.question}
                  {roundSuffix}
                </Link>
                <span className="picks-val">
                  {r.yes > 0 ? `${r.yes.toFixed(1)} YES` : ""}
                  {r.yes > 0 && r.no > 0 ? " · " : ""}
                  {r.no > 0 ? `${r.no.toFixed(1)} NO` : ""}
                  {r.gross !== null ? ` · ~${r.gross.toFixed(1)} coins` : ""}
                  {r.resolved ? (r.won > 0 ? " · you won" : " · lost") : r.ended ? " · ended — awaiting resolution" : ""}
                </span>
              </div>
            );
          })}
          <p className="small" style={{ marginTop: 8 }}>
            {picksValuePending ? (
              <>Reading the latest prices…</>
            ) : picksHasEnded || picksHasResolved ? (
              <>
                Value now: <strong>about {picksTotal.toFixed(1)} coins</strong>{" "}
                {picksHasResolved && picksHasEnded ? (
                  <>
                    (resolved picks show what they pay — claim them on My
                    positions; ended picks show their value when trading
                    stopped){" "}
                  </>
                ) : picksHasResolved ? (
                  <>
                    (resolved picks show what they pay — claim them on My
                    positions){" "}
                  </>
                ) : (
                  <>(ended picks show their value when trading stopped) </>
                )}
              </>
            ) : (
              <>
                Worth now: <strong>about {picksTotal.toFixed(1)} coins</strong>{" "}
                {picksHasLiveNet && (
                  <>
                    {/* §29 — the sell figure falls as the close
                        approaches (liquidity decay, verified round 14:
                        14.6 → 11.0 at a steady 44%) — say so where the
                        number is shown, so it is never read as money
                        lost. */}
                    (selling everything now would pay about {picksNetTotal.toFixed(1)} — that sell price falls as the close approaches){" "}
                  </>
                )}
              </>
            )}
            <Link href="/positions">Manage on My positions →</Link>
          </p>
        </section>
      )}

      {(liveItems.length > 0 || showRoundPlaceholder || showRoundChecking) && (
        <section>
          <h2 style={{ margin: "24px 0 0" }}>
            <span className="live-dot" aria-hidden="true" />
            Live now
          </h2>
          <p className="small" style={{ marginTop: 0 }}>
            {showRoundPlaceholder && liveItems.length === 0 ? (
              <>
                The last round just ended — the next one starts in a
                moment.
              </>
            ) : (
              <>
                Trading right now — ending soonest first. Prices update
                every 15 seconds.
              </>
            )}
          </p>
          <div className="strip-row" ref={stripRef}>
            {/* §36 — placeholder while the next round is being
                created: the round item must not vanish with no
                replacement when a round ends. Same card shape as a
                live round, no fake price — it links to the round
                page, which shows the last round's result. */}
            {showRoundPlaceholder && roundMarket && (
              <Link className="live-card" href={`/market/${ROUND_ID}`}>
                <span className="live-top">
                  <MarketImage market={roundMarket} size={44} />
                  <span className="live-q">{roundMarket.question}</span>
                </span>
                <span className="live-meta">
                  <span>
                    <span className="live-dot" aria-hidden="true" />
                    BTC 15-min round
                  </span>
                  <span className="count-chip">Next round starting soon</span>
                </span>
              </Link>
            )}
            {/* §37 — placeholder while the round is still being checked:
                the Worker has not answered yet, so the strip must not
                open with no round card at all. Same card shape, a
                skeleton where the price will be, no fake number — it
                links to the round page. Replaced by the live card (or
                the §36 placeholder) as soon as the Worker answers. */}
            {showRoundChecking && roundMarket && (
              <Link className="live-card" href={`/market/${ROUND_ID}`}>
                <span className="live-top">
                  <MarketImage market={roundMarket} size={44} />
                  <span className="live-q">{roundMarket.question}</span>
                  <span className="skeleton" style={{ minWidth: 48 }}>
                    &nbsp;
                  </span>
                </span>
                <span className="live-meta">
                  <span>
                    <span className="live-dot" aria-hidden="true" />
                    BTC 15-min round
                  </span>
                  <span className="count-chip">Checking the latest round…</span>
                </span>
              </Link>
            )}
            {liveItems.map((it) => (
              <LiveCard
                key={it.m.id}
                m={it.m}
                v={viewOf(it.m)}
                label={it.label}
                endsAt={it.endsAt}
              />
            ))}
          </div>
        </section>
      )}

      {daily && isLive(daily) && (
        <section>
          <h2 style={{ margin: "24px 0 0" }}>Today&apos;s daily market</h2>
          <p className="small" style={{ marginTop: 0 }}>
            A new crypto market every day — same shape, fresh level. This one
            ends {formatLocalDateTime(daily.endsAt)} in your local time.
          </p>
          <MarketOfTheDay m={daily} v={viewOf(daily)} />
        </section>
      )}

      {lightning && (
        <section>
          <h2 style={{ margin: "24px 0 0" }}>Lightning market — practice in 10 minutes</h2>
          <p className="small" style={{ marginTop: 0 }}>
            A whole market in 10 minutes: trade, finish, claim. This one has
            ended — YES won — and winners can still claim.
          </p>
          <MarketCard
            m={lightning}
            v={viewOf(lightning)}
            fav={isFavorite(lightning.id)}
            onToggleFav={() => toggleFavorite(lightning.id)}
          />
        </section>
      )}

      <section id="markets">
        <h2 style={{ margin: "24px 0 4px" }}>Markets</h2>
        <p className="small" style={{ marginTop: 0 }}>
          {query.trim() !== "" || favoritesOnly ? (
            <>
              {filtered.length} matching market{filtered.length === 1 ? "" : "s"} ·{" "}
              {poolTotal.toFixed(0)} play coins in pools
            </>
          ) : cat === "All" ? (
            <>
              {liveCount} live · {poolTotal.toFixed(0)} play coins in pools ·
              prices update every 15 seconds
            </>
          ) : (
            <>
              {filtered.length} {cat} market{filtered.length === 1 ? "" : "s"} ·{" "}
              {poolTotal.toFixed(0)} play coins in pools
            </>
          )}
        </p>
        <FreshnessLine
          lastUpdated={lastUpdated}
          status={pollStatus}
          refreshing={pollRefreshing}
          onRetry={() => void pollRefresh()}
        />

        {/* §34 — discovery: live search + sort + favourites. All four
            (search, sort, favourites, category) filter the same list,
            so they compose: search within favourites, sorted by pool,
            in one category — all at once. */}
        <div className="discovery-row">
          <input
            type="search"
            className="text-input discovery-search"
            placeholder="Search markets…"
            aria-label="Search markets"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query !== "" && (
            <button type="button" className="chip" onClick={() => setQuery("")}>
              Clear
            </button>
          )}
          <label className="small sort-label">
            Sort by{" "}
            <select
              className="sort-select"
              value={sort}
              onChange={(e) => setSort(e.target.value as SortKey)}
              aria-label="Sort markets"
            >
              <option value="ending">Ending soon</option>
              <option value="active">Most active</option>
              <option value="newest">Newest</option>
            </select>
          </label>
        </div>

        {/* ADAPT #13: all six categories stay, but the row scrolls
            horizontally on a phone instead of wrapping into two rows. */}
        <div className="chips-scroll" role="group" aria-label="Filter by category">
          {(["All", ...CATEGORIES] as CategoryFilter[]).map((c) => (
            <button
              key={c}
              className={`chip${cat === c ? " on" : ""}`}
              onClick={() => setCat(c)}
            >
              {c}
            </button>
          ))}
          <button
            type="button"
            className={`chip${favoritesOnly ? " on" : ""}`}
            aria-pressed={favoritesOnly}
            onClick={() => setFavoritesOnly((f) => !f)}
            title="Show only markets you starred"
          >
            ★ Favorites{favorites.length > 0 ? ` (${favorites.length})` : ""}
          </button>
        </div>

        {endingSoon.length > 0 && (
          <div className="strip">
            <h3>Ending soon</h3>
            <div className="strip-row">
              {endingSoon.map((m) => (
                <MiniCard key={m.id} m={m} v={viewOf(m)} />
              ))}
            </div>
          </div>
        )}
        {mostActive.length > 0 && (
          <div className="strip">
            <h3>Most active</h3>
            <p className="small" style={{ margin: "0 0 4px" }}>
              Largest pools — where the most coins are sitting.
            </p>
            <div className="strip-row">
              {mostActive.map((m) => (
                <MiniCard key={m.id} m={m} v={viewOf(m)} />
              ))}
            </div>
          </div>
        )}
        {newest.length > 0 && (
          <div className="strip">
            <h3>New</h3>
            <div className="strip-row">
              {newest.map((m) => (
                <MiniCard key={m.id} m={m} v={viewOf(m)} />
              ))}
            </div>
          </div>
        )}

        {loading && liveCount > 0 && <p>Loading live prices…</p>}
        {!loading && filtered.length === 0 && (
          <section className="card">
            {query.trim() !== "" ? (
              <>
                <h2>No markets match “{query.trim()}”</h2>
                <p>
                  Try a different word, or clear the search to browse
                  everything.
                </p>
                <p>
                  <button className="chip on" onClick={() => setQuery("")}>
                    Clear search
                  </button>
                </p>
              </>
            ) : favoritesOnly ? (
              <>
                <h2>No favorites yet</h2>
                <p>
                  Tap the star on any market card to save it here — your
                  favorites stay on this device.
                </p>
                <p>
                  <button className="chip on" onClick={() => setFavoritesOnly(false)}>
                    Show all markets
                  </button>
                </p>
              </>
            ) : (
              <>
                <h2>No markets in {cat} yet</h2>
                <p>
                  Nothing in this category right now — new markets are added
                  regularly. Try another category, or browse everything.
                </p>
                <p>
                  <button className="chip on" onClick={() => setCat("All")}>
                    Show all markets
                  </button>
                </p>
              </>
            )}
          </section>
        )}
        {sortedList.map((m) => (
          <MarketCard
            key={m.id}
            m={m}
            v={viewOf(m)}
            fav={isFavorite(m.id)}
            onToggleFav={() => toggleFavorite(m.id)}
          />
        ))}
      </section>

      <section className="card">
        <h2>Why YesNo is different</h2>
        <ol className="steps">
          <li>
            <strong>Playing in seconds.</strong> No sign-up, no wallet to
            install, no real money. Your play wallet is made in your browser
            with 1,000 free coins. Other prediction markets ask for an
            account, a wallet, sometimes ID — and real money.
          </li>
          <li>
            <strong>A price is always there.</strong> YesNo prices come from
            an automated market maker, not an order book — so you never wait
            for someone to take the other side. The price is always available
            and moves with the crowd.
          </li>
          <li>
            <strong>Markets about everyday life, everywhere.</strong> Sports,
            crypto, tech and the economy — questions the global platforms
            don&apos;t ask, about things ordinary people actually follow.
          </li>
          <li>
            <strong>Lightning markets and a daily market.</strong> A whole
            market — trade, finish, claim — in 10 minutes, or a fresh crypto
            market every day at 12:00 UTC. No waiting weeks to see how it ends.
          </li>
        </ol>
        <p className="small">
          <Link href="/about">More about how YesNo works →</Link>
        </p>
      </section>

      <section className="card" id="how-it-works">
        <h2>How it works</h2>
        <ol className="steps">
          <li>
            <strong>You get 1,000 play coins, free.</strong> No account, no
            wallet to install.
          </li>
          <li>
            <strong>Tap YES or NO.</strong> The price is the chance: 60% means
            the crowd thinks it is 60% likely.
          </li>
          <li>
            <strong>If you are right, each share pays 1 coin.</strong> Buy at
            50% and win, and 10 coins turn into about 17 — the rest goes to
            the 2% fee and to the price moving as you buy.
          </li>
        </ol>
        <p className="small">
          Prices come from the pm-AMM engine on Solana devnet — the same
          pricing idea from Paradigm&apos;s pm-AMM paper, running as a real
          on-chain program. <Link href="/about">Why this engine? →</Link>
        </p>
      </section>
    </main>
  );
}
