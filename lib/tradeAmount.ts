// §34 — the manual trade-ticket amount: parsing, validation and the
// raw-unit conversion, as pure functions (regression-tested).
//
// The ticket keeps the input as TEXT (so "7." stays typed while the
// user is typing it) and derives a NUMBER from it. The chips write the
// text; typing overrides the chips; tapping a chip after typing fills
// the input with the chip's value. Everything downstream — the "To
// win" preview, "You get about", the fee line and the Buy button —
// reads the derived number, so all of them follow the typed value.
//
// Fractional coins work end to end: 7.5 coins = 7,500,000 raw 6-dp
// units. The chain only accepts whole raw units, so toRawCoins floors
// to 6 decimals (7.1234567 → 7.123456 coins on-chain); the preview
// uses the same floored value, so the preview and the execution can
// never disagree by more than a millionth of a coin.

export interface AmountCheck {
  /** The parsed amount in coins, or null when the text is not a number. */
  value: number | null;
  /** Inline error to show under the input, or null when valid. */
  error: string | null;
}

/** Parse the typed text. Empty / non-numeric text is invalid. */
export function parseAmountInput(text: string): number | null {
  const t = text.trim();
  if (t === "") return null;
  // Only a plain decimal number: no commas, no currency, no signs.
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
}

/**
 * Validate the typed amount against the wallet balance. Returns the
 * parsed value + the exact inline message to show (null when valid).
 * `balance` is the play-coin balance, or null when it is not known
 * yet — an unknown balance cannot fail the check (the Buy button's
 * own balance gate still applies).
 */
export function checkAmount(text: string, balance: number | null): AmountCheck {
  const value = parseAmountInput(text);
  if (value === null) return { value: null, error: "Enter an amount — a number of play coins." };
  if (value <= 0) return { value, error: "Enter an amount more than 0." };
  if (balance !== null && value > balance) {
    return {
      value,
      error: `That is more than your balance of ${balance.toFixed(1)} coins — pick a smaller amount.`,
    };
  }
  return { value, error: null };
}

/** Coins → raw 6-dp units for the quote + the swap send. Floors so a
 * value with more than 6 decimals never reaches the chain as a
 * fraction of a raw unit. */
export function toRawCoins(amount: number): number {
  return Math.floor(amount * 1_000_000);
}

/** Raw 6-dp units → coins (for display). */
export function fromRawCoins(raw: number): number {
  return raw / 1_000_000;
}

/**
 * §37 — the ticket's amount follows the default-amount setting until
 * the user edits it. The ticket's useState initializer runs on the
 * FIRST render — and during hydration that render still sees the
 * SERVER settings snapshot (lib/settings getServerSnapshot returns the
 * defaults, defaultAmount 10); the stored setting (e.g. 25) only
 * arrives after hydration, when the initializer has already run once
 * and will never run again. So a fresh load always started at 10
 * while a client-side navigation (settings already loaded when the
 * ticket mounted) started at 25 — the §36 click-test's round ticket
 * at 10 vs the btc-65k ticket at 25. The ticket re-reads the setting
 * while untouched; the first chip tap or keystroke marks it touched
 * and the user's own amount is never overwritten.
 */
export function defaultAmountText(
  amountText: string,
  defaultAmount: number,
  touched: boolean,
): string {
  return touched ? amountText : String(defaultAmount);
}
