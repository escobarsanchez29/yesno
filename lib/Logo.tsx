"use client";

/**
 * YesNo brand logo v3 (§34 Part 2, 3 Dec 2026) — a modern "duality tile",
 * replacing the v2 glossy split-coin. Nozi's verdict on v2: the coin read
 * as tacky ("norak") — the big gloss ellipse + coin rim looked like a
 * cheap 3D render, not a premium mark.
 *
 * Construction (48×48 viewBox, one squircle tile):
 * - Tile: rounded squircle, corner radius 13, inset 4 (path `M17 4 H31
 *   Q44 4 44 17 V31 Q44 44 31 44 H17 Q4 44 4 31 V17 Q4 4 17 4 Z`).
 * - Split: the tile is YES (soft emerald #6ee7b7→#34d399) on the LEFT and
 *   NO (soft rose #fda4af→#fb7185) on the RIGHT, divided by a DIAGONAL
 *   seam slanting from (27,4) to (21,44) — the slant is the only motion
 *   in the mark, a rising/falling market in one line. A crisp 2px white
 *   seam stroke sits on the diagonal. Never flip the halves: emerald
 *   left, rose right.
 * - Depth WITHOUT gloss: a flat top sheen (white 0.22→0 linear gradient
 *   over the top 40%, clipped to the tile) + a faint bottom shade
 *   (ink 0→0.10 over the bottom 25%) + a 1px white rim. No ellipse
 *   highlight, no coin rim, no drop shadow inside the SVG — the page
 *   gives the mark one soft CSS drop-shadow instead (.logo-brand svg).
 * - Glyphs at size >= 24: a white check on the emerald half
 *   (M11 24.5 L15.5 28.5 L21 20.5) and a white cross on the rose half
 *   (M30 19.5 L38 28.5 M38 19.5 L30 28.5), stroke 3.2, round caps.
 *   The seam at y=24 is x=24, so the check (max x 21) stays on emerald
 *   and the cross (min x 30) stays on rose. Below 24px (the 16px
 *   favicon) the two-tone tile + diagonal seam alone carry the brand.
 * - Wordmark: Sora ExtraBold, tight tracking, "Yes" emerald #10b981 +
 *   "No" rose #fb7185, fused into one lockup with the mark (see
 *   .logo-word in app/globals.css). Same mark in public/favicon.svg
 *   (simplified: no check/cross).
 *
 * Verify by rendering + sampling pixels, never by eye alone (see
 * hidden_files/section-34-part2.md §"Logo verification"): render at
 * 16/30/44/54px and check the left-half pixel is emerald (G>R, G>150),
 * the right-half pixel is rose (R>G, R>200), the seam midpoint is
 * near-white, and at >=24px the check/cross pixels are white.
 */
import { useId } from "react";

/** The squircle tile path — shared by the fill, the clip and the rim. */
export const LOGO_TILE_PATH =
  "M17 4 H31 Q44 4 44 17 V31 Q44 44 31 44 H17 Q4 44 4 31 V17 Q4 4 17 4 Z";
/** Diagonal seam: top (27,4) → bottom (21,44). */
export const LOGO_SEAM = { x1: 27, y1: 4, x2: 21, y2: 44 } as const;

export function LogoMark({ size = 32 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const yesId = `yes-${uid}`;
  const noId = `no-${uid}`;
  const sheenId = `sheen-${uid}`;
  const shadeId = `shade-${uid}`;
  const clipId = `tile-${uid}`;
  const showGlyphs = size >= 24;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      role="img"
      aria-label="YesNo logo"
      style={{ flexShrink: 0, display: "block" }}
    >
      <defs>
        {/* Soft tints (v2 palette, kept): the saturated site tokens read
            too strong in a logo — the mark must stay pastel/calm. */}
        <linearGradient id={yesId} x1="0" y1="0" x2="0.7" y2="1">
          <stop offset="0%" stopColor="#6ee7b7" />
          <stop offset="100%" stopColor="#34d399" />
        </linearGradient>
        <linearGradient id={noId} x1="0.3" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#fda4af" />
          <stop offset="100%" stopColor="#fb7185" />
        </linearGradient>
        {/* Flat top sheen + bottom shade: depth without a gloss blob. */}
        <linearGradient id={sheenId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={shadeId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#0f172a" stopOpacity="0" />
          <stop offset="100%" stopColor="#0f172a" stopOpacity="0.10" />
        </linearGradient>
        <clipPath id={clipId}>
          <path d={LOGO_TILE_PATH} />
        </clipPath>
      </defs>
      {/* Tile base: full emerald, then the rose half clipped to the tile. */}
      <path d={LOGO_TILE_PATH} fill={`url(#${yesId})`} />
      <g clipPath={`url(#${clipId})`}>
        <path
          d="M27 4 L44 4 L44 44 L21 44 Z"
          fill={`url(#${noId})`}
        />
        {/* Crisp white seam on the diagonal split. */}
        <line
          x1={LOGO_SEAM.x1}
          y1={LOGO_SEAM.y1}
          x2={LOGO_SEAM.x2}
          y2={LOGO_SEAM.y2}
          stroke="#ffffff"
          strokeWidth="2"
          strokeOpacity="0.9"
          strokeLinecap="round"
        />
        {/* Top sheen + bottom shade, both clipped to the tile. */}
        <rect x="4" y="4" width="40" height="18" fill={`url(#${sheenId})`} />
        <rect x="4" y="33" width="40" height="11" fill={`url(#${shadeId})`} />
      </g>
      {/* Thin bright rim around the tile. */}
      <path
        d={LOGO_TILE_PATH}
        fill="none"
        stroke="#ffffff"
        strokeOpacity="0.5"
        strokeWidth="1"
      />
      {showGlyphs && (
        <>
          {/* Check on the YES (emerald, left) half. */}
          <path
            d="M11 24.5 L15.5 28.5 L21 20.5"
            fill="none"
            stroke="#fff"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {/* Cross on the NO (rose, right) half. */}
          <path
            d="M30 19.5 L38 28.5 M38 19.5 L30 28.5"
            fill="none"
            stroke="#fff"
            strokeWidth="3.2"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}

export function Logo({
  size = 32,
  withWordmark = true,
}: {
  size?: number;
  withWordmark?: boolean;
}) {
  return (
    <span className="logo-brand">
      <LogoMark size={size} />
      {withWordmark && (
        <span className="logo-word" style={{ fontSize: Math.round(size * 0.82) }}>
          <span className="yes">Yes</span>
          <span className="no">No</span>
        </span>
      )}
    </span>
  );
}
