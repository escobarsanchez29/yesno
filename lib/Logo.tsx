"use client";

/**
 * YesNo brand logo v2 (Nozi, 2 Dec 02:56) — a DYNAMIC, PREMIUM mark, not a
 * literal/template icon.
 *
 * The mark is one glossy 3D coin split by an S-curve — the curve is the
 * market itself, rising on one side and falling on the other, YES (soft
 * emerald) on the LEFT of the curve and NO (soft rose) on the RIGHT, with
 * a white gloss highlight sweeping the top and a soft rim at the bottom
 * for depth. At 24px and up a white check sits on the emerald (YES) half
 * and a white cross on the rose (NO) half — never the other way round
 * (§19: the v2 mark shipped with the halves flipped, check on rose and
 * cross on emerald). Below 24px (the 16px favicon) the coin + S-split +
 * gloss alone carry the brand, so the mark stays legible at every size.
 * Colours are the SOFT tints of the v2 palette (emerald-300→400,
 * rose-300→400), not the saturated site tokens — the logo must read
 * pastel/calm like the rest of the page (§19).
 * "Yes" emerald + "No" rose, tight tracking, fused into one lockup with
 * the mark (same baseline rhythm, no gap between the two halves of the
 * word — "YesNo" reads as one brand).
 *
 * Same mark in public/favicon.svg (simplified: no check/cross).
 */
import { useId } from "react";

export function LogoMark({ size = 32 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const yesId = `yes-${uid}`;
  const noId = `no-${uid}`;
  const clipId = `coin-${uid}`;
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
        {/* Soft emerald (YES) and soft rose (NO) — calm v2 palette, pastel
            tints (§19): the saturated site tokens read too strong in a logo. */}
        <linearGradient id={yesId} x1="0" y1="0" x2="0.6" y2="1">
          <stop offset="0%" stopColor="#6ee7b7" />
          <stop offset="100%" stopColor="#34d399" />
        </linearGradient>
        <linearGradient id={noId} x1="0.4" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#fda4af" />
          <stop offset="100%" stopColor="#fb7185" />
        </linearGradient>
        <clipPath id={clipId}>
          <circle cx="24" cy="24" r="20" />
        </clipPath>
      </defs>
      {/* Coin base + soft outer rim. */}
      <circle cx="24" cy="24" r="20" fill="#0f172a" opacity="0.06" />
      <circle cx="24" cy="24" r="19" fill={`url(#${yesId})`} />
      {/* S-curve split: top of the coin to bottom, curving right then left —
         the market rising and falling. The arc back up the RIGHT side closes
         the shape, so the NO half is on the RIGHT of the curve and the YES
         (emerald) half is on the LEFT. Sweep flag 0 matters: sweep 1 would
         close the shape on the left and flip the halves (§19 bug). */}
      <path
        d="M24 5 C31 12 17 18 24 24 C31 30 17 36 24 43 A19 19 0 0 0 24 5 Z"
        fill={`url(#${noId})`}
      />
      {/* Gloss: a white highlight sweeping the top of the coin (clipped). */}
      <g clipPath={`url(#${clipId})`}>
        <ellipse
          cx="24"
          cy="11"
          rx="15"
          ry="6.5"
          fill="#ffffff"
          opacity="0.38"
          transform="rotate(-16 24 11)"
        />
        {/* Bottom rim shadow for 3D depth. */}
        <ellipse cx="24" cy="41" rx="15" ry="5" fill="#0f172a" opacity="0.14" />
      </g>
      {/* Thin bright rim around the coin. */}
      <circle cx="24" cy="24" r="19" fill="none" stroke="#ffffff" strokeOpacity="0.45" strokeWidth="1" />
      {showGlyphs && (
        <>
          {/* Check on the YES half. */}
          <path
            d="M9.5 24.5 L13.5 28.5 L19.5 20.5"
            fill="none"
            stroke="#fff"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {/* Cross on the NO half. */}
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
