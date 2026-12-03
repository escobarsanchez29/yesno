/**
 * Cross-tab balance ping (§32).
 *
 * The §31 browser test found: after claiming in the /positions tab
 * (balance 980.0 → 997.0), the header on the home/market tabs still
 * showed the old 980.0. Background tabs pause polling by design, and
 * the §26 visibility refresh can race a lagging RPC node and re-cache
 * the pre-trade balance — so a tab can sit on a stale balance until
 * its next focus event.
 *
 * The ping fixes it without touching polling: whenever a trade/claim/
 * sell verifies its post-trade balance (lib/walletStore.ts
 * refreshExpecting — the only path whose read is VERIFIED against the
 * expected balance), the tab writes a tiny ping to localStorage.
 * Other tabs hear it via the `storage` event (which fires only in
 * OTHER tabs, never in the writer) and adopt the verified balance
 * instantly — no RPC call, no throttle, no race.
 *
 * Why a SEPARATE key from the balance cache: fund()/refresh() also
 * write the balance cache, with UNVERIFIED reads that can come from a
 * lagging node (the §26 race). A ping is only ever written by
 * refreshExpecting after the read matched the expected post-trade
 * balance within tolerance, so a ping value is always a verified
 * balance — never a lagging node's guess.
 *
 * The ping carries the wallet's public key: the wallet identity is
 * shared through localStorage, but if one tab switched wallets
 * (importKey) while another still holds the old keypair in memory,
 * the other tab must not adopt a balance that belongs to a different
 * wallet. Adoption requires the pubkey to match this store's keypair.
 */

export interface BalancePing {
  usdc: number;
  sol: number;
  /** Unix ms when the ping was written. */
  at: number;
  /** Base58 public key of the wallet the balance belongs to. */
  pubkey: string;
}

export const BALANCE_PING_SUFFIX = ":balance-ping-v1";

/** Write a verified post-trade balance ping (refreshExpecting only). */
export function writeBalancePing(
  storageKey: string,
  balances: { usdc: number; sol: number },
  pubkey: string,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (!pubkey) return;
    const ping: BalancePing = {
      usdc: balances.usdc,
      sol: balances.sol,
      at: Date.now(),
      pubkey,
    };
    localStorage.setItem(storageKey + BALANCE_PING_SUFFIX, JSON.stringify(ping));
  } catch {
    // Storage full/blocked — the ping is an optimisation, never fatal.
  }
}

/** The latest ping, or null when there is none / it is malformed. */
export function readBalancePing(storageKey: string): BalancePing | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(storageKey + BALANCE_PING_SUFFIX);
    if (!raw) return null;
    const p = JSON.parse(raw) as BalancePing;
    if (!p || typeof p !== "object") return null;
    if (!Number.isFinite(p.usdc) || !Number.isFinite(p.sol) || p.usdc < 0 || p.sol < 0) return null;
    if (typeof p.at !== "number" || !Number.isFinite(p.at) || p.at <= 0) return null;
    if (typeof p.pubkey !== "string" || p.pubkey.length === 0) return null;
    return { usdc: p.usdc, sol: p.sol, at: p.at, pubkey: p.pubkey };
  } catch {
    return null;
  }
}

/**
 * Whether this tab should adopt the ping as its balance (§32). Adopt
 * only when the ping is NEWER than the balances this tab currently
 * holds (ping.at > balancesAt — a ping written after our last set is a
 * verified balance from a trade that happened after our last read)
 * and it belongs to the same wallet. A ping older than (or equal to)
 * our balances is ignored — our own read is at least as fresh.
 */
export function shouldAdoptPing(
  ping: BalancePing | null,
  balancesAt: number,
  pubkey: string,
): boolean {
  if (!ping) return false;
  if (!pubkey || ping.pubkey !== pubkey) return false;
  return ping.at > balancesAt;
}
