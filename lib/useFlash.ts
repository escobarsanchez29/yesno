import { useEffect, useRef, useState } from "react";

/**
 * Price-change flash: returns "up" / "down" briefly after `value` moves,
 * so a price that just changed flashes green (up) or red (down) for a
 * moment, then settles. Returns null when the value has not moved.
 */
export function useFlash(value: number): "up" | "down" | null {
  const prev = useRef<number | null>(null);
  const [flash, setFlash] = useState<"up" | "down" | null>(null);

  useEffect(() => {
    if (prev.current !== null && value !== prev.current) {
      setFlash(value > prev.current ? "up" : "down");
      const t = setTimeout(() => setFlash(null), 900);
      prev.current = value;
      return () => clearTimeout(t);
    }
    prev.current = value;
  }, [value]);

  return flash;
}
