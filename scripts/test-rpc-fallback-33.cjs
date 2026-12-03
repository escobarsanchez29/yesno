// §33 regression test — Helius RPC proxy worker + app fallback.
// Run: node scripts/test-rpc-fallback-33.cjs
//
// What it proves (no network needed — pure logic + stubbed fetch):
//  1. lib/rpcProxy.ts createFallbackFetch: the public RPC stays PRIMARY
//     (first call always goes to it); on 429 / 5xx / network error the
//     SAME request is replayed once against the proxy and the proxy's
//     response is returned. A healthy primary response — including a
//     JSON-RPC error body with HTTP 200 — is returned untouched and the
//     proxy is never called. A proxy failure passes through (no loop).
//  2. createRpcConnection: the Connection's endpoint is still the
//     primary RPC URL (the proxy is transport-only, never the endpoint).
//  3. worker/rpc-worker.mjs: POST-only; Origin allowlist is exactly
//     https://yesno-market.pages.dev; method allowlist is the JSON-RPC
//     methods the app actually sends (getMultipleAccounts, getBalance,
//     getTokenAccountBalance, getLatestBlockhash, getSignatureStatuses,
//     sendTransaction, getVersion); anything else is rejected BEFORE
//     any upstream call; upstream responses pass through verbatim
//     (status + body); the Helius key comes from env, never from code.
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

execSync(
  "npx esbuild lib/rpcProxy.ts --bundle --platform=node --format=cjs --outfile=/tmp/rp33.cjs --log-level=error",
  { stdio: "inherit" },
);
const proxy = require("/tmp/rp33.cjs");

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

const PRIMARY = "https://api.devnet.solana.com";
const PROXY_URL = "https://yesno-rpc.escobarsanchez681.workers.dev";
const BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" });

function res(status, body) {
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

/** Stub fetch: behaviour per URL, records every call. */
function makeStub(primaryBehaviour) {
  const calls = [];
  const stub = async (input, init) => {
    const url = String(input);
    calls.push({ url, body: init && init.body });
    if (url === PRIMARY) return primaryBehaviour();
    if (url === PROXY_URL) return res(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { "solana-core": "4.4.2" } }));
    throw new Error(`unexpected url ${url}`);
  };
  return { stub, calls };
}

