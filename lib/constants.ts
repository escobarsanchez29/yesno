import { PublicKey } from "@solana/web3.js";

/**
 * YesNo — devnet constants. DEVNET ONLY: all money here is play money
 * (mock USDC + devnet SOL, both free from faucets). Never point this at
 * mainnet without a deliberate, reviewed change.
 */
export const RPC_URL =
  process.env.NEXT_PUBLIC_SOLANA_RPC || "https://api.devnet.solana.com";

export const PROGRAM_ID = new PublicKey(
  "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y",
);

/** Devnet mock USDC (mUSDC), 6 decimals. */
export const USDC_MINT = new PublicKey(
  "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
);

export const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

/** YesNo SOL drip Worker: 0.02 SOL once per new wallet (devnet only).
 * The Worker returns a signed transfer; the browser broadcasts it through
 * its own RPC connection (public RPCs block Cloudflare Workers, so the
 * Worker itself never calls an RPC). */
export const DRIP_URL = "https://yesno-drip.escobarsanchez681.workers.dev";
/** Below this SOL balance, the app asks the drip Worker for a top-up. */
export const DRIP_MIN_SOL = 0.005;

/** BTC up/down 15-minute rounds: the current round's pointer (§21 item 5).
 * Public read-only Worker + KV — scripts/btc-rounds.cjs publishes a new
 * round every ~15 min; the app reads it from here, so a new round never
 * needs a redeploy. */
export const ROUNDS_URL = "https://yesno-rounds.escobarsanchez681.workers.dev";

/** Reference pm-AMM app (same engine, different UI). */
export const REFERENCE_APP = "https://pm-amm-devnet.vercel.app";

export const EXPLORER_TX = (sig: string) =>
  `https://solscan.io/tx/${sig}?cluster=devnet`;
export const EXPLORER_ACCOUNT = (addr: string) =>
  `https://solscan.io/account/${addr}?cluster=devnet`;

/** Builder wallet that created + resolves the curated markets. */
export const BUILDER_WALLET = "FLj2hrK9YXj8XyWKZ6NX4Fk38tnFsNLq6dJMokvNewQw";
