/**
 * Market image — a real, recognisable picture on every market card and
 * detail page (§21 item 6: Polymarket puts an image on every market, and
 * that simple thing is what makes people stay).
 *
 * All images are LOCAL files (public/images/markets/, see
 * scripts/fetch-market-images.cjs) — never hotlinked, so they load fast
 * and never break. Consistent treatment: same square crop, rounded
 * corners, a thin category-colour ring. If an image fails to load, the
 * fallback is a category ring with the category initial — the card never
 * shows a broken image.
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
  const style = {
    width: size,
    height: size,
    borderColor: ring,
  } as const;
  if (!src || failed) {
    return (
      <span className={`mimg mimg-fallback ${className ?? ""}`} style={style} aria-hidden="true">
        {market.category[0]}
      </span>
    );
  }
  return (
    <img
      className={`mimg${contain ? " mimg-contain" : ""} ${className ?? ""}`}
      style={style}
      src={src}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}
