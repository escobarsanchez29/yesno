// YesNo RPC proxy (§33): fallback JSON-RPC for the YesNo app when the
// public devnet RPC rate-limits (HTTP 429) or fails.
//
// POST-only forward to devnet.helius-rpc.com. The Helius key lives ONLY
// as the HELIUS_API_KEY Worker secret — never in this code, never in the
// client bundle, never in the repo.
//
// Rules:
// - Origin allowlist is EXACTLY https://yesno-market.pages.dev (the live
//   app). Anything else gets 403 with no CORS headers.
// - Method allowlist is the JSON-RPC methods the app actually sends
//   (verified against web3.js 1.99 + Anchor 1.2.2, 3 Dec 2026 — the
//   wire names differ from the JS method names):
//     getMultipleAccounts  <- Connection.getMultipleAccountsInfo /
//                             Anchor fetchMultiple (market views, positions)
//     getBalance           <- getBalances (SOL)
//     getTokenAccountBalance <- getBalances (mUSDC)
//     getLatestBlockhash   <- drip broadcast + Anchor send preflight
//     getSignatureStatuses <- confirmTransaction polling
//     sendTransaction      <- Connection.sendRawTransaction (trades, drip)
//     getVersion           <- health checks only
//   NOT used by the app (only by Node scripts against the public RPC):
//   getTransaction, getSlot — excluded on purpose.
// - Upstream responses pass through verbatim (status + body); upstream
//   errors are not rewritten. Bodies over 1 MB are rejected (413).
// - No rate limiter in v1: the proxy is fallback-only (the app tries the
//   public RPC first), so burn stays far below the Free plan's
//   100k credits/month. Revisit if fallback traffic grows.

const HELIUS_ENDPOINT = "https://devnet.helius-rpc.com";
const ALLOWED_ORIGIN = "https://yesno-market.pages.dev";
const MAX_BODY_BYTES = 1024 * 1024;

/** JSON-RPC methods the app actually sends (see header). */
const ALLOWED_METHODS = new Set([
  "getMultipleAccounts",
  "getBalance",
  "getTokenAccountBalance",
  "getLatestBlockhash",
  "getSignatureStatuses",
  "sendTransaction",
  "getVersion",
]);

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(obj, status, withCors = true) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...(withCors ? corsHeaders() : {}),
    },
  });
}

export default {
  async fetch(request, env) {
    // CORS preflight — only for the live app origin.
    if (request.method === "OPTIONS") {
      const origin = request.headers.get("Origin") ?? "";
      if (origin !== ALLOWED_ORIGIN) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "method not allowed" }, 405);
    }
    const origin = request.headers.get("Origin") ?? "";
    if (origin !== ALLOWED_ORIGIN) {
      // No CORS headers on purpose: a cross-origin browser caller gets
      // nothing usable, and the 403 names the reason for direct callers.
      return jsonResponse({ error: "origin not allowed" }, 403, false);
    }

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return jsonResponse({ error: "body too large" }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonResponse(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        400,
      );
    }
    const calls = Array.isArray(body) ? body : [body];
    for (const call of calls) {
      if (
        !call ||
        typeof call !== "object" ||
        typeof call.method !== "string" ||
        !ALLOWED_METHODS.has(call.method)
      ) {
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: call && typeof call === "object" ? (call.id ?? null) : null,
            error: {
              code: -32601,
              message: `Method not allowed: ${call && typeof call === "object" ? call.method : "?"}`,
            },
          },
          403,
        );
      }
    }

    let upstream;
    try {
      upstream = await fetch(`${HELIUS_ENDPOINT}/?api-key=${env.HELIUS_API_KEY}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });
    } catch (e) {
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: calls.length === 1 ? (calls[0].id ?? null) : null,
          error: { code: -32000, message: `Upstream unreachable (${String(e)})` },
        },
        502,
      );
    }
    // Pass the upstream response through verbatim (status + body).
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/json",
        ...corsHeaders(),
      },
    });
  },
};
