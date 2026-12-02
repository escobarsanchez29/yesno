/**
 * The current BTC up/down 15-minute round (§21 item 5).
 *
 * The round is created by scripts/btc-rounds.cjs (a new pm-AMM market
 * every ~15 minutes) and published to a tiny Cloudflare Worker + KV
 * (yesno-rounds) — the app reads it from there, so a new round NEVER
 * needs a redeploy. The Worker URL is public read-only data (round id,
 * market address, start price, times); writes happen only through the
 * Cloudflare API from the round script, never from the browser.
 *
 * Polls every 15s with the same heartbeat as the market data. Returns
 * null while no round is live (Worker down, or between rounds) — callers
 * must handle that with an honest "no round right now" state, never a
 * fake price.
 */
"use client";

import { useEffect, useRef, useState } from "react";
import { ROUNDS_URL } from "./constants";

export interface BtcRound {
  /** Round number (1, 2, 3…). */
  round: number;
  /** On-chain numeric marketId. */
  marketId: number;
  /** On-chain market PDA (base58). */
  pda: string;
  /** BTC price in USD at the round's start (CoinGecko). */
  startPrice: number;
  /** Unix seconds when the round started. */
  startsAt: number;
  /** Unix seconds when the round ends / trading stops. */
  endsAt: number;
  /** Transaction signature that created the round market. */
  createSig: string;
  /** Set by the round script once the round is resolved on-chain:
   * the BTC price the resolver used as the close price. */
  endPrice?: number;
  /** Set by the round script once the round is resolved on-chain. */
  winner?: "yes" | "no";
  /** True once the round script has resolved the round on-chain. */
  resolved?: boolean;
  /** Transaction signature that resolved the round market. */
  resolveSig?: string;
}

export interface RoundState {
  round: BtcRound | null;
  /** Recent rounds, newest first (last 10) — so /positions can still
   * show (and claim) a round that has already been replaced. */
  history: BtcRound[];
  /** True while the first fetch is still running. */
  loading: boolean;
}

/**
 * §30 — which round the round page's "Last round" card shows: the most
 * recently ENDED round, including the current round itself once it has
 * ended. §29 showed the card lagging ~1.5 min: the resolve tx lands
 * on-chain (visible in /positions at once), but the Worker `current`
 * only flips after the cron settles the old round (several txs) +
 * creates the new one + publishes — 76s in the §29 test — and until
 * then "the newest history entry that is not the current round" is
 * the round BEFORE. The current round's on-chain view is already in
 * the round page's batched read, so pairing this with that view makes
 * the winner show on the same tick /positions shows it. Pure function
 * so the §30 regression test can drive it without React.
 */
export function selectLastRound(
  round: BtcRound | null,
  history: BtcRound[],
  nowSec: number,
): BtcRound | null {
  if (round && round.endsAt > 0 && round.endsAt <= nowSec) return round;
  return (
    history.find(
      (r) => (!round || r.round !== round.round) && r.endsAt > 0 && r.endsAt <= nowSec,
    ) ?? null
  );
}

export function useBtcRound(pollMs = 15_000): RoundState {
  const [round, setRound] = useState<BtcRound | null>(null);
  const [history, setHistory] = useState<BtcRound[]>([]);
  const [loading, setLoading] = useState(true);

  // §26 — remember every round this browser has ever seen (ref +
  // localStorage), and merge it into the fetched history. The Worker
  // publishes `current` and `history` as TWO KV writes, so there is a
  // window where it serves the new round while `history` still lacks
  // the round that just ended — and in that window /positions and the
  // "Your picks" slip dropped the just-ended round (and its Claim
  // button) entirely. A round the app has seen stays in `history`
  // until the Worker itself confirms it, so a position can never
  // vanish mid-publish or during a Worker outage. Capped at 10,
  // newest first, same shape as the Worker's history.
  const seenRef = useRef<BtcRound[]>([]);
  const loadSeen = (): BtcRound[] => {
    try {
      if (typeof window === "undefined") return [];
      const raw = window.localStorage.getItem("yesno-seen-rounds-v1");
      if (!raw) return [];
      const parsed = JSON.parse(raw) as BtcRound[];
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((r) => r && typeof r.round === "number" && typeof r.pda === "string");
    } catch {
      return [];
    }
  };
  const saveSeen = (list: BtcRound[]) => {
    try {
      if (typeof window === "undefined") return;
      window.localStorage.setItem("yesno-seen-rounds-v1", JSON.stringify(list.slice(0, 10)));
    } catch {
      // Storage unavailable — the in-memory ref still covers this session.
    }
  };

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Seed the memory from the previous session, so a reload during the
    // publish window still shows the just-ended round.
    seenRef.current = loadSeen();
    const fetchRound = async () => {
      try {
        const res = await fetch(ROUNDS_URL, { cache: "no-store" });
        if (!res.ok) throw new Error(`rounds ${res.status}`);
        const data = (await res.json()) as {
          round?: BtcRound | null;
          history?: BtcRound[];
        };
        if (!cancelled) {
          setRound(data.round ?? null);
          // Merge what the Worker says with what this browser has seen.
          const fetched = Array.isArray(data.history) ? data.history : [];
          const seen = [...seenRef.current];
          if (data.round) {
            if (!seen.some((r) => r.pda === data.round!.pda)) seen.unshift(data.round);
          }
          const byPda = new Map<string, BtcRound>();
          for (const r of [...fetched, ...seen]) {
            if (r && r.pda && !byPda.has(r.pda)) byPda.set(r.pda, r);
          }
          const merged = [...byPda.values()]
            .sort((a, b) => b.round - a.round)
            .slice(0, 10);
          seenRef.current = merged;
          saveSeen(merged);
          setHistory(merged);
        }
      } catch {
        // Worker unreachable — keep the last known round (it may still
        // be tradable); the next poll retries. Never invent a round.
      } finally {
        if (!cancelled) {
          setLoading(false);
          timer = setTimeout(() => void fetchRound(), pollMs);
        }
      }
    };
    void fetchRound();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pollMs]);

  return { round, history, loading };
}
