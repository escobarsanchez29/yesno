/**
 * Resolved-state latch (§31).
 *
 * The §30 click-test proved a real correctness bug: /positions showed
 * round 17 resolved ("You won 16.0 coins") at 09:44:20 WITA, then BACK
 * to "awaiting resolution / 19.8 coins" at ~09:45, then resolved again
 * at 09:45:42. A user watching sees their win vanish and reappear.
 *
 * Resolution is PERMANENT on-chain — a market account's `resolved` /
 * `winningSide` never flips back once the resolve tx lands. So any
 * later display of "unresolved" for that market is a READ artefact,
 * never the truth. There are three ways the artefact arises, all
 * proven possible from the code (see the §31 build-log entry):
 *   (a) an older poll tick's slow response lands AFTER a newer tick's
 *       resolved view and overwrites it (no sequence guard — a focus
 *       refresh can start a concurrent tick);
 *   (b) a lagging load-balanced devnet node returns the pre-resolution
 *       account state for a read issued after the resolve tx;
 *   (c) the view is simply MISSING — a fresh load shows the frozen
 *       "awaiting" row until the first views poll lands, and at
 *       rollover the round row's id flips ("btc-updown-15m" →
 *       "btc-updown-15m#N") so the view map (keyed by row id) has no
 *       entry for the new id until the next successful poll.
 * The latch fixes all three at the display layer: once a market's
 * on-chain account has been observed resolved with a winner, this
 * browser never renders it as unresolved again.
 *
 * Keyed by MARKET PDA (like the frozen values, §25) — never by row
 * id, which flips at rollover. Persisted in localStorage, so a reload
 * also shows the win from the first render, before the first views
 * poll lands. Only ever fed by on-chain views (`resolved` + a
 * non-null `winner` from lib/pm-amm-helpers.ts `marketState` — the
 * single source of truth, §27); never by a price, never by the Worker
 * history (the card already falls back to the Worker record for
 * display, and the latch must not launder a second-hand outcome into
 * a first-hand one).
 *
 * The latch never invents a resolution: with no latch entry and an
 * unresolved view, the market is unresolved. It only ever preserves
 * an observed one. After a claim the row disappears anyway (the
 * positions read returns zero shares), so a latched win can never
 * keep a claimed row visible.
 */

export type ResolvedWinner = "yes" | "no";

const KEY = "yesno-resolved-v1";
/** Cap the map so one browser never grows it without bound. */
const MAX_ENTRIES = 50;

interface LatchedEntry {
  winner: ResolvedWinner;
  /** Unix ms when the resolution was first observed. */
  at: number;
}

/** In-memory cache, lazily loaded from localStorage on first use. */
let cache: Record<string, LatchedEntry> | null = null;

function loadCache(): Record<string, LatchedEntry> {
  if (cache) return cache;
  cache = {};
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const raw = window.localStorage.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, LatchedEntry>;
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && (v.winner === "yes" || v.winner === "no")) {
              cache[k] = { winner: v.winner, at: typeof v.at === "number" ? v.at : 0 };
            }
          }
        }
      }
    }
  } catch {
    // Storage unavailable or corrupt — the in-memory latch still
    // covers this session; only the cross-reload benefit is lost.
  }
  return cache;
}

function saveCache(): void {
  if (!cache) return;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const keys = Object.keys(cache);
      const trimmed: Record<string, LatchedEntry> = {};
      for (const k of keys.slice(-MAX_ENTRIES)) trimmed[k] = cache[k];
      window.localStorage.setItem(KEY, JSON.stringify(trimmed));
    }
  } catch {
    // Storage full or unavailable — the in-memory latch still holds.
  }
}

/** The latched winner for a market PDA, or null when no resolution has
 * been observed for it yet. */
export function getLatchedWinner(pda: string): ResolvedWinner | null {
  if (!pda) return null;
  return loadCache()[pda]?.winner ?? null;
}

/**
 * Record an observed on-chain resolution. Returns true when the stored
 * map actually changed. A later authoritative read wins if it ever
 * disagrees (it cannot — winningSide is fixed on-chain — but a latch
 * must never freeze a corrupt first read forever).
 */
export function recordResolved(pda: string, winner: ResolvedWinner): boolean {
  if (!pda || (winner !== "yes" && winner !== "no")) return false;
  const c = loadCache();
  if (c[pda]?.winner === winner) return false;
  c[pda] = { winner, at: Date.now() };
  saveCache();
  return true;
}

/**
 * The ONE shared derivation of a market's outcome (§31) — used by
 * /positions, the home "Your picks" slip and the market page, so the
 * three surfaces can never disagree about whether a market is
 * resolved again. A live resolved view wins (freshest authoritative
 * read); otherwise the latch stands in for a missing / stale /
 * regressed view. With neither, the market is unresolved — the latch
 * never invents a resolution.
 */
export function effectiveOutcome(
  viewResolved: boolean,
  viewWinner: ResolvedWinner | null,
  pda: string,
): { resolved: boolean; winner: ResolvedWinner | null } {
  if (viewResolved) return { resolved: true, winner: viewWinner };
  const latched = getLatchedWinner(pda);
  return { resolved: latched !== null, winner: latched };
}
