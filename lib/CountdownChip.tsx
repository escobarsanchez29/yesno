// §36 P1 — the per-second countdown, isolated in its own component.
//
// The old home page called useNow() at the top of Home AND inside
// every card (MarketCard, MiniCard, LiveCard, MarketOfTheDay), so the
// 1s clock re-rendered the WHOLE page — including the Live strip's
// <Link> — every second, and the countdown text inside the link
// changed width as the seconds ticked ("14m 9s left" vs "14m 10s
// left"), shifting the card under the finger. Taps on the round card
// routinely missed: the link was nearly unclickable.
//
// Now the tick lives ONLY here: this component owns useNow() and
// renders just the chip's text. The parent card (memoised where its
// props allow) does not re-render on the tick, the <Link> element is
// never recreated, and only this text node updates — once a second,
// at a fixed width (tabular-nums + min-width in globals.css), so the
// card does not move under a tap.
//
// §37 — hydration fix (React error #418): the chip used to compute
// timeLeft(endsAt - Date.now()) on the very first render. The static
// export bakes the build-time text into the HTML, but the client
// renders with the visitor's clock, so the text never matches and
// React discards the whole SSR tree on every visit. The chip now
// renders a neutral fallback until it has mounted on the client, and
// only then starts the live countdown — the server HTML and the first
// client render agree, so there is no mismatch.
"use client";

import { useEffect, useState } from "react";
import { useNow } from "./useNow";
import { timeLeft } from "./solana";

export function CountdownChip({
  endsAt,
  fallback = "Loading…",
}: {
  /** Unix seconds when trading ends (0 = unknown). */
  endsAt: number;
  /** Shown while the end time is unknown. */
  fallback?: string;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  const now = useNow();
  if (!mounted || endsAt <= 0)
    return <span className="count-chip">{fallback}</span>;
  return (
    <span className="count-chip">
      {timeLeft(Math.max(endsAt - now / 1000, 0))}
    </span>
  );
}
