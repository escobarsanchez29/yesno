"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { PublicKey } from "@solana/web3.js";
import type { SwapDirection } from "@pm-amm/sdk";
import { useActiveWallet } from "../../lib/useActiveWallet";
import { useSettings } from "../../lib/settings";
import {
  loadTradeLog,
  mergeActivity,
  recordTrade,
  type ActivityEntry,
  type OnChainSig,
} from "../../lib/tradeLog";
import {
  ACTIVITY_SIGS_TIMEOUT_MS,
  ACTIVITY_TX_CONCURRENCY,
  ACTIVITY_TX_TIMEOUT_MS,
  activitySectionState,
  mergeOnchainSigLists,
  nextActivityRetryDelay,
  unknownSigs,
  withTimeout,
} from "../../lib/activityFetch";
import { formatLocalDateTime } from "../../lib/formatLocal";
import { getBalances } from "../../lib/burner";
import { WalletBox } from "../../lib/WalletBox";
import { catClass } from "../../lib/categoryStyle";
import { CURATED_MARKETS, getMarket } from "../../lib/markets";
import { EXPLORER_TX } from "../../lib/constants";
import { minOutput, quoteSwap } from "../../lib/pm-amm-helpers";
import { grossValue, netSellValue, resolvedYesPct } from "../../lib/positionValue";
import {
  fetchAllPositions,
  fetchMarketViews,
  fetchPosition,
  fmtPct,
  getConnection,
  type MarketView,
} from "../../lib/solana";
import { friendlyErrorMessage } from "../../lib/friendlyError";
import { claimLanded, claimWithRetries } from "../../lib/claimRetry";
import { useBtcRound } from "../../lib/useBtcRound";
import { TICK_ATTEMPT_TIMEOUT_MS, usePolling } from "../../lib/usePolling";
import { useNow } from "../../lib/useNow";
import { FreshnessLine } from "../../lib/FreshnessLine";
import {
  VIEW_FRESH_MS,
  isCloseFresh,
  loadFrozen,
  mergeFrozen,
  recordCloseValue,
  recordFrozenValue,
  type FrozenMap,
} from "../../lib/frozenValues";
import {
  effectiveOutcome,
  recordResolved,
} from "../../lib/resolvedLatch";
import { useSeqGuard } from "../../lib/useSeqGuard";

const POLL_MS = 15_000;

type Notice = { kind: "ok" | "err" | "busy"; text: string; sigs?: string[] };

interface Row {
  id: string;
  pda: PublicKey;
  yes: number;
  no: number;
  view: MarketView | null;
  /**
   * What the shares are worth right now, in play coins — or null when
   * the market has ended, no frozen value was recorded, and no live
   * view has arrived yet (§25): showing a number then would mean
   * inventing one from the 50% seed price. The row renders an honest
   * "reading the final value…" instead.
   */
  valueNow: number | null;
  /**
   * What selling everything would REALLY pay right now (net of the 2%
   * fee + the price move from selling), or null when it cannot be
   * quoted (no live view / market ended). §20 finding #9b: the old
   * "worth ~10.4" was the gross mark-to-market while the Sell button
   * quoted 9.60 net — the two numbers looked contradictory.
   */
  netValue: number | null;
  /** True when the value shown is the frozen value from the last live
   * tick (§24) — the market has ended and the value must not move. */
  frozen: boolean;
  /** Gross from a POST-CLOSE fresh read (§28): after the close the
   * reserves cannot move, so the gross from any post-close read of an
   * unresolved market IS the value when trading ended. Null when no
   * such read exists yet. This is what repairs a freeze recorded from
   * a stale pre-close view, and what the row shows instead of a stale
   * frozen entry. */
  closeGross: number | null;
  /** Which label the frozen value deserves (§28): "close" when the
   * shown value is the true close value (a post-close read, or an
   * entry recorded within 60s of the close), "stale" when the only
   * frozen entry was recorded long before the close — the row then
   * says "Last live value before trading ended" instead of implying
   * it is the close value. Null when the row is not ended/frozen. */
  frozenLabel: "close" | "stale" | null;
  /** Unix ms when the frozen value was recorded (null when not frozen)
   * — used to say honestly when the last live tick was well before the
   * close (§25: the label "value when trading ended" is only accurate
   * if the last tick was near the close). */
  frozenAt: number | null;
  /** Unix seconds when trading ends (0 when unknown). */
  endsAt: number;
  status: "live" | "ended" | "won" | "lost";
  winningBalance: number;
  /** The row's winner when resolved (from the latched on-chain
   * outcome), or null while unresolved (§32 — drives the final
   * price label, so a resolved row never shows the new round's
   * live price after a reload). */
  winner: "yes" | "no" | null;
}

/** Positions-read state (§20 finding #1): the page must never show
 * "You haven't traded yet" when the positions were never actually read
 * (first poll before the wallet was known, or a failed RPC read whose
 * error was silently swallowed). The empty state is only honest after
 * a SUCCESSFUL read with this wallet returns nothing. */
type PosState = "pending" | "loaded" | "error";

