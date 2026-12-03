/**
 * Market image — a real, recognisable picture on every market card and
 * detail page (§21 item 6: Polymarket puts an image on every market, and
 * that simple thing is what makes people stay).
 *
 * All images are LOCAL files (public/images/markets/, see
 * scripts/fetch-market-images.cjs) — never hotlinked, so they load fast
 * and never break. If an image fails to load, the fallback is a category
 * ring with the category initial — the card never shows a broken image.
 *
 * §34 Part 2 — ONE 3D presentation system for every image (no per-image
 * hacks): the image sits in a `.mimg-3d` stage (see app/globals.css)
 * that gives it all five depth cues at once — a slight static tilt in
 * perspective (rotateY −7° / rotateX 4°), a layered drop shadow, a
 * category-colour ambient glow behind the tile, a diagonal top sheen,
 * and a deeper tilt + lift on hover (also triggered when the parent
 * card is hovered, so the whole card feels dimensional). The fallback
 * tile gets the same stage, so no market ever looks flat next to a
 * treated one. Card (56px), Live strip (44px), Market of the day
 * (64px) and the detail page (64px) all render through this component,
 * so the system covers every surface by construction.
 */
"use client";

import { useState } from "react";
import { CONTAIN_FIT, MARKET_IMAGES } from "./marketImages";
import type { CuratedMarket } from "./markets";

const RING: Record<CuratedMarket["category"], string> = {
  Crypto: "#5b21b6",
  Sports: "#065f46",
  Economy: "#92400e",
  Forex: "#075985",
  Stocks: "#9f1239",
  Tech: "#3730a3",
  Fun: "#9d174d",
  Demo: "#475569",
};

export function MarketImage({
  market,
  size = 56,
  className,
}: {
  market: CuratedMarket;
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const src = MARKET_IMAGES[market.id];
  const ring = RING[market.category];
  // §22 finding #3: wide wordmarks with no icon mark (Alphabet) are
  // shown whole with contain + padding — a square cover-crop showed
  // only "ha" of the wordmark.
  const contain = CONTAIN_FIT.has(market.id);
  // The stage carries the size; the ring colour becomes the ambient
  // glow via --mimg-ring (see .mimg-3d in app/globals.css).
  const stageStyle = {
    width: size,
    height: size,
    "--mimg-ring": ring,
  } as React.CSSProperties;
  const tileStyle = {
    width: size,
    height: size,
    borderColor: ring,
  } as const;
  return (
    <span className={`mimg-3d ${className ?? ""}`} style={stageStyle} aria-hidden={false}>
      {!src || failed ? (
        <span className="mimg mimg-fallback" style={tileStyle} aria-hidden="true">
          {market.category[0]}
        </span>
      ) : (
        <img
          className={`mimg${contain ? " mimg-contain" : ""}`}
          style={tileStyle}
          src={src}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      )}
      {/* Diagonal top sheen — the light cue. Purely decorative. */}
      <span className="mimg-sheen" aria-hidden="true" />
    </span>
  );
}
