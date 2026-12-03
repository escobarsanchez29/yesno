/**
 * Mini price sparkline for the "Market of the day" hero (§21 item 2e).
 * Same data as the detail chart (locally recorded points, lib/priceHistory)
 * but compact: a single line, no axes, colour follows the leading side.
 * Renders nothing when there are fewer than 2 points — the hero then
 * shows the plain "history builds while you watch" note instead.
 */
"use client";

import { useId } from "react";
import type { PricePoint } from "./priceHistory";

export function Sparkline({
  points,
  current,
  width = 560,
  height = 64,
}: {
  points: PricePoint[];
  current: number;
  width?: number;
  height?: number;
}) {
  const gid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const all = [...points, { t: Date.now(), pct: current }];
  if (all.length < 2) return null;
  const vals = all.map((p) => p.pct);
  let lo = Math.min(...vals) - 1;
  let hi = Math.max(...vals) + 1;
  if (hi - lo < 4) {
    const mid = (hi + lo) / 2;
    lo = mid - 2;
    hi = mid + 2;
  }
  const W = width;
  const H = height;
  const x = (i: number) => (all.length === 1 ? W / 2 : (i / (all.length - 1)) * W);
  const y = (v: number) => H - 6 - ((v - lo) / (hi - lo)) * (H - 12);
  const line = all.map((p, i) => `${x(i).toFixed(1)},${y(p.pct).toFixed(1)}`).join(" ");
  const color = current >= 50 ? "#059669" : "#e11d48";
  const area = `M ${x(0).toFixed(1)},${H} L ${all
    .map((p, i) => `${x(i).toFixed(1)},${y(p.pct).toFixed(1)}`)
    .join(" L ")} L ${x(all.length - 1).toFixed(1)},${H} Z`;
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${W} ${H}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
      role="img"
      aria-label={`YES chance sparkline, now ${current.toFixed(1)} percent`}
    >
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.22" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gid})`} />
      <polyline
        points={line}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
