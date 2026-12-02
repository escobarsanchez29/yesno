/**
 * Sequence guard for poll loads (§31).
 *
 * A page's poll `load` is async, and two of them can be in flight at
 * once: `usePolling.refresh()` (focus / visibilitychange / after a
 * trade) starts a tick without waiting for the scheduled one. Without
 * a guard, whichever response lands LAST wins — so a slow tick issued
 * BEFORE a round resolved can overwrite the fresh resolved view a
 * fast tick already applied, and the page flips resolved → awaiting
 * → resolved (round 17, §30 click-test: 09:44:20 → ~09:45 → 09:45:42).
 * Tag each load with a monotonically increasing id and let a load
 * apply its results only while it is still the newest one issued.
 *
 * The hook returns a STABLE guard object (one ref per component), so
 * it is safe in a useCallback dependency list. `createSeqGuard` is the
 * plain factory the regression test uses (no React needed).
 */
import { useRef } from "react";

export interface SeqGuard {
  /** Issue a new sequence id for a load that is about to start. */
  begin: () => number;
  /** True when `seq` is still the newest load issued. */
  isCurrent: (seq: number) => boolean;
}

export function createSeqGuard(): SeqGuard {
  let current = 0;
  return {
    begin: () => {
      current += 1;
      return current;
    },
    isCurrent: (seq: number) => seq === current,
  };
}

export function useSeqGuard(): SeqGuard {
  const ref = useRef<SeqGuard | null>(null);
  if (!ref.current) ref.current = createSeqGuard();
  return ref.current;
}
