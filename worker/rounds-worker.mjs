/**
 * yesno-rounds — public read endpoint for the current BTC up/down
 * 15-minute round (§21 item 5).
 *
 * GET /        -> { "round": <current round JSON> | null,
 *                   "history": [<last 10 rounds, newest first>] }
 * GET /health  -> { "ok": true }
 *
 * The round JSON is written ONLY by scripts/btc-rounds.cjs through the
 * Cloudflare KV API — this Worker never accepts writes from the browser.
 * It is public read-only data (round number, market address, start price,
 * times), so CORS is open. No secrets, no Durable Object, no RPC calls.
 *
 * KV binding: ROUNDS (namespace `yesno-rounds`), keys `current` + `history`.
 * The history exists so a user who traded in an older round can still
 * find it on /positions and claim — the current round alone would hide
 * it the moment the next round starts.
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = {
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    };
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...headers, "content-type": "application/json" },
      });
    }
    if (url.pathname !== "/") {
      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { ...headers, "content-type": "application/json" },
      });
    }
    try {
      const [raw, rawHistory] = await Promise.all([
        env.ROUNDS.get("current"),
        env.ROUNDS.get("history"),
      ]);
      const round = raw ? JSON.parse(raw) : null;
      let history = [];
      try {
        const parsed = rawHistory ? JSON.parse(rawHistory) : [];
        if (Array.isArray(parsed)) history = parsed;
      } catch {
        history = [];
      }
      return new Response(JSON.stringify({ round, history }), {
        headers: { ...headers, "content-type": "application/json" },
      });
    } catch (e) {
      return new Response(JSON.stringify({ round: null, history: [], error: String(e) }), {
        status: 500,
        headers: { ...headers, "content-type": "application/json" },
      });
    }
  },
};
