/**
 * Price history for the simple line chart (F2).
 *
 * The chain only stores the CURRENT reserves — there is no on-chain price
 * history to read. So the app snapshots the YES chance in localStorage
 * while you watch a market (one point every 5 minutes at most, or sooner
 * when the price moved at least half a point). No account, no server.
 *
 * The chart is deliberately plain: a single line, no axes, no candlesticks,
 * no jargon — plus one sentence in plain words ("Up 3 points since this
 * morning"). If there is no history yet, the sentence falls back to the
 * market's 50% starting price, which is always true.
 */

export interface PricePoint {
  /** ms since epoch */
  t: number;
  /** YES chance, 0–100 */
  pct: number;
}

const KEY = (id: string) => `yesno-price-${id}`;
const MAX_POINTS = 400;
const MIN_GAP_MS = 5 * 60_000;
const MIN_MOVE = 0.5;

export function recordPrice(id: string, pct: number): void {
  try {
    const raw = localStorage.getItem(KEY(id));
    const pts: PricePoint[] = raw ? JSON.parse(raw) : [];
    const now = Date.now();
    const last = pts[pts.length - 1];
    if (
      last &&
      now - last.t < MIN_GAP_MS &&
      Math.abs(pct - last.pct) < MIN_MOVE
    ) {
      return;
    }
    pts.push({ t: now, pct });
    while (pts.length > MAX_POINTS) pts.shift();
    localStorage.setItem(KEY(id), JSON.stringify(pts));
  } catch {
    // Private mode / storage blocked: history just doesn't persist.
  }
}

export function getPricePoints(id: string): PricePoint[] {
  try {
    const raw = localStorage.getItem(KEY(id));
    if (!raw) return [];
    const pts = JSON.parse(raw) as PricePoint[];
    if (!Array.isArray(pts)) return [];
    return pts.filter(
      (p) =>
        p && typeof p.t === "number" && typeof p.pct === "number" &&
        Number.isFinite(p.pct),
    );
  } catch {
    return [];
  }
}

function fmtDelta(n: number): string {
  const a = Math.abs(n);
  return a < 10 ? a.toFixed(1) : String(Math.round(a));
}

/**
 * One plain sentence about how the price moved.
 * Compares with the first snapshot from today; if there is none yet,
 * compares with the market's 50% starting price.
 */
export function moveToday(
  points: PricePoint[],
  currentPct: number,
  seedPct: number,
): string {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const today = points.filter((p) => p.t >= startOfDay.getTime());
  const base = today.length > 0 ? today[0].pct : seedPct;
  const d = currentPct - base;
  if (Math.abs(d) < 0.5) {
    return `About the same as this morning — still around ${fmtDelta(currentPct)}%.`;
  }
  const ref = today.length > 0 ? "since this morning" : "from the 50% start";
  return d > 0
    ? `Up ${fmtDelta(d)} points ${ref}.`
    : `Down ${fmtDelta(d)} points ${ref}.`;
}