async function main() {
  console.log("== createFallbackFetch: primary healthy ==");
  {
    const { stub, calls } = makeStub(() => res(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { "solana-core": "4.4.2" } })));
    const f = proxy.createFallbackFetch(PROXY_URL, stub);
    const r = await f(PRIMARY, { method: "POST", body: BODY });
    check("primary 200 returns primary body", r.status === 200 && (await r.json()).result["solana-core"] === "4.4.2");
    check("proxy never called on healthy primary", calls.length === 1 && calls[0].url === PRIMARY);
  }
  {
    // A JSON-RPC error body with HTTP 200 is a real answer, not a failure.
    const { stub, calls } = makeStub(() =>
      res(200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } })),
    );
    const f = proxy.createFallbackFetch(PROXY_URL, stub);
    const r = await f(PRIMARY, { method: "POST", body: BODY });
    const b = await r.json();
    check("primary JSON-RPC error (HTTP 200) is returned as-is", r.status === 200 && b.error.code === -32602);
    check("proxy never called on JSON-RPC error", calls.length === 1);
  }

  console.log("== createFallbackFetch: primary fails, proxy saves it ==");
  for (const status of [429, 500, 502, 503, 504]) {
    const { stub, calls } = makeStub(() => res(status, "throttled"));
    const f = proxy.createFallbackFetch(PROXY_URL, stub);
    const r = await f(PRIMARY, { method: "POST", body: BODY });
    check(`primary ${status} -> proxy 200 returned`, r.status === 200 && (await r.json()).result["solana-core"] === "4.4.2");
    check(`primary ${status} -> proxy got the same body`, calls.length === 2 && calls[1].url === PROXY_URL && calls[1].body === BODY);
  }
  {
    const { stub, calls } = makeStub(() => { throw new Error("fetch failed"); });
    const f = proxy.createFallbackFetch(PROXY_URL, stub);
    const r = await f(PRIMARY, { method: "POST", body: BODY });
    check("primary network error -> proxy 200 returned", r.status === 200);
    check("primary network error -> proxy called once", calls.length === 2 && calls[1].url === PROXY_URL);
  }
  {
    // Non-retryable primary status: returned untouched, no fallback.
    const { stub, calls } = makeStub(() => res(400, "bad request"));
    const f = proxy.createFallbackFetch(PROXY_URL, stub);
    const r = await f(PRIMARY, { method: "POST", body: BODY });
    check("primary 400 is returned as-is", r.status === 400 && (await r.text()) === "bad request");
    check("proxy never called on primary 400", calls.length === 1);
  }
  {
    // Proxy also failing: its response passes through, no retry loop.
    const stub = async (input) => {
      if (String(input) === PRIMARY) return res(429, "throttled");
      return res(429, "proxy throttled");
    };
    const f = proxy.createFallbackFetch(PROXY_URL, stub);
    const r = await f(PRIMARY, { method: "POST", body: BODY });
    check("proxy 429 passes through (no loop)", r.status === 429 && (await r.text()) === "proxy throttled");
  }

  console.log("== createRpcConnection ==");
  {
    check("RPC_PROXY_URL is the yesno-rpc worker", proxy.RPC_PROXY_URL === PROXY_URL);
    const conn = proxy.createRpcConnection(PRIMARY);
    check("connection endpoint stays the primary RPC", conn.rpcEndpoint === PRIMARY);
    check("proxy URL is not the endpoint", conn.rpcEndpoint !== PROXY_URL);
  }

  console.log("== worker: method + origin allowlist ==");
  const worker = await import("../worker/rpc-worker.mjs");
  const upstreamCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    upstreamCalls.push({ url, body: init && init.body });
    return res(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: { "solana-core": "4.4.2" } }));
  };
  const ENV = { HELIUS_API_KEY: "test-key-never-real" };
  const post = (origin, body, method = "POST") =>
    worker.default.fetch(
      new Request("https://yesno-rpc.escobarsanchez681.workers.dev", {
        method,
        headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
        body: method === "POST" ? body : undefined,
      }),
      ENV,
    );
  try {
    {
      const r = await post("https://yesno-market.pages.dev", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getVersion" }));
      check("allowed origin + getVersion forwards to Helius", r.status === 200 && (await r.json()).result["solana-core"] === "4.4.2");
      check("upstream URL carries the key from env", upstreamCalls.length === 1 && upstreamCalls[0].url === "https://devnet.helius-rpc.com/?api-key=test-key-never-real");
      check("upstream got the request body verbatim", upstreamCalls[0].body === JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getVersion" }));
      check("response carries the app CORS origin", r.headers.get("Access-Control-Allow-Origin") === "https://yesno-market.pages.dev");
    }
    for (const m of ["getMultipleAccounts", "getBalance", "getTokenAccountBalance", "getLatestBlockhash", "getSignatureStatuses", "sendTransaction"]) {
      upstreamCalls.length = 0;
      const r = await post("https://yesno-market.pages.dev", JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: [] }));
      check(`allowed method ${m} forwards`, r.status === 200 && upstreamCalls.length === 1);
    }
    for (const m of ["getTransaction", "getSlot", "getAccountInfo", "getProgramAccounts", "simulateTransaction", "getBlockHeight"]) {
      upstreamCalls.length = 0;
      const r = await post("https://yesno-market.pages.dev", JSON.stringify({ jsonrpc: "2.0", id: 9, method: m }));
      const b = await r.json();
      check(`disallowed method ${m} -> 403 JSON-RPC error, no upstream call`, r.status === 403 && b.error && b.error.code === -32601 && b.id === 9 && upstreamCalls.length === 0);
    }
    {
      upstreamCalls.length = 0;
      const r = await post("https://yesno-market.pages.dev", JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "getVersion" },
        { jsonrpc: "2.0", id: 2, method: "getSlot" },
      ]));
      check("batch with one disallowed method is rejected whole", r.status === 403 && upstreamCalls.length === 0);
    }
    {
      upstreamCalls.length = 0;
      const r = await post("https://yesno-market.pages.dev", JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "getVersion" },
        { jsonrpc: "2.0", id: 2, method: "getBalance", params: ["11111111111111111111111111111111"] },
      ]));
      check("batch of only allowed methods forwards as one batch", r.status === 200 && upstreamCalls.length === 1);
    }
    {
      upstreamCalls.length = 0;
      const r = await post("https://evil.example", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }));
      check("wrong origin -> 403, no CORS header, no upstream call", r.status === 403 && r.headers.get("Access-Control-Allow-Origin") === null && upstreamCalls.length === 0);
    }
    {
      upstreamCalls.length = 0;
      const r = await post(null, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }));
      check("missing origin -> 403, no upstream call", r.status === 403 && upstreamCalls.length === 0);
    }
    {
      upstreamCalls.length = 0;
      const r = await post("https://yesno-market.pages.dev", "{not json", "POST");
      const b = await r.json();
      check("invalid JSON -> 400 parse error, no upstream call", r.status === 400 && b.error && b.error.code === -32700 && upstreamCalls.length === 0);
    }
    {
      const r = await post("https://yesno-market.pages.dev", "", "GET");
      check("GET -> 405", r.status === 405);
    }
    {
      const r = await worker.default.fetch(
        new Request("https://yesno-rpc.escobarsanchez681.workers.dev", {
          method: "OPTIONS",
          headers: { Origin: "https://yesno-market.pages.dev" },
        }),
        ENV,
      );
      check("OPTIONS preflight from the app -> 204 + CORS", r.status === 204 && r.headers.get("Access-Control-Allow-Origin") === "https://yesno-market.pages.dev");
    }
    {
      const r = await worker.default.fetch(
        new Request("https://yesno-rpc.escobarsanchez681.workers.dev", {
          method: "OPTIONS",
          headers: { Origin: "https://evil.example" },
        }),
        ENV,
      );
      check("OPTIONS preflight from elsewhere -> 403", r.status === 403);
    }
    {
      // Upstream failure passes through verbatim.
      globalThis.fetch = async () => res(429, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "rate limited" } }));
      const r = await post("https://yesno-market.pages.dev", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }));
      const b = await r.json();
      check("upstream 429 passes through verbatim", r.status === 429 && b.error && b.error.code === -32005);
      globalThis.fetch = async () => { throw new Error("boom"); };
      const r2 = await post("https://yesno-market.pages.dev", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }));
      check("upstream unreachable -> 502", r2.status === 502);
    }
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("== worker source hygiene ==");
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "worker", "rpc-worker.mjs"), "utf8");
    check("worker source has no literal API key", !/api-key=[A-Za-z0-9_-]{8,}/.test(src.replace("?api-key=${env.HELIUS_API_KEY}", "")));
    check("worker reads the key from env only", src.includes("env.HELIUS_API_KEY"));
    check("worker allowlists the exact app origin", src.includes('"https://yesno-market.pages.dev"'));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("TEST CRASHED", e);
  process.exit(1);
});