export default function PositionsPage() {
  const wallet = useActiveWallet();
  // §34 — settings: the slippage guard applies to Sell here too.
  const { settings } = useSettings();
  const { client, publicKey, balances, refreshExpecting, connection } = wallet;
  const [views, setViews] = useState<Record<string, MarketView | null>>({});
  // §28 — WHEN the views in state were last read successfully (ms).
  // A view held in state can be minutes old (last good poll before a
  // public RPC 429 storm) and can pre-date the user's own trades — a
  // non-null view is not proof of a fresh price (round 12: a 50% view
  // from 08:13:47 froze 18.4 while the live price was already 29%).
  // The freeze recorder only trusts views read within VIEW_FRESH_MS,
  // and the close self-heal only trusts views read AFTER the close.
  const [viewsAt, setViewsAt] = useState(0);
  // §28 — 1-second clock: the rows memo decides "ended" by TIME, but
  // a useMemo only recomputes when its deps change — with failing
  // polls nothing changed, so a row could keep saying "Still running"
  // minutes after the close (the §24 bug class, in the failure path).
  // The tick makes ended-by-time flip within 1s of the close even
  // when every poll is failing, and keeps the §27 awaiting predicate
  // current for the same reason.
  const nowTick = useNow();
  // §31 — sequence guard for the views load (lib/useSeqGuard): a focus
  // refresh can start a second tick while one is in flight.
  const seqGuard = useSeqGuard();
  const [positions, setPositions] = useState<Record<string, { yes: number; no: number }>>({});
  const [posState, setPosState] = useState<PosState>("pending");
  const [posError, setPosError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const { round, history } = useBtcRound();
  // §24 — frozen values: while a market is live, remember the last
  // computable display value (net sell value, else gross value); once
  // trading has ended, the row shows that frozen value instead of
  // recomputing from whatever the latest view read says (a failed read
  // fell back to the 50% seed price, an expired market made the quote
  // throw so the value read 0.0 — the value swung 8.6 → 0.0 → 11.0
  // after round 5 closed with no trades at all).
  const [frozen, setFrozen] = useState<FrozenMap>(() => loadFrozen());
  const liveMarkets = useMemo(() => {
    const list = CURATED_MARKETS.filter((m) => m.pda).map((m) => ({
      id: m.id,
      pda: new PublicKey(m.pda as string),
    }));
    // §21 item 5: the live BTC round is a real market — a position in
    // it must show (and be sellable/claimable) here like any other.
    if (round) list.push({ id: "btc-updown-15m", pda: new PublicKey(round.pda) });
    // Older rounds get distinct ids (btc-updown-15m#N) so their views
    // and positions never collide with the current round's. Without
    // this, a position in round N would vanish from this page the
    // moment round N+1 starts — and its winnings would be unclaimable
    // from the UI.
    const seen = new Set(list.map((x) => x.pda.toBase58()));
    for (const r of history) {
      if (r.round === round?.round || seen.has(r.pda)) continue;
      seen.add(r.pda);
      list.push({ id: `btc-updown-15m#${r.round}`, pda: new PublicKey(r.pda) });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round?.pda, history]);

  /**
   * The positions read, on its own — NOT bundled behind the market-views
   * read. §20 finding #1 (critical): the old load() fetched the views
   * first and the positions second, inside one callback whose first
   * tick ran before the wallet was known (publicKey null → positions
   * skipped, empty state shown at once), and a failing positions read
   * was silently swallowed (catch {}) while the poll reported "live".
   * The page could then sit on "You haven't traded yet" for minutes
   * after a real trade. Now the positions read has its own state, its
   * own error, and fires the moment the wallet is known.
   */
  // §39 — sequence guard for this read alone (same class as §31):
  // the wallet effect, the detached poll call and Try again can all
  // fire a positions read at once; only the newest one's answer may
  // land, or a slow pre-trade read could overwrite a fast
  // post-trade one.
  const posSeqRef = useRef(0);
  const loadPositions = useCallback(async () => {
    if (!publicKey) return;
    const seq = ++posSeqRef.current;
    try {
      // §39 — the read races its own ceiling: a hung
      // getMultipleAccountsInfo used to leave this promise pending
      // forever (and, while the read rode inside the poll tick,
      // veto the whole tick — the §38 veto pattern: the §38
      // click-test's /positions stamp froze ~5 min, 00:10:03 →
      // 00:15:04, even though the market reads were succeeding).
      const pos = await withTimeout(
        fetchAllPositions(publicKey, liveMarkets),
        TICK_ATTEMPT_TIMEOUT_MS,
        "positions",
      );
      if (seq !== posSeqRef.current) return;
      const pnext: Record<string, { yes: number; no: number }> = {};
      pos.forEach((p) => (pnext[p.id] = { yes: p.yes, no: p.no }));
      setPositions(pnext);
      setPosError(null);
      setPosState("loaded");
    } catch (e) {
      if (seq !== posSeqRef.current) return;
      // A failed positions read is NOT "no positions" — say so, and
      // offer a retry, instead of showing the empty state.
      console.warn("positions read failed", e);
      // §40 — never surface the raw error (the §39 click-test showed
      // "failed to get info about account …: TypeError: Failed to
      // fetch" inside this card): one short plain sentence only.
      setPosError(friendlyErrorMessage(e));
      // §39 — a failed REFRESH must never wipe rows already loaded:
      // the §38 click-test showed a failed background refresh
      // replacing the whole positions list with "Couldn't load your
      // positions" (and all Activity entries with "Loading
      // activity…") even though the shares were safe on-chain and
      // the entries returned on their own ~40s later. Only a read
      // that never succeeded goes to the error card; a refresh
      // failure keeps the last good rows on screen and the error is
      // a small note below (see the render).
      setPosState((prev) => (prev === "loaded" ? "loaded" : "error"));
    }
  }, [liveMarkets, publicKey]);

  // Fire the positions read the moment the wallet is known — never wait
  // for the next 15s poll tick to show a trade that already happened.
  useEffect(() => {
    if (publicKey) void loadPositions();
  }, [publicKey, loadPositions]);

  // Realtime: same honest polling as the other pages (lib/usePolling).
  // load throws when the markets could not be read; a failed positions
  // read is non-fatal (it has its own state above) and retried on the
  // next poll.
  // §39 — the positions read rides OUTSIDE the market tick (the same
  // veto class §38 fixed on the round page): the old `await
  // loadPositions()` inside this load let one slow/hung positions
  // read veto the whole tick, so the stamp froze even though the
  // market read had succeeded — the §38 click-test's ~5 min
  // /positions stamp freeze (00:10:03 → 00:15:04). The market read
  // alone decides the tick, exactly like home's `void loadPicks()`;
  // the positions land whenever their own read answers (own 20s
  // ceiling, stale answers dropped by the sequence guard in
  // loadPositions), and the next poll retries them.
  // §27 — whether this page is waiting on a round resolution (an ended
  // row whose on-chain outcome is not confirmed yet). Kept in a ref
  // because usePolling is called before `rows` is computed below; the
  // record-frozen effect further down keeps it current.
  const awaitingResolutionRef = useRef(false);
  const load = useCallback(async () => {
    if (liveMarkets.length === 0) return;
    // §31 — sequence guard (lib/useSeqGuard): a focus refresh can start
    // a second tick while one is in flight, and the older tick's slow
    // response must never overwrite the newer tick's fresher view —
    // round 17 flipped resolved → awaiting → resolved within a minute.
    const seq = seqGuard.begin();
    const res = await fetchMarketViews(liveMarkets.map((x) => x.pda));
    if (!seqGuard.isCurrent(seq)) return;
    const next: Record<string, MarketView | null> = {};
    liveMarkets.forEach((x, i) => (next[x.id] = res[i]));
    // §28 — stamp the read: only views this fresh may be frozen.
    setViewsAt(Date.now());
    setViews(next);
    // §39 — detached (see the comment above `load`): the positions
    // read must never veto the market tick.
    if (publicKey) void loadPositions();
  }, [liveMarkets, publicKey, loadPositions, seqGuard]);
  const {
    lastUpdated,
    status: pollStatus,
    refreshing: pollRefreshing,
    refresh: pollRefresh,
  } = usePolling(load, POLL_MS, {
    // §27 — while a row on this page is ended but its on-chain
    // resolution is not confirmed yet, retry failed polls in 3s
    // (see lib/usePolling.ts): round 11 resolved on-chain 08:00:29
    // WITA, home showed it at 08:00:36, but this page still showed
    // "awaiting resolution" at 08:00:46 because its poll had failed
    // (public RPC 429) and backed off to 60s+.
    fastRetryWhileAwaiting: () => awaitingResolutionRef.current,
  });

  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    for (const m of liveMarkets) {
      const pos = positions[m.id];
      if (!pos || (pos.yes <= 0 && pos.no <= 0)) continue;
      const v = views[m.id] ?? null;
      // History-round ids are "btc-updown-15m#N" — the display market
      // is the base round entry (same question, same category).
      const curated = getMarket(m.id.split("#")[0]);
      const price = v ? v.yesPct / 100 : (curated?.seedPriceBps ?? 5000) / 10000;
      // §31 — the outcome comes from effectiveOutcome
      // (lib/resolvedLatch), never from the view alone: a live resolved
      // view wins; otherwise the latch stands in for a missing / stale /
      // regressed view. Round 17 showed resolved at 09:44:20, then
      // "awaiting resolution" at ~09:45, then resolved again at 09:45:42
      // — a resolved market must never flip back to awaiting.
      const { resolved, winner } = effectiveOutcome(
        v?.state.resolved ?? false,
        v?.state.winner ?? null,
        m.pda.toBase58(),
      );
      const winningBalance =
        resolved && winner ? (winner === "yes" ? pos.yes : pos.no) : 0;
      // §24: "ended" is decided by TIME, not only by the view — a stale
      // or failed view read must not keep an ended market looking live
      // (at 05:49 the round-5 row still said "Still running" with the
      // 50% seed price because the view had not refreshed). Round rows
      // take endsAt from the Worker history; regular markets from the
      // curated data.
      const isRoundRow = m.id.startsWith("btc-updown-15m");
      const endsAt = isRoundRow
        ? (m.id.includes("#")
            ? (history.find((r) => r.round === Number(m.id.split("#")[1]))?.endsAt ?? 0)
            : (round?.endsAt ?? 0))
        : (curated?.endsAt ?? 0);
      const endedByTime = endsAt > 0 && nowTick / 1000 > endsAt;
      const ended = !resolved && (v?.state.expired || endedByTime);
      // §26 — ONE definition of "what the position is worth", shared
      // with the slip (lib/positionValue.ts): the GROSS mark-to-market.
      // The net sell value is only ever a secondary "selling now would
      // pay" figure — it collapses toward zero as the market nears its
      // end (liquidity decays as L_eff = L_0*sqrt(T-t)), so freezing
      // it showed 4.2 for a position worth 19.7 that paid 22.0.
      const liveValue = grossValue(pos.yes, pos.no, price);
      // §24 freeze, §25 keying: the frozen map is keyed by MARKET PDA,
      // never by row id — a round row's id changes from "btc-updown-15m"
      // to "btc-updown-15m#N" when the next round starts, and the §24
      // version lost the frozen value exactly then (9.6 became a
      // recomputed seed-50% 8.4 after a reload). The PDA never changes.
      // Once ended, show the value from the last live tick — never
      // recompute from a stale/failed view or a quote that throws on
      // expired markets. Fall back to the computed value only when a
      // live view exists; with no frozen value and no view yet, the
      // value is null and the row says so honestly instead of showing
      // a fabricated seed-price number.
      const frozenEntry = frozen[m.pda.toBase58()];
      const isFrozen = ended && !!frozenEntry;
      // §28 — the TRUE close value: the gross from a view read AFTER
      // the close. After the close the reserves cannot move, so any
      // post-close read of an unresolved market IS the value when
      // trading ended — even if the freeze was recorded from a stale
      // pre-close view, or never recorded because the RPC was down at
      // the close. A pre-close read is never used here: it can miss
      // trades that land between the read and the close (round 12's
      // NO buy landed ~1 minute before the close).
      const closeGross: number | null =
        ended && !resolved && v && viewsAt > endsAt * 1000
          ? grossValue(pos.yes, pos.no, v.yesPct / 100)
          : null;
      // Value priority for an ended row: the post-close read first
      // (most accurate), then a close-fresh frozen entry, then any
      // frozen entry (labelled honestly as a stale last-live value),
      // then nothing — never a seed-price fabrication.
      const valueNow: number | null = resolved
        ? winningBalance
        : closeGross !== null
          ? closeGross
          : isFrozen
            ? frozenEntry.value
            : ended && !v
              ? null
              : liveValue;
      const frozenLabel: Row["frozenLabel"] =
        !ended || resolved
          ? null
          : closeGross !== null
            ? "close"
            : frozenEntry && endsAt > 0 && isCloseFresh(frozenEntry, endsAt)
              ? "close"
              : frozenEntry
                ? "stale"
                : null;
      // Net sell value (§20 finding #9b): what selling everything would
      // REALLY pay, from the same quoteSwap the Sell buttons use. When
      // the market cannot be sold (no view / ended), fall back to null
      // and the row shows the gross market value instead. §26: the net
      // is SECONDARY now — it is a sell quote, not the position's
      // value (it collapses near expiry as liquidity decays).
      const netValue: number | null =
        v && !resolved && !ended ? netSellValue(v.account, pos.yes, pos.no) : null;
      const status: Row["status"] = ended
        ? "ended"
        : !resolved
          ? "live"
          : winningBalance > 0
            ? "won"
            : "lost";
      out.push({
        id: m.id,
        pda: m.pda,
        yes: pos.yes,
        no: pos.no,
        view: v,
        valueNow,
        netValue: isFrozen ? null : netValue,
        frozen: isFrozen,
        closeGross,
        frozenLabel,
        frozenAt: isFrozen ? frozenEntry.at : null,
        endsAt,
        status,
        winningBalance,
        // §32 — the winner is stored on the row so the render can
        // show the row's OWN final price (100% / 0%) instead of the
        // live view of the current round or the 50% seed.
        winner: resolved ? winner : null,
      });
    }
    // Claimable first, then live, then the rest.
    const rank = (r: Row) => (r.status === "won" ? 0 : r.status === "live" ? 1 : 2);
    return out.sort((a, b) => rank(a) - rank(b));
  }, [liveMarkets, positions, views, viewsAt, frozen, round, history, nowTick]);

  // §24: record the display value of every LIVE row so an ended row can
  // freeze on it. Runs on every rows recompute (each 15s poll, plus the
  // 1s clock tick — see nowTick).
  // §25 — two guards, both load-bearing:
  //   (a) Key by PDA, not row id: a round row's id changes on rollover
  //       ("btc-updown-15m" → "btc-updown-15m#N"), the PDA does not.
  //   (b) Only record from a REAL live view: a tick whose view read
  //       failed has netValue null and a seed-50% liveValue — recording
  //       that would overwrite a good frozen value with a fabricated
  //       number (how 9.6 became 8.4). A row whose view says expired
  //       is never recorded either.
  // §26 — what is recorded is the GROSS mark-to-market
  // (lib/positionValue.ts), via the ONE shared recorder both pages use
  // — the net sell value collapses near expiry as liquidity decays
  // (round 9: net 15.5 → 12.8 → 4.2 while gross stayed 19.7), so
  // freezing net showed 4.2 for a position worth 19.7 that paid 22.0.
  // §28 — two more guards, after round 12 proved them necessary:
  //   (c) FRESHNESS: a non-null view is not a fresh view. The view in
  //       state is whatever the last SUCCESSFUL poll returned — during
  //       a public RPC 429 storm that can be minutes old and can
  //       pre-date the user's own trades (round 12: home froze 18.4
  //       from a 50% view read at 08:13:47, before the buys that moved
  //       the price to 29%). Recording now requires the view to have
  //       been read within VIEW_FRESH_MS; recordFrozenValue enforces
  //       it from the viewsAt stamp.
  //   (d) CLOSE SELF-HEAL: for an ended-but-unresolved row, a view
  //       read AFTER the close is the true close value (reserves
  //       cannot move after the close) — record it when the stored
  //       entry is missing or not close-fresh, so a freeze recorded
  //       from a stale view, or never recorded because the RPC was
  //       down at the close, repairs itself on the next good poll.
  //   (e) CROSS-PAGE SYNC: the shared map is re-read and merged on
  //       every run — a newer value written by the home slip (or
  //       another tab) reaches this page without a reload (round 12:
  //       home re-recorded 19.9 at 08:15:37; this page kept the 18.4
  //       it had loaded at mount until a reload). mergeFrozen returns
  //       the same reference when nothing differs, so this never
  //       loops.
  useEffect(() => {
    const viewFresh = viewsAt > 0 && Date.now() - viewsAt <= VIEW_FRESH_MS;
    for (const r of rows) {
      if (r.status === "live" && viewFresh && r.view && !r.view.state.expired) {
        if (r.valueNow === null) continue;
        recordFrozenValue(r.pda.toBase58(), r.valueNow, viewsAt);
      } else if (r.status === "ended" && r.closeGross !== null && r.endsAt > 0) {
        // Self-heal the close value (see (d) above).
        recordCloseValue(r.pda.toBase58(), r.closeGross, r.endsAt, viewsAt);
      }
    }
    // §28 (e) — always merge the disk map (see above); the recorder
    // above already re-reads disk on every write, so this only pulls
    // in values written by other pages.
    setFrozen((prev) => mergeFrozen(prev, loadFrozen()));
    // §27 — remember whether this page is waiting on a round
    // resolution, so the poll retries fast while it waits (see the ref
    // declared above `load`). Runs every second now (nowTick in the
    // rows memo), so the predicate flips promptly at the close even
    // when every poll is failing.
    awaitingResolutionRef.current = rows.some((r) => r.status === "ended");
  }, [rows]);

  // §31 — latch every resolved view (lib/resolvedLatch.ts): once a
  // market's on-chain account says resolved, this browser never shows
  // it as "awaiting resolution" again — not after a slow/stale poll,
  // not after the row id flips at rollover, not after a reload. The
  // latch is keyed by PDA, so it survives the id flip that drops the
  // view from the row-id-keyed map until the next successful poll.
  useEffect(() => {
    for (const v of Object.values(views)) {
      if (v && v.state.resolved && v.state.winner) {
        recordResolved(v.pda.toBase58(), v.state.winner);
      }
    }
  }, [views]);

  const claimable = rows.filter((r) => r.status === "won" && r.winningBalance > 0);
  const claimableTotal = claimable.reduce((s, r) => s + r.winningBalance, 0);
  // Summary uses the same gross value as the rows (§26) — the net sell
  // value is a secondary figure per row, never the total. An ended row
  // with no frozen value and no view yet contributes nothing until its
  // view lands (§25) — never a fabricated seed number.
  const totalValue = rows.reduce((s, r) => s + (r.valueNow ?? 0), 0);

  // §34 — Activity: the local trade log merged with the wallet's
  // on-chain signatures. The log shows immediately (it is already on
  // this device); the on-chain fetch only adds trades the log does
  // not know about. Faucet/drip transactions are not trades and are
  // filtered out (they touch no market PDA and are not in the log).
  // §36 P1 — BOUNDED + PROGRESSIVE: the old version did
  // getSignaturesForAddress + up to 25 unbounded getTransaction
  // calls, 5 at a time, with NO timeouts — in a public-RPC 429 storm
  // one slow call stalled the whole section and old history took
  // ~10 minutes to appear. Now every call races a timeout (lib/
  // activityFetch), transactions are fetched ONLY for signatures the
  // local log does not already know, at most 10 per load, and each
  // 5-at-a-time chunk merges into the list as soon as it lands — so
  // the section shows partial results in seconds instead of a
  // 10-minute blank. The local log still renders immediately.
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  // §37 — whether the first Activity load has COMPLETED (local log +
  // the on-chain attempt, success or failure). Before that the section
  // must show a loading state, never "No trades yet": on first paint
  // activity is [] and activityLoading is false (the load only starts
  // once the wallet is known), so the empty state flashed while the
  // wallet — and the history — was still loading. The positions list
  // above already has this right (posState starts "pending" and only
  // a successful read sets "loaded"); Activity gets the same rule.
  const [activityLoaded, setActivityLoaded] = useState(false);
  const [activityOnchainOk, setActivityOnchainOk] = useState<boolean | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [activityCapped, setActivityCapped] = useState(false);
  // §38 — on-chain entries already loaded, kept across refreshes (see
  // loadActivity): a failed refresh must never drop them. The ref
  // holds OnChainSig (marketPda attribution), re-merged with the
  // fresh local log + market map on every render of the list.
  const onchainRef = useRef<OnChainSig[]>([]);
  // Which wallet the kept entries belong to — a wallet change resets
  // them, or the old wallet's trades would show under the new one.
  const activityWalletRef = useRef<string | null>(null);
  // Background retry after a failed load (see scheduleActivityRetry):
  // one pending timer at a time, cleared on unmount / manual refresh.
  const activityRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activityRetryFailuresRef = useRef(0);
  const [activityRetryPending, setActivityRetryPending] = useState(false);
  // Latest loadActivity for the retry timer (same ref pattern as
  // lib/usePolling's loadRef: the timer fires after renders that
  // re-created the callback).
  const loadActivityRef = useRef<() => Promise<void>>(async () => {});
  /**
   * §38 — retry a failed Activity load in the background: the entries
   * stay on screen and the "still reading" note is the only sign
   * anything is pending. Backoff 15s → 30s → 60s (capped, see
   * nextActivityRetryDelay); a manual refresh or a success clears it.
   * One pending retry at a time.
   */
  const scheduleActivityRetry = useCallback(() => {
    if (activityRetryTimerRef.current) return;
    activityRetryFailuresRef.current += 1;
    const delay = nextActivityRetryDelay(activityRetryFailuresRef.current);
    setActivityRetryPending(true);
    activityRetryTimerRef.current = setTimeout(() => {
      activityRetryTimerRef.current = null;
      setActivityRetryPending(false);
      void loadActivityRef.current();
    }, delay);
  }, []);
  const loadActivity = useCallback(async () => {
    if (!publicKey) return;
    // A manual refresh cancels any pending background retry — it loads now.
    if (activityRetryTimerRef.current) {
      clearTimeout(activityRetryTimerRef.current);
      activityRetryTimerRef.current = null;
    }
    setActivityRetryPending(false);
    const walletAddr = publicKey.toBase58();
    // A different wallet starts from scratch: the kept on-chain
    // entries belong to the previous wallet.
    if (activityWalletRef.current !== walletAddr) {
      activityWalletRef.current = walletAddr;
      onchainRef.current = [];
    }
    const local = loadTradeLog();
    const pdaToId: Record<string, string> = {};
    for (const m of liveMarkets) pdaToId[m.pda.toBase58()] = m.id;
    // §38 — NEVER reset the list to local-only at the start of a
    // refresh: entries already loaded (local log + on-chain) stay
    // visible while the new read runs. The old code set activity to
    // local-only here, so one failed RPC read ("Failed to fetch" in
    // the §37 click-test, right after a claim) dropped every
    // on-chain-only entry — the 2 Dec trades — and they stayed gone
    // until a later refresh fully succeeded. A failed refresh now
    // changes nothing except the error note below.
    setActivity(mergeActivity(local, onchainRef.current, walletAddr, pdaToId));
    setActivityLoading(true);
    setActivityCapped(false);
    try {
      const conn = getConnection();
      const sigs = await withTimeout(
        conn.getSignaturesForAddress(publicKey, { limit: 25 }),
        ACTIVITY_SIGS_TIMEOUT_MS,
        "signatures",
      );
      // Only signatures the log does not already know need a
      // transaction fetch — and at most 10 per load (bounded).
      const logged = new Set(local.map((e) => e.sig));
      const toFetch = unknownSigs(
        sigs.map((s) => s.signature),
        logged,
      );
      setActivityCapped(
        sigs.filter((s) => !logged.has(s.signature)).length > toFetch.length,
      );
      const bySig = new Map(sigs.map((s) => [s.signature, s]));
      // §38 — accumulate into the kept list (union by sig) instead of
      // a fresh per-load array: a load that only checks the newest 25
      // signatures must not drop older entries, and a chunk that fails
      // must not drop entries a previous load already read.
      const fresh: OnChainSig[] = [];
      for (let i = 0; i < toFetch.length; i += ACTIVITY_TX_CONCURRENCY) {
        const chunk = toFetch.slice(i, i + ACTIVITY_TX_CONCURRENCY);
        const txs = await Promise.all(
          chunk.map((sig) =>
            withTimeout(
              conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 }),
              ACTIVITY_TX_TIMEOUT_MS,
              "transaction",
            ).catch(() => null),
          ),
        );
        chunk.forEach((sig, j) => {
          const tx = txs[j];
          let marketPda: string | null = null;
          // getAccountKeys() covers both legacy and v0 messages: the
          // static keys are the program + market + wallet accounts.
          const keys = tx?.transaction.message.getAccountKeys().staticAccountKeys;
          if (keys) {
            for (const k of keys) {
              const addr = k.toBase58();
              if (pdaToId[addr]) {
                marketPda = addr;
                break;
              }
            }
          }
          if (marketPda) {
            fresh.push({
              sig,
              blockTime: bySig.get(sig)?.blockTime ?? null,
              marketPda,
            });
          }
        });
        // Progressive: show this chunk now, do not wait for the rest.
        onchainRef.current = mergeOnchainSigLists(onchainRef.current, fresh);
        setActivity(mergeActivity(local, onchainRef.current, walletAddr, pdaToId));
      }
      setActivityOnchainOk(true);
      setActivityError(null);
      // Success clears the retry ladder (a manual refresh already
      // cleared any pending timer above).
      activityRetryFailuresRef.current = 0;
    } catch (e) {
      // On-chain history unreadable — the entries above still stand
      // (local log + everything a previous load already read), and the
      // section says so honestly instead of showing empty. Retry in
      // the background.
      setActivityOnchainOk(false);
      // §40 — never surface the raw error in the note (same class as
      // the §39 click-test claim error): one short plain sentence.
      setActivityError(friendlyErrorMessage(e));
      scheduleActivityRetry();
    } finally {
      setActivityLoading(false);
      // §37 — the first load has completed (success or failure): only
      // now may the section say "No trades yet".
      setActivityLoaded(true);
    }
  }, [publicKey, liveMarkets, scheduleActivityRetry]);
  loadActivityRef.current = loadActivity;

  // §38 — never fire a background Activity retry after unmount.
  useEffect(() => {
    return () => {
      if (activityRetryTimerRef.current) {
        clearTimeout(activityRetryTimerRef.current);
        activityRetryTimerRef.current = null;
      }
    };
  }, []);

  // Load activity when the wallet is known (and again if the wallet
  // changes — a connected wallet has its own history).
  useEffect(() => {
    if (publicKey) void loadActivity();
  }, [publicKey, loadActivity]);

  /**
   * Live sell quote for one side of a row (§17.2 — sell from here, no need
   * to open the market page). Same quoteSwap the detail page uses.
   */
  const sellQuoteFor = (row: Row, s: "yes" | "no") => {
    if (!row.view || row.view.state.resolved || row.view.state.expired) return null;
    const held = s === "yes" ? row.yes : row.no;
    if (held <= 0) return null;
    try {
      const dir: SwapDirection = s === "yes" ? "yesToUsdc" : "noToUsdc";
      return { held, q: quoteSwap(row.view.account, dir, Math.floor(held * 1_000_000)) };
    } catch {
      return null;
    }
  };

  /** Sell one side of a row, then report the coins that REALLY landed. */
  const doSell = async (row: Row, s: "yes" | "no") => {
    if (!client || !publicKey || busy) return;
    // Lock the buttons FIRST (a double-click during the fresh read below
    // must not fire a second sell), then re-quote from a fresh on-chain
    // read (§19 finding #3) — the displayed quote can be up to 15s old
    // if someone else traded in between.
    setBusy(true);
    setNotice({ kind: "busy", text: "Checking the live price…" });
    let sq = sellQuoteFor(row, s);
    try {
      const [v] = await fetchMarketViews([row.pda]);
      if (v && !v.state.resolved && !v.state.expired) {
        const dir: SwapDirection = s === "yes" ? "yesToUsdc" : "noToUsdc";
        const held = s === "yes" ? row.yes : row.no;
        if (held > 0) {
          sq = { held, q: quoteSwap(v.account, dir, Math.floor(held * 1_000_000)) };
        }
      }
    } catch {
      // Fresh read failed — keep the displayed quote.
    }
    if (!sq) {
      setBusy(false);
      setNotice(null);
      return;
    }
    const usdcBefore = balances?.usdc ?? 0;
    const dir: SwapDirection = s === "yes" ? "yesToUsdc" : "noToUsdc";
    setNotice({ kind: "busy", text: "Selling your shares…" });
    try {
      const sig = await client.send.swap(
        row.pda,
        dir,
        Math.floor(sq.held * 1_000_000),
        // §34 — the slippage guard comes from settings.
        minOutput(sq.q, settings.slippageBps),
      );
      // §26 — refresh the balance FIRST, and verify the read shows the
      // sale (a racing read can return the pre-trade balance and cache
      // it — the home header then showed 980.0 after a claim while
      // this page showed 1,002.0). Only then refresh the market data.
      const after = await refreshExpecting(usdcBefore + sq.q.out / 1_000_000);
      await pollRefresh();
      let gained: number | null = null;
      if (after) {
        gained = after.usdc - usdcBefore;
      } else {
        try {
          const b = await getBalances(connection, publicKey);
          gained = b.usdc - usdcBefore;
        } catch {
          // fall through to the quoted estimate
        }
      }
      setNotice({
        kind: "ok",
        text:
          gained !== null
            ? `Sold all your ${s.toUpperCase()} on this market for ${gained.toFixed(2)} coins.`
            : `Sold all your ${s.toUpperCase()} on this market for about ${(sq.q.out / 1_000_000).toFixed(2)} coins.`,
        sigs: [sig],
      });
      // §34 — record the trade for the Activity log below.
      recordTrade({
        sig,
        wallet: publicKey.toBase58(),
        marketId: row.id,
        pda: row.pda.toBase58(),
        kind: "sell",
        side: s,
        amountIn: gained ?? sq.q.out / 1_000_000,
        amountOut: sq.held,
        at: Date.now(),
      });
      void loadActivity();
    } catch (e) {
      // §40 — never surface the raw error (same class as the §39
      // click-test claim error): one short plain sentence.
      setNotice({
        kind: "err",
        text: friendlyErrorMessage(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const claimOne = async (row: Row) => {
    if (!client || !publicKey) return;
    setBusy(true);
    setNotice({ kind: "busy", text: "Claiming your winnings…" });
    try {
      const usdcBefore = balances?.usdc ?? 0;
      const winningBefore = row.winningBalance;
      // §40 — retry transient claim sends with backoff (the §39
      // click-test needed 5 manual attempts in a flaky-RPC window):
      // claimWithRetries verifies on-chain before every retry that
      // the claim did not already land — a retry can never
      // double-claim. The busy notice shows the retries honestly.
      const out = await claimWithRetries(
        () => client.send.claimWinnings(row.pda),
        {
          verifyLanded: async () => {
            try {
              const after = await fetchPosition(row.pda, publicKey);
              const afterWinning =
                row.winner === "yes"
                  ? after.yes
                  : row.winner === "no"
                    ? after.no
                    : null;
              return claimLanded(winningBefore, afterWinning);
            } catch {
              return false;
            }
          },
          onRetry: (attempt, total) =>
            setNotice({
              kind: "busy",
              text: `Claiming… retrying (${attempt} of ${total})…`,
            }),
        },
      );
      const sig = out.value;
      setNotice({
        kind: "ok",
        text: `Claimed ${row.winningBalance.toFixed(1)} coins — you won!`,
        sigs: sig ? [sig] : undefined,
      });
      // §34 — record the claim for the Activity log below. A claim
      // verified-landed without a signature (the send threw after
      // the tx confirmed) has no signature to record — same as the
      // verified-landed buy path on the round page.
      if (sig) {
        recordTrade({
          sig,
          wallet: publicKey.toBase58(),
          marketId: row.id,
          pda: row.pda.toBase58(),
          kind: "claim",
          side: row.winner,
          amountIn: row.winningBalance,
          amountOut: row.winningBalance,
          at: Date.now(),
        });
      }
      // §26 — balance refresh FIRST and verified (see doSell): a racing
      // read caches the pre-claim balance and the header stays stale.
      await refreshExpecting(usdcBefore + row.winningBalance);
      await pollRefresh();
      void loadActivity();
    } catch (e) {
      // §40 — never surface the raw error (the §39 click-test claim
      // error was exactly this shape): one short plain sentence.
      setNotice({
        kind: "err",
        text: friendlyErrorMessage(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const claimAll = async () => {
    if (!client || !publicKey || claimable.length === 0) return;
    setBusy(true);
    setNotice({ kind: "busy", text: `Claiming ${claimable.length} winning markets…` });
    const sigs: string[] = [];
    let done = 0;
    let gained = 0;
    const usdcBefore = balances?.usdc ?? 0;
    for (const row of claimable) {
      try {
        // §40 — same automatic retry as claimOne (the §39 click-test
        // needed 5 manual attempts in a flaky-RPC window): verify
        // on-chain before every retry, so a retry can never
        // double-claim. A row verified-landed without a signature
        // still counts as claimed (its coins paid); only the
        // Activity record needs a signature.
        const out = await claimWithRetries(
          () => client.send.claimWinnings(row.pda),
          {
            verifyLanded: async () => {
              try {
                const after = await fetchPosition(row.pda, publicKey);
                const afterWinning =
                  row.winner === "yes"
                    ? after.yes
                    : row.winner === "no"
                      ? after.no
                      : null;
                return claimLanded(row.winningBalance, afterWinning);
              } catch {
                return false;
              }
            },
            onRetry: (attempt, total) =>
              setNotice({
                kind: "busy",
                text: `Claiming… retrying (${attempt} of ${total})…`,
              }),
          },
        );
        const sig = out.value;
        if (sig) sigs.push(sig);
        gained += row.winningBalance;
        done += 1;
        // §34 — record each claim for the Activity log below.
        if (sig) {
          recordTrade({
            sig,
            wallet: publicKey.toBase58(),
            marketId: row.id,
            pda: row.pda.toBase58(),
            kind: "claim",
            side: row.winner,
            amountIn: row.winningBalance,
            amountOut: row.winningBalance,
            at: Date.now(),
          });
        }
      } catch {
        // Keep going with the rest; the failed one stays claimable.
      }
    }
    if (done > 0) {
      setNotice({
        kind: "ok",
        text: `Claimed ${gained.toFixed(1)} coins from ${done} market${done > 1 ? "s" : ""}.`,
        sigs,
      });
      // §26 — verified balance refresh first (see claimOne).
      await refreshExpecting(usdcBefore + gained);
      await pollRefresh();
      void loadActivity();
    } else {
      setNotice({ kind: "err", text: "Nothing claimed — try again in a moment." });
    }
    setBusy(false);
  };

  return (
    <main>
      <p>
        <Link href="/">← All markets</Link>
      </p>
      <h1 style={{ fontSize: 28, lineHeight: 1.25, margin: "8px 0" }}>My positions</h1>
      <p className="small">
        Everything you hold with this play wallet, in one place. Coins:{" "}
        <strong>{balances?.usdc?.toFixed(1) ?? "…"} play coins</strong>
      </p>
      <FreshnessLine
        lastUpdated={lastUpdated}
        status={pollStatus}
        refreshing={pollRefreshing}
        onRetry={() => void pollRefresh()}
      />

      {/* Address + balances always shown; a faucet refusal is a calm
          note with countdown + retry, never a bare red error. */}
      <WalletBox wallet={wallet} compact />

      {/* §29 — why the "selling now would pay" figure falls: verified
          against the pm-AMM decay curve (round 14: combined sell 14.6
          → 11.0 at a steady 44% while the position stayed worth 19.7).
          The market's liquidity shrinks as the close approaches, so
          the sell price falls even when the chance does not move —
          that is not money lost, it is the price of cashing out early.
          Holding to the end pays the full 1 coin per winning share. */}
      <p className="small">
        Selling pays less than holding to the end: the market&apos;s
        liquidity shrinks as the close approaches, so the sell price
        falls even when the chance stays the same. Your position is
        still worth the value shown on each row.
      </p>

      {notice && (
        <div
          className="card"
          style={{ borderColor: notice.kind === "err" ? "#be123c" : undefined }}
        >
          <p className={notice.kind === "err" ? "error" : undefined}>{notice.text}</p>
          {notice.sigs?.map((sig) => (
            <p className="small" key={sig}>
              Transaction:{" "}
              <a href={EXPLORER_TX(sig)} target="_blank" rel="noreferrer" className="mono">
                {sig.slice(0, 12)}…
              </a>
            </p>
          ))}
        </div>
      )}

      {posState === "pending" ? (
        <p>Loading your positions…</p>
      ) : posState === "error" ? (
        <section className="card">
          <h2>Couldn&apos;t load your positions</h2>
          <p>
            The chain didn&apos;t answer just now — your shares are safe
            on-chain, this page just couldn&apos;t read them.
            {posError ? ` (${posError})` : ""}
          </p>
          <p>
            <button
              className="chip"
              onClick={() => {
                setPosState("pending");
                void loadPositions();
                void pollRefresh();
              }}
            >
              Try again
            </button>
          </p>
        </section>
      ) : rows.length === 0 ? (
        <section className="card">
          <h2>You haven&apos;t traded yet</h2>
          <p>
            When you buy YES or NO on a market, your shares show up here —
            what they are worth now, and a button to claim when you win.
          </p>
          <p>Pick a market you have a feeling about — it only takes seconds to start.</p>
          <p>
            <Link
              href="/"
              className="cta green"
              style={{ display: "inline-block", textDecoration: "none", textAlign: "center", width: "auto", padding: "13px 24px" }}
            >
              Browse the markets →
            </Link>
          </p>
        </section>
      ) : (
        <>
          {/* §39 — a failed positions REFRESH leaves this note instead
              of wiping the rows above: the last good shares stay on
              screen (see loadPositions), and this says so honestly.
              Only shown while rows are actually on screen. */}
          {posError && rows.length > 0 && (
            <p className="small">
              Couldn&apos;t refresh your positions just now — showing the
              shares already loaded.
              {` (${posError})`}
            </p>
          )}
          <section className="card">
            <p>
              <strong>{rows.length} market{rows.length > 1 ? "s" : ""}</strong> · worth about{" "}
              <strong>{totalValue.toFixed(1)} coins</strong> right now
            </p>
            {claimable.length > 0 && (
              <>
                <p>
                  You won <strong>{claimableTotal.toFixed(1)} coins</strong> in{" "}
                  {claimable.length} market{claimable.length > 1 ? "s" : ""} — claim
                  them all at once:
                </p>
                <button className="cta green" onClick={claimAll} disabled={busy}>
                  {busy ? "Working…" : `Claim all ${claimableTotal.toFixed(1)} coins`}
                </button>
              </>
            )}
          </section>

          {rows.map((row) => {
            const m = getMarket(row.id.split("#")[0]);
            if (!m) return null;
            // An older round's row is labelled with its round number —
            // the link goes to the round market (the current round);
            // the row's own Sell/Claim buttons work on THIS round's pda.
            const roundSuffix = row.id.includes("#")
              ? ` · round #${row.id.split("#")[1]}`
              : "";
            // §32 — a RESOLVED row shows its OWN final price (100% when YES
    // won, 0% when NO won), never the live price of the current round
    // and never the 50% seed: after a reload the row's view is empty
    // until the first poll lands, so the old fallback showed
    // "(YES at 50%)" — the NEW round's price — for a row that had
    // won at 100%. The winner comes from the latched on-chain outcome.
    const finalPct = resolvedYesPct(row.winner);
    const price =
      finalPct !== null ? finalPct : row.view ? row.view.yesPct : m.seedPriceBps / 100;
            return (
              <section className="card" key={row.id}>
                <span className={`tag ${catClass(m.category)}`}>{m.category}</span>
                <h2 style={{ marginTop: 8 }}>
                  <Link href={`/market/${m.id}`}>{m.question}</Link>
                  {roundSuffix}
                </h2>
                <p>
                  YES shares: <strong>{row.yes.toFixed(1)}</strong> · NO shares:{" "}
                  <strong>{row.no.toFixed(1)}</strong>
                </p>
                <p>
                  {row.status === "ended" ? (
                    row.valueNow === null ? (
                      <>Reading the final value…</>
                    ) : (
                      <>
                        {/* §25/§28: "value when trading ended" is only
                            the honest label when the shown value IS the
                            close value — a post-close read, or an entry
                            recorded within 60s of the close. A frozen
                            entry recorded long before the close is
                            labelled "Last live value…" instead. */}
                        {row.frozenLabel === "stale"
                          ? "Last live value before trading ended: "
                          : "Value when trading ended: "}
                        <strong>about {row.valueNow.toFixed(1)} coins</strong>{" "}
                        <span className="small">
                          (awaiting resolution — winners can claim once it is
                          decided)
                        </span>
                      </>
                    )
                  ) : row.netValue !== null ? (
                    <>
                      {/* §26 — the position is WORTH its gross
                          mark-to-market; the net is only what selling
                          right now would pay (it collapses near expiry
                          as liquidity decays, so it must never be the
                          headline number). */}
                      Worth now: <strong>about {(row.valueNow ?? 0).toFixed(1)} coins</strong>{" "}
                      <span className="small">
                        (YES at {fmtPct(price)} — selling everything now would
                        pay about {row.netValue.toFixed(1)} coins; that sell
                        price falls as the close approaches, because the
                        market&apos;s liquidity shrinks)
                      </span>
                    </>
                  ) : (
                    <>
                      Worth now: <strong>about {(row.valueNow ?? 0).toFixed(1)} coins</strong>{" "}
                      <span className="small">(YES at {fmtPct(price)})</span>
                    </>
                  )}
                </p>
                <p>
                  {row.status === "live" && "Still running — you can sell or wait it out."}
                  {row.status === "ended" &&
                    (row.id.startsWith("btc-updown-15m")
                      ? "This round has ended. It is decided automatically from the Bitcoin price at the close — winners can claim once it is resolved."
                      : "This market has ended. The YesNo team decides it using the source on the market page, then winners can claim.")}
                  {row.status === "won" && (
                    <strong>You won {row.winningBalance.toFixed(1)} coins here — claim them.</strong>
                  )}
                  {row.status === "lost" && "This time the other side won. These shares pay nothing."}
                </p>
                {row.status === "live" && (
                  <>
                    {(["yes", "no"] as const).map((s) => {
                      const sq = sellQuoteFor(row, s);
                      if (!sq) return null;
                      return (
                        <p key={s}>
                          <button className="chip" onClick={() => doSell(row, s)} disabled={busy}>
                            Sell all {s.toUpperCase()} (~{(sq.q.out / 1_000_000).toFixed(2)} coins)
                          </button>
                        </p>
                      );
                    })}
                  </>
                )}
                {row.status === "won" && (
                  <button className="cta green" onClick={() => claimOne(row)} disabled={busy}>
                    {busy ? "Working…" : `Claim ${row.winningBalance.toFixed(1)} coins`}
                  </button>
                )}
              </section>
            );
          })}
        </>
      )}

      {/* §34 — Activity: the local trade log merged with the wallet's
          on-chain signatures (see loadActivity above). A trade shows
          here right after it is made — the list is real entries, never
          a placeholder. */}
      <section className="card">
        <h2>Activity</h2>
        <p className="small" style={{ marginTop: 0 }}>
          Every trade this wallet made, newest first. Trades made in
          this app show the side and the amounts; older on-chain trades
          show what the chain recorded.
        </p>
        {activityOnchainOk === false && (
          <p className="small">
            {/* §39 — the note may only claim "showing the trades
                already loaded" when entries ARE on screen: the §38
                click-test showed this note above an empty "Loading
                activity…" section (a pending background retry hid
                the loaded entries — see the render below), so the
                claim was false at that moment. With no entries
                loaded yet it says so honestly instead. */}
            {activity.length > 0 ? (
              <>
                Could not read on-chain history just now — showing the trades
                already loaded. Retrying in the background.
              </>
            ) : (
              <>
                Could not read on-chain history just now — no trades loaded
                yet. Retrying in the background.
              </>
            )}
            {activityError ? ` (${activityError})` : ""}
          </p>
        )}
        {/* §37 — the empty state only after a confirmed empty read:
            activitySectionState returns "loading" until the first load
            completes, so "No trades yet" can never flash while the
            wallet/history is still loading. §38 — a pending background
            retry counts as still loading too: after a failed first
            load the section must not declare "No trades yet" while a
            retry is still to come. §39 — but the loading branch must
            NEVER hide entries already on screen: the §38 click-test
            showed a failed background refresh replacing all 6
            Activity entries with "Loading activity…" (the retry-
            pending flag forced the loading branch even though the
            entries were still in state), while the note above
            claimed they were "already loaded". The loading branch
            now renders only when there is nothing to show. */}
        {activity.length === 0 && activitySectionState({ loaded: activityLoaded && !activityRetryPending, count: activity.length }) === "loading" ? (
          <p>Loading activity…</p>
        ) : activity.length === 0 ? (
          <p className="small">
            No trades yet — buy YES or NO on a market and it will show up
            here.
          </p>
        ) : (
          <>
            {activity.map((a) => {
              const m = a.marketId ? getMarket(a.marketId.split("#")[0]) : null;
              const roundSuffix =
                a.marketId?.includes("#") ? ` · round #${a.marketId.split("#")[1]}` : "";
              const what =
                a.kind === "buy" && a.side
                  ? `Bought ${a.side.toUpperCase()} — ${(a.amountIn ?? 0).toFixed(1)} coins → about ${(a.amountOut ?? 0).toFixed(1)} ${a.side.toUpperCase()} shares`
                  : a.kind === "sell" && a.side
                    ? `Sold ${a.side.toUpperCase()} — ${(a.amountOut ?? 0).toFixed(1)} shares → ${(a.amountIn ?? 0).toFixed(2)} coins`
                    : a.kind === "claim"
                      ? `Claimed ${(a.amountOut ?? 0).toFixed(1)} coins — you won`
                      : a.kind === "redeem"
                        ? `Redeemed ${(a.amountOut ?? 0).toFixed(1)} YES+NO pairs → ${(a.amountIn ?? 0).toFixed(1)} coins`
                        : "On-chain trade";
              return (
                <div key={a.sig} className="activity-row">
                  <div>
                    <strong>
                      {m ? m.question : "On-chain transaction"}
                      {roundSuffix}
                    </strong>
                    <span className="small"> · {what}</span>
                  </div>
                  <span className="small">
                    {a.at > 0 ? formatLocalDateTime(Math.floor(a.at / 1000)) : "Time unknown"} ·{" "}
                    <a href={EXPLORER_TX(a.sig)} target="_blank" rel="noreferrer" className="mono">
                      {a.sig.slice(0, 8)}…
                    </a>
                  </span>
                </div>
              );
            })}
            <p>
              <button
                type="button"
                className="chip"
                onClick={() => void loadActivity()}
                disabled={activityLoading}
              >
                {activityLoading ? "Refreshing…" : "Refresh activity"}
              </button>
            </p>
            {/* §36 P1 — progressive fetch: the list above already shows
                what is known; this line says more is still coming
                instead of leaving a silent half-loaded list. The cap
                note says honestly when only the newest on-chain trades
                were checked this load. §38 — the note also shows while
                a background retry is pending: the entries stay visible
                and this is the only sign a re-read is still to come. */}
            {(activityLoading || activityRetryPending) && (
              <p className="small">Still reading older on-chain history…</p>
            )}
            {activityCapped && !activityLoading && (
              <p className="small">
                Only the newest on-chain trades were checked this time —
                older ones may appear on the next refresh.
              </p>
            )}
          </>
        )}
      </section>

      <p className="small">
        The sell value is what you would actually get for selling everything
        now — after the 2% fee and the price move from selling — so it is a
        little less than the market value. Play money only, no real value.
      </p>
    </main>
  );
}
