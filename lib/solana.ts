import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";
import { PROGRAM_ID, RPC_URL, USDC_MINT } from "./constants";
import { createRpcConnection } from "./rpcProxy";
import { fetchMarkets, marketState, type MarketState } from "./pm-amm-helpers";

export type { MarketState };
export type { MarketAccount };

let _conn: Connection | null = null;
export function getConnection(): Connection {
  // §33: the HTTP transport falls back to the Helius proxy when the
  // public RPC 429s / 5xx / fails at the network level.
  if (!_conn) _conn = createRpcConnection(RPC_URL);
  return _conn;
}

let _readClient: PmAmmClient | null = null;
export function getReadClient(): PmAmmClient {
  if (!_readClient) {
    _readClient = PmAmmClient.readOnly(getConnection(), PROGRAM_ID, USDC_MINT);
  }
  return _readClient;
}

export interface MarketView {
  pda: PublicKey;
  account: MarketAccount;
  state: MarketState;
  /** YES chance as a percent, 0–100. */
  yesPct: number;
}

/** Read a batch of markets in ONE RPC call (public devnet RPC rate-limits). */
export async function fetchMarketViews(pdas: PublicKey[]): Promise<(MarketView | null)[]> {
  const client = getReadClient();
  const accounts = await fetchMarkets(client, pdas);
  return accounts.map((account, i) => {
    if (!account) return null;
    const state = marketState(account);
    return { pda: pdas[i], account, state, yesPct: state.price * 100 };
  });
}

export interface Position {
  yes: number;
  no: number;
  usdc: number;
}

/** YES / NO / mUSDC balances of a wallet for one market (one batched call). */
export async function fetchPosition(
  market: PublicKey,
  owner: PublicKey,
): Promise<Position> {
  const conn = getConnection();
  const client = getReadClient();
  const atas = [
    getAssociatedTokenAddressSync(client.yesMint(market), owner),
    getAssociatedTokenAddressSync(client.noMint(market), owner),
    getAssociatedTokenAddressSync(USDC_MINT, owner),
  ];
  const res = await conn.getMultipleAccountsInfo(atas);
  const parse = (i: number): number => {
    const acc = res[i];
    if (!acc) return 0;
    // SPL token account layout: amount is a u64 at byte offset 64.
    const raw = acc.data.readBigUInt64LE(64);
    return Number(raw) / 1_000_000;
  };
  return { yes: parse(0), no: parse(1), usdc: parse(2) };
}

export interface PositionView {
  id: string;
  yes: number;
  no: number;
}

/**
 * YES / NO balances for every market in one or two batched RPC calls
 * (getMultipleAccountsInfo takes up to 100 accounts per call).
 * Powers the "My positions" page — one round trip instead of one per market.
 */
export async function fetchAllPositions(
  owner: PublicKey,
  markets: { id: string; pda: PublicKey }[],
): Promise<PositionView[]> {
  const conn = getConnection();
  const client = getReadClient();
  const atas: PublicKey[] = [];
  const index: { id: string; side: "yes" | "no" }[] = [];
  for (const m of markets) {
    atas.push(getAssociatedTokenAddressSync(client.yesMint(m.pda), owner));
    index.push({ id: m.id, side: "yes" });
    atas.push(getAssociatedTokenAddressSync(client.noMint(m.pda), owner));
    index.push({ id: m.id, side: "no" });
  }
  const out = new Map<string, { yes: number; no: number }>();
  const CHUNK = 90;
  for (let i = 0; i < atas.length; i += CHUNK) {
    const res = await conn.getMultipleAccountsInfo(atas.slice(i, i + CHUNK));
    res.forEach((acc, j) => {
      const { id, side } = index[i + j];
      const amt = acc ? Number(acc.data.readBigUInt64LE(64)) / 1_000_000 : 0;
      const cur = out.get(id) ?? { yes: 0, no: 0 };
      cur[side] = amt;
      out.set(id, cur);
    });
  }
  return markets.map((m) => ({ id: m.id, ...(out.get(m.id) ?? { yes: 0, no: 0 }) }));
}

/** Seconds left, humanised ("2d 4h", "37m", "12s", "Ended"). §24: the
 * input is often a float (endsAt − Date.now()/1000) — floor it first,
 * or the seconds print raw ("12m 54.06100010871887s left"). */
export function timeLeft(secondsLeft: number): string {
  const whole = Math.floor(secondsLeft);
  if (whole <= 0) return "Ended";
  const d = Math.floor(whole / 86400);
  const h = Math.floor((whole % 86400) / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (d > 0) return `${d}d ${h}h left`;
  if (h > 0) return `${h}h ${m}m left`;
  if (m > 0) return `${m}m ${s}s left`;
  return `${s}s left`;
}

export function fmtPct(pct: number): string {
  return `${pct.toFixed(pct < 10 || pct > 90 ? 1 : 0)}%`;
}
