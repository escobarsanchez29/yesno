/**
 * A clock that ticks once a second, so countdowns count down every
 * second instead of only when the 15s market poll lands (§26).
 *
 * Before this, every countdown on the site (`timeLeft(state.secondsLeft)`)
 * was computed from the last poll's snapshot — so after returning to a
 * backgrounded tab the countdown sat frozen ("8m 21s left") until the
 * next poll finished, which looked broken even though the poll had
 * resumed. The countdown itself is pure arithmetic from a fixed end
 * time, so it can tick locally; only the underlying price/position data
 * waits for the poll.
 */
"use client";

import { useEffect, useState } from "react";

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
