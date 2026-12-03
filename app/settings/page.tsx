// §34 — Settings. Every control here genuinely changes behaviour
// (see lib/settings.ts for the wiring table); there is nothing
// decorative on this page. Changes save immediately to localStorage
// and apply everywhere at once.
"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  AMOUNT_MAX,
  AMOUNT_MIN,
  AMOUNT_PRESETS,
  SLIPPAGE_MAX_BPS,
  SLIPPAGE_MIN_BPS,
  SLIPPAGE_PRESETS,
  useSettings,
} from "../../lib/settings";

export default function SettingsPage() {
  const { settings, update } = useSettings();
  // Custom-input text is local state so typing "1." does not snap
  // back while the user is still typing; it commits on blur / Enter.
  const [customSlippage, setCustomSlippage] = useState("");
  const [customAmount, setCustomAmount] = useState("");
  const [slippageMsg, setSlippageMsg] = useState<string | null>(null);
  const [amountMsg, setAmountMsg] = useState<string | null>(null);

  // Keep the custom fields in sync when the setting changes elsewhere
  // (e.g. a preset chip, or another tab).
  useEffect(() => {
    setCustomSlippage("");
  }, [settings.slippageBps]);
  useEffect(() => {
    setCustomAmount("");
  }, [settings.defaultAmount]);

  const slippagePct = settings.slippageBps / 100;
  const slippageIsPreset = SLIPPAGE_PRESETS.includes(slippagePct);
  const amountIsPreset = AMOUNT_PRESETS.includes(settings.defaultAmount);

  const commitSlippage = () => {
    const t = customSlippage.trim();
    if (t === "") return;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) {
      setSlippageMsg("Enter a number more than 0, e.g. 1.5.");
      return;
    }
    if (n < SLIPPAGE_MIN_BPS / 100 || n > SLIPPAGE_MAX_BPS / 100) {
      setSlippageMsg(
        `Slippage must be between ${SLIPPAGE_MIN_BPS / 100}% and ${SLIPPAGE_MAX_BPS / 100}%.`,
      );
      return;
    }
    setSlippageMsg(null);
    update({ slippageBps: Math.round(n * 100) });
  };

  const commitAmount = () => {
    const t = customAmount.trim();
    if (t === "") return;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) {
      setAmountMsg("Enter a whole number of coins more than 0.");
      return;
    }
    if (n < AMOUNT_MIN || n > AMOUNT_MAX) {
      setAmountMsg(`Amount must be between ${AMOUNT_MIN} and ${AMOUNT_MAX} coins.`);
      return;
    }
    setAmountMsg(null);
    update({ defaultAmount: Math.round(n) });
  };

  return (
    <main>
      <p>
        <Link href="/">← All markets</Link>
      </p>
      <h1 style={{ fontSize: 28, lineHeight: 1.25, margin: "8px 0" }}>Settings</h1>
      <p className="small">
        Saved on this device right away — no account, nothing to submit.
      </p>

      <section className="card">
        <h2>Slippage tolerance</h2>
        <p className="small">
          The most a trade price may move against you between the quote
          and the trade. If the price moves more than this, the trade
          fails instead of giving you less than quoted. Applies to every
          Buy and Sell, on market pages and on My positions.
        </p>
        <div className="chips" role="group" aria-label="Slippage tolerance">
          {SLIPPAGE_PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              className={`chip${slippagePct === p ? " on" : ""}`}
              onClick={() => {
                setSlippageMsg(null);
                update({ slippageBps: Math.round(p * 100) });
              }}
            >
              {p}%
            </button>
          ))}
        </div>
        <p className="small" style={{ marginBottom: 4 }}>
          <label htmlFor="slippage-custom">Custom slippage (%)</label>
        </p>
        <div className="input-row">
          <input
            id="slippage-custom"
            className="text-input"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder={slippageIsPreset ? `${slippagePct}` : "e.g. 1.5"}
            value={customSlippage}
            onChange={(e) => {
              setCustomSlippage(e.target.value);
              setSlippageMsg(null);
            }}
            onBlur={commitSlippage}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            aria-describedby="slippage-now"
          />
          <span className="small" id="slippage-now">
            Now: <strong>{slippagePct}%</strong>
          </span>
        </div>
        {slippageMsg && (
          <p className="error" role="alert">
            {slippageMsg}
          </p>
        )}
      </section>

      <section className="card">
        <h2>Default trade amount</h2>
        <p className="small">
          The amount the trade ticket starts with on every market — the
          manual amount box and the preselected chip. You can still
          change it on any ticket.
        </p>
        <div className="chips" role="group" aria-label="Default trade amount">
          {AMOUNT_PRESETS.map((a) => (
            <button
              key={a}
              type="button"
              className={`chip${settings.defaultAmount === a ? " on" : ""}`}
              onClick={() => {
                setAmountMsg(null);
                update({ defaultAmount: a });
              }}
            >
              {a} coins
            </button>
          ))}
        </div>
        <p className="small" style={{ marginBottom: 4 }}>
          <label htmlFor="amount-custom">Custom amount (coins)</label>
        </p>
        <div className="input-row">
          <input
            id="amount-custom"
            className="text-input"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder={amountIsPreset ? `${settings.defaultAmount}` : "e.g. 7"}
            value={customAmount}
            onChange={(e) => {
              setCustomAmount(e.target.value);
              setAmountMsg(null);
            }}
            onBlur={commitAmount}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
            aria-describedby="amount-now"
          />
          <span className="small" id="amount-now">
            Now: <strong>{settings.defaultAmount} coins</strong>
          </span>
        </div>
        {amountMsg && (
          <p className="error" role="alert">
            {amountMsg}
          </p>
        )}
      </section>

      <section className="card">
        <h2>Confirm before buying</h2>
        <p className="small">
          When this is on, the Buy button asks once — tap it a second
          time to send the trade. When it is off, one tap buys right
          away. Sell and Claim always send on one tap.
        </p>
        <p>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={settings.requireConfirm}
              onChange={(e) => update({ requireConfirm: e.target.checked })}
            />{" "}
            Ask before buying
          </label>
        </p>
      </section>

      <section className="card">
        <h2>Hide resolved markets</h2>
        <p className="small">
          When this is on, markets whose result is already decided are
          hidden from the home feed. They still show on My positions
          until you claim them.
        </p>
        <p>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={settings.hideResolved}
              onChange={(e) => update({ hideResolved: e.target.checked })}
            />{" "}
            Hide resolved markets on the home feed
          </label>
        </p>
      </section>

      <p>
        <button
          type="button"
          className="chip"
          onClick={() =>
            update({
              slippageBps: 100,
              defaultAmount: 10,
              requireConfirm: true,
              hideResolved: false,
            })
          }
        >
          Reset to defaults
        </button>{" "}
        <Link href="/" className="chip" style={{ display: "inline-block", textDecoration: "none" }}>
          Back to the markets →
        </Link>
      </p>
    </main>
  );
}
