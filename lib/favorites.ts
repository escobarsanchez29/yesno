// §34 — market favourites: a star on each market card, persisted.
//
// A favourite is just a market id in localStorage. The home feed reads
// them to offer a "Favorites" filter chip; the chip composes with the
// category filter, the search box and the sort control (all four filter
// the same list — see lib/marketDiscovery.ts).
"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

export const FAVORITES_KEY = "yesno-favorites-v1";
const MAX_FAVORITES = 200;

export function parseFavorites(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === "string" && v.length > 0 && v.length <= 80 && !out.includes(v)) {
      out.push(v);
      if (out.length >= MAX_FAVORITES) break;
    }
  }
  return out;
}

export function loadFavorites(storage?: Pick<Storage, "getItem">): string[] {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    const raw = s?.getItem(FAVORITES_KEY);
    if (!raw) return [];
    return parseFavorites(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveFavorites(
  ids: string[],
  storage?: Pick<Storage, "setItem">,
): void {
  try {
    const s = storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    s?.setItem(FAVORITES_KEY, JSON.stringify(parseFavorites(ids)));
  } catch {
    // Storage full/blocked — favourites just do not persist this session.
  }
}

/** Toggle one id: returns the new list (pure — the test covers it). */
export function toggleFavorite(ids: string[], id: string): string[] {
  if (!id) return ids;
  if (ids.includes(id)) return ids.filter((x) => x !== id);
  return [...ids, id].slice(0, MAX_FAVORITES);
}

// ---- React hook (shared store, cross-tab via the storage event) --------

let current: string[] = loadFavorites();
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
      if (e.key === FAVORITES_KEY) {
        current = loadFavorites();
        emit();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): string[] {
  return current;
}

function getServerSnapshot(): string[] {
  return [];
}

/** Live favourites + a toggle. Every subscriber re-renders on change. */
export function useFavorites(): {
  favorites: string[];
  isFavorite: (id: string) => boolean;
  toggle: (id: string) => void;
} {
  const favorites = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const toggle = useCallback((id: string) => {
    current = toggleFavorite(current, id);
    saveFavorites(current);
    emit();
  }, []);
  useEffect(() => {
    const stored = loadFavorites();
    if (JSON.stringify(stored) !== JSON.stringify(current)) {
      current = stored;
      emit();
    }
  }, []);
  const isFavorite = useCallback((id: string) => favorites.includes(id), [favorites]);
  return { favorites, isFavorite, toggle };
}
