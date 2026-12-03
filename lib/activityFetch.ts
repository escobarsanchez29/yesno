// §36 P1 — bounded, progressive on-chain Activity fetch.
//
// The old /positions loadActivity did `getSignaturesForAddress` +
// up to 25 unbounded `getTransaction` calls, 5 at a time, with NO
// timeouts: in a public-RPC 429 storm one slow call stalled the whole
// section and old history took ~10 minutes to appear (or never did),
// while the local log — already on the device — waited behind it.
// The rules now:
//   - every RPC call races a timeout (signatures 10s, one transaction
//     8s) — a slow call fails fast instead of hanging the section;
//   - transactions are fetched ONLY for signatures the local log does
//     not already know (a logged trade needs no re-read to be shown);
//   - at most ACTIVITY_MAX_TX_FETCH transaction fetches per load, so
//     one load is bounded even when the wallet has a long history;
//   - results merge PROGRESSIVELY: after each 5-at-a-time chunk the
//     section re-renders with what is known so far, instead of a
//     10-minute blank. The local log always renders immediately.
"use client";

import type { OnChainSig } from "./tradeLog";

/** How long the signatures list may take before the load gives up. */
export const ACTIVITY_SIGS_TIMEOUT_MS = 10_000;
/** How long ONE getTransaction may take before that signature is skipped. */
export const ACTIVITY_TX_TIMEOUT_MS = 8_000;
/** Max transaction fetches per load (the signatures list stays 25). */
export const ACTIVITY_MAX_TX_FETCH = 10;
/** Transactions fetched concurrently per chunk (matches the old 5). */
export const ACTIVITY_TX_CONCURRENCY = 5;
/** §38 — max on-chain signatures kept across Activity refreshes
 * (see mergeOnchainSigLists): history only grows by a few entries
 * per round, so 100 is far more than a wallet accumulates in a day
 * and still tiny in memory. */
export const ACTIVITY_MAX_KEPT_ONCHAIN = 100;
/** §38 — first background retry after a failed Activity load. */
export const ACTIVITY_RETRY_BASE_MS = 15_000;
/** §38 — background retries never wait longer than this. */
export const ACTIVITY_RETRY_MAX_MS = 60_000;

/**
 * Race a promise against a timeout. The loser keeps running in the
 * background (a web3.js call cannot be cancelled), but the caller
 * stops waiting — a hung RPC can never stall the section again.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * §37 — what the Activity section shows. The section must never say
 * "No trades yet" before it has actually READ anything: on first
 * paint `activity` is [] and `activityLoading` is false (the load
 * only starts once the wallet is known), so the empty state flashed
 * while the wallet — and the history — was still loading. The empty
 * state is only honest after the first load completes (local log +
 * the on-chain attempt, success or failure); until then it is a
 * loading state. Pure, so the regression test can drive it.
 */
export type ActivitySectionState = "loading" | "empty" | "list";

export function activitySectionState(input: {
  /** True once the first loadActivity run has finished. */
  loaded: boolean;
  /** Entries known so far (local log + on-chain so far). */
  count: number;
}): ActivitySectionState {
  if (!input.loaded) return "loading";
  return input.count === 0 ? "empty" : "list";
}

/** Which signatures still need a transaction fetch: the ones the local
 * log does not already describe. A logged trade is shown from the log
 * at once — re-reading its transaction adds nothing. Capped, so one
 * load is bounded no matter how long the wallet's history is.
 */
export function unknownSigs(
  sigs: string[],
  loggedSigs: ReadonlySet<string>,
  max = ACTIVITY_MAX_TX_FETCH,
): string[] {
  const out: string[] = [];
  for (const s of sigs) {
    if (loggedSigs.has(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * §38 — merge freshly read on-chain signatures into the ones already
 * loaded, newest first, deduplicated by signature, capped. Pure, so
 * scripts/test-round-38.cjs can drive it without React.
 *
 * A refresh must NEVER drop entries a previous load already read:
 * the old loadActivity rebuilt this list from scratch on every load,
 * so one failed RPC read dropped every on-chain-only entry (the 2 Dec
 * trades in the §37 click-test, right after a claim) until a later
 * refresh fully succeeded — and a load that only checks the newest 25
 * signatures would drop older ones the same way. Entries are
 * immutable history (a signature never stops existing), so the union
 * is always the right list; the cap only bounds memory. A fresh read
 * of a known signature wins (same data, but the newer attribution
 * stands if the market map changed).
 */
export function mergeOnchainSigLists(
  prev: OnChainSig[],
  next: OnChainSig[],
): OnChainSig[] {
  const bySig = new Map<string, OnChainSig>();
  for (const s of [...next, ...prev]) {
    if (!bySig.has(s.sig)) bySig.set(s.sig, s);
  }
  const out = [...bySig.values()].sort(
    (a, b) => (b.blockTime ?? -1) - (a.blockTime ?? -1),
  );
  return out.slice(0, ACTIVITY_MAX_KEPT_ONCHAIN);
}

/**
 * §38 — how long the background retry waits after a failed Activity
 * load, by consecutive failure count (1-based): 15s, then 30s, then
 * 60s, capped. Pure, so scripts/test-round-38.cjs can drive it.
 * The wait matches the 15s poll heartbeat at first (a transient RPC
 * storm usually clears within one interval) and backs off so a long
 * outage does not hammer the RPC every 15s forever.
 */
export function nextActivityRetryDelay(failures: number): number {
  return Math.min(
    ACTIVITY_RETRY_BASE_MS * 2 ** Math.max(failures - 1, 0),
    ACTIVITY_RETRY_MAX_MS,
  );
}
