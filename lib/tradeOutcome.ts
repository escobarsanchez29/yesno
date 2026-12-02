/**
 * §29 — verify a trade's outcome on-chain before declaring failure.
 *
 * The round-14 browser test showed the dangerous case: the first Buy
 * click reported "failed to get balance of account … 429" even though
 * the swap had LANDED (16.8 YES shares). Two distinct failure modes
 * need two different answers:
 *
 * 1. The swap itself resolved (sendAndConfirm returned a signature).
 *    The trade DEFINITELY landed — a later balance-read failure must
 *    never overwrite that success. Callers set the success notice
 *    from the swap and keep the balance refresh in a separate,
 *    non-throwing step (see lib/walletStore.ts refreshExpecting).
 *
 * 2. The swap call THREW (sendAndConfirm failed or its confirmation
 *    timed out — e.g. the RPC 429-stormed while confirming). The trade
 *    MAY still have landed. Before showing an error, compare the
 *    on-chain position before and after: if the shares grew by about
 *    the quoted amount, the trade landed and the UI must say so — the
 *    user must never be told to retry a trade that already went
 *    through (a blind retry would double-buy).
 *
 * This module holds the pure comparison for mode 2, so it can be
 * regression-tested in Node (scripts/test-trade-refresh-29.cjs).
 * `before` / `after` are { yes, no } share balances in whole shares.
 */
export type SideShares = { yes: number; no: number };

/** Did the position grow by about the quoted shares? A 10% tolerance
 * covers rounding and a trade landing between the two reads. */
export function tradeLanded(
  before: SideShares,
  after: SideShares | null,
  side: "yes" | "no",
  expectedShares: number,
): boolean {
  if (!after) return false;
  const gained = side === "yes" ? after.yes - before.yes : after.no - before.no;
  if (expectedShares <= 0) return gained > 0;
  return gained >= expectedShares * 0.9;
}
