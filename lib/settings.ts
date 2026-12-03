// §34 — real user preferences, persisted in localStorage.
//
// Every pref here genuinely changes behaviour somewhere in the app —
// there are no decorative controls. If a pref cannot be wired, it
// does not ship (see the settings page for the wiring table):
//   - slippageBps: the max slippage guard on every trade's minOutput
//     (market ticket Buy/Sell + /positions Sell). Default 1%.
//   - defaultAmount: the amount the trade ticket starts with, in play
//     coins (the manual amount input's initial value + the preselected
//     chip). Default 10.
//   - requireConfirm: when on, the Buy button asks once ("Tap again to
//     confirm") before sending — a second tap is the confirmation.
//     Default on: a trade moves real (play) money and is hard to undo.
//   - hideResolved: when on, resolved markets are hidden from the home
//     feed list (they still show on /positions until claimed).
//     Default off.
//
// Storage is localStorage only (no account, no server). Reads are
// guarded so a corrupt / foreign value can never crash a render:
// loadSettings() always returns a valid Settings object.
"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

export const SETTINGS_KEY = "yesno-settings-v1";

export interface Settings {
  /** Max slippage for a trade, in basis points (100 = 1%). */
  slippageBps: number;
  /** Trade ticket's starting amount, in play coins. */
  defaultAmount: number;
  /** Ask once before sending a Buy (two-tap confirm). */
  requireConfirm: boolean;
  /** Hide resolved markets from the home feed. */
  hideResolved: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  slippageBps: 100,
  defaultAmount: 10,
  requireConfirm: true,
  hideResolved: false,
};

/** Slippage presets offered on the settings page (percent). */
export const SLIPPAGE_PRESETS = [0.1, 0.5, 1, 2];
/** Default-amount presets offered on the settings page (coins). */
export const AMOUNT_PRESETS = [10, 25, 50, 100];
/** Slippage bounds: 0.1% .. 50%. */
export const SLIPPAGE_MIN_BPS = 10;
export const SLIPPAGE_MAX_BPS = 5000;
/** Default-amount bounds: 1 .. 1000 coins. */
export const AMOUNT_MIN = 1;
export const AMOUNT_MAX = 1000;

const clampInt = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Math.round(v)));

/** Validate one field at a time (used by the settings page inputs). */
export function coerceSlippageBps(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.slippageBps;
  return clampInt(n, SLIPPAGE_MIN_BPS, SLIPPAGE_MAX_BPS);
}

export function coerceDefaultAmount(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.defaultAmount;
  return clampInt(n, AMOUNT_MIN, AMOUNT_MAX);
}

/** Parse + validate a stored settings object. Unknown / out-of-range
 * fields fall back to their defaults — a corrupt entry can never
 * produce an invalid Settings object. */
export function parseSettings(raw: unknown): Settings {
  const o = (raw ?? {}) as Partial<Settings>;
  return {
    slippageBps: coerceSlippageBps(o.slippageBps),
    defaultAmount: coerceDefaultAmount(o.defaultAmount),
    requireConfirm: typeof o.requireConfirm === "boolean" ? o.requireConfirm : DEFAULT_SETTINGS.requireConfirm,
    hideResolved: typeof o.hideResolved === "boolean" ? o.hideResolved : DEFAULT_SETTINGS.hideResolved,
  };
}

export function loadSettings(storage?: Pick<Storage, "getItem">): Settings {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = s?.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return parseSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(
  settings: Settings,
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    s?.setItem(SETTINGS_KEY, JSON.stringify(parseSettings(settings)));
  } catch {
    // Storage full/blocked — settings just do not persist this session.
  }
}

// ---- React hook (shared store, cross-tab via the storage event) --------

let current: Settings = loadSettings();
const listeners = new Set<() => void>();
let listening = false;

function emit() {
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!listening && typeof window !== "undefined") {
    listening = true;
    window.addEventListener("storage", (e) => {
      if (e.key === SETTINGS_KEY) {
        current = loadSettings();
        emit();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): Settings {
  return current;
}

function getServerSnapshot(): Settings {
  return DEFAULT_SETTINGS;
}

/**
 * Live settings for the whole app. `update` merges a patch, persists
 * it, and re-renders every subscriber (ticket, /positions, home feed).
 */
export function useSettings(): { settings: Settings; update: (patch: Partial<Settings>) => void } {
  const settings = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const update = useCallback((patch: Partial<Settings>) => {
    current = parseSettings({ ...current, ...patch });
    saveSettings(current);
    emit();
  }, []);
  // Load the stored value once on the client (server render uses the
  // defaults, then the real value arrives before paint matters — the
  // ticket reads settings again at mount for its initial amount).
  useEffect(() => {
    const stored = loadSettings();
    if (JSON.stringify(stored) !== JSON.stringify(current)) {
      current = stored;
      emit();
    }
  }, []);
  return { settings, update };
}
