/**
 * §40 — user-facing error text for trade/claim failures.
 *
 * The §39 click-test (4 Dec 00:45–00:52) showed a failed claim
 * surfacing this to the user:
 *
 *   "failed to get info about account 38G3s1cNZ1iFYvVyPDbFMHwYsNfWeJ5qXmSgTrsznLR7: TypeError: Failed to fetch"
 *
 * — an internal account address plus a TypeError, in the round-page
 * error box. Raw error strings must NEVER reach the UI on a trade or
 * claim path: the RPC, the SDK and web3.js all embed internal
 * addresses, method names and error-class names in their messages.
 *
 * Every error shown to the user goes through friendlyErrorMessage(),
 * which maps it to one short plain sentence and NEVER includes the
 * raw message, an address, an "Error"/"TypeError" name, or stack
 * text. The raw error is still logged to the console by the caller
 * where that already happens (positions reads), so debugging is not
 * lost — it is just never rendered.
 *
 * Pure, so scripts/test-round-40.cjs can drive it without React.
 */

/** The network did not answer (fetch failure, timeout, RPC read). */
export const NETWORK_ERROR_MESSAGE =
  "The network didn't answer just now — try again in a moment.";
/** The shared RPC is throttling (429 / rate limit). */
export const BUSY_ERROR_MESSAGE =
  "The network is busy right now — try again in a moment.";
/** The wallet rejected the transaction (or the user cancelled it). */
export const CANCELLED_ERROR_MESSAGE =
  "The transaction was cancelled — nothing was sent.";
/** The payout was already taken. */
export const ALREADY_CLAIMED_MESSAGE =
  "This was already claimed — nothing left to claim here.";
/** Not enough funds for the transaction. */
export const INSUFFICIENT_FUNDS_MESSAGE =
  "Not enough funds for this — check your balance and try again.";
/** Fallback for anything unrecognised — still plain, still no raw text. */
export const GENERIC_ERROR_MESSAGE =
  "Something went wrong — try again in a moment.";

/**
 * Map any thrown value to the one short sentence the user sees.
 * Classification is by keyword only; the raw message is never
 * returned, so no address or error-class name can leak through.
 */
export function friendlyErrorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  const msg = raw.toLowerCase();
  if (
    /user rejected|rejected the request|user denied|user cancelled|transaction cancelled|\bcancelled\b|\bdenied\b/.test(
      msg,
    )
  ) {
    return CANCELLED_ERROR_MESSAGE;
  }
  if (/already claimed|already redeemed|already been claimed/.test(msg)) {
    return ALREADY_CLAIMED_MESSAGE;
  }
  if (/insufficient/.test(msg)) {
    return INSUFFICIENT_FUNDS_MESSAGE;
  }
  if (/429|too many requests|rate limit|rate-limit/.test(msg)) {
    return BUSY_ERROR_MESSAGE;
  }
  if (
    /failed to fetch|fetch failed|network|timeout|timed out|econn|socket|rpc|failed to get|connection|fetch/.test(
      msg,
    )
  ) {
    return NETWORK_ERROR_MESSAGE;
  }
  return GENERIC_ERROR_MESSAGE;
}
