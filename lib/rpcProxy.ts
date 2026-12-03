/**
 * §33 — Helius RPC fallback.
 *
 * The public devnet RPC (api.devnet.solana.com) rate-limits the shared
 * cloud-browser egress IP with HTTP 429, which used to stall every poll
 * for minutes (§28–§30). The app still tries the public RPC FIRST for
 * every call; only when it answers 429 / 5xx or the request fails at
 * the network level is the SAME request replayed once against the
 * YesNo proxy Worker, which forwards it to Helius devnet.
 *
 * The Helius key lives ONLY as a Worker secret — it never appears in
 * this file, in the client bundle, or in the repo. The proxy itself
 * allowlists the app origin and the RPC methods the app sends.
 *
 * Wiring: both Connection creation sites use `createRpcConnection` —
 * `getConnection()` (lib/solana.ts: reads, market views, positions) and
 * the WalletStore constructor (lib/walletStore.ts: balances, funding,
 * drip broadcast, and every trade/claim/sell via the burner client).
 * The websocket subscription (MarketClient onAccountChange) is
 * best-effort only and keeps using the primary endpoint — this
 * fallback covers the HTTP transport only.
 *
 * Why a custom `fetch` instead of try/catch at each call site:
 * web3.js routes every RPC method through the Connection's fetch
 * (createRpcClient), so one wrapper covers getMultipleAccounts,
 * getBalance, getTokenAccountBalance, getLatestBlockhash,
 * getSignatureStatuses and sendTransaction — including the calls the
 * Anchor SDK makes internally — with zero changes at the call sites.
 */
import { Connection } from "@solana/web3.js";

/** Fallback JSON-RPC proxy (Helius devnet, key held as a Worker secret). */
export const RPC_PROXY_URL =
  "https://yesno-rpc.escobarsanchez681.workers.dev";

/** HTTP statuses that mean "try the fallback": throttled or failing. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * A `fetch` for the @solana/web3.js Connection config: every RPC call
 * goes to the primary endpoint first; on a 429 / 5xx / network error
 * the SAME request is replayed once against the proxy and the proxy's
 * response is returned as the call's result.
 *
 * Notes:
 * - A non-retryable primary response (including a JSON-RPC error body
 *   with HTTP 200, e.g. a bad request) is returned untouched — the
 *   proxy never sees it.
 * - A failed `sendTransaction` replay is safe: Solana dedupes by
 *   signature, so if the primary actually landed the transaction the
 *   replay returns the same signature instead of a second trade.
 * - web3.js retries 429s itself (up to 5x with backoff) when the
 *   fetch it calls returns 429 — but this wrapper returns the proxy's
 *   response on the first attempt, so that loop only engages if the
 *   proxy ALSO 429s.
 */
export function createFallbackFetch(
  proxyUrl: string = RPC_PROXY_URL,
  fetchImpl: typeof fetch = globalThis.fetch,
): typeof fetch {
  return (async (input, init) => {
    let res: Response;
    try {
      res = await fetchImpl(input, init);
    } catch {
      // Network error on the primary — the proxy is the only other route.
      return fetchImpl(proxyUrl, init);
    }
    if (RETRYABLE_STATUS.has(res.status)) {
      return fetchImpl(proxyUrl, init);
    }
    return res;
  }) as typeof fetch;
}

/** A Connection whose HTTP transport falls back to the Helius proxy (§33). */
export function createRpcConnection(endpoint: string): Connection {
  return new Connection(endpoint, {
    commitment: "confirmed",
    fetch: createFallbackFetch(),
  });
}
