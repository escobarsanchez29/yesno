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

/** How long the signatures list may take before the load gives up. */
export const ACTIVITY_SIGS_TIMEOUT_MS = 10_000;
/** How long ONE getTransaction may take before that signature is skipped. */
export const ACTIVITY_TX_TIMEOUT_MS = 8_000;
/** Max transaction fetches per load (the signatures list stays 25). */
export const ACTIVITY_MAX_TX_FETCH = 10;
/** Transactions fetched concurrently per chunk (matches the old 5). */
export const ACTIVITY_TX_CONCURRENCY = 5;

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
 * Which signatures still need a transaction fetch: the ones the local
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
