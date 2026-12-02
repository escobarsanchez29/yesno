/**
 * Freshness indicator: the user must always be able to tell how old the
 * numbers on screen are. Live prices get a green dot and a timestamp;
 * a failed poll says so honestly and offers a retry — stale numbers are
 * never shown as if they were new.
 */
import type { PollStatus } from "./usePolling";
import { formatLocalTime } from "./formatLocal";

export function FreshnessLine({
  lastUpdated,
  status,
  onRetry,
  refreshing,
}: {
  lastUpdated: Date | null;
  status: PollStatus;
  onRetry: () => void;
  /** True while a load is in flight (§26) — say so instead of sitting
   * on the old timestamp, which looks frozen after the tab comes back
   * from the background. */
  refreshing?: boolean;
}) {
  // Visitor's local time — never a hardcoded zone.
  const time = lastUpdated ? formatLocalTime(lastUpdated) : null;

  if (refreshing && status !== "loading") {
    return (
      <p className="fresh">
        <span className="dot dot-loading" /> Updating live prices…
        {time ? ` (last update ${time})` : ""}
      </p>
    );
  }
  if (status === "loading") {
    return (
      <p className="fresh">
        <span className="dot dot-loading" /> Loading live prices…
      </p>
    );
  }
  if (status === "live") {
    return (
      <p className="fresh">
        <span className="dot dot-live" /> Live · updated {time}
      </p>
    );
  }
  if (status === "stale") {
    return (
      <p className="fresh fresh-warn">
        <span className="dot dot-stale" /> Prices may be out of date — last
        update {time}. Retrying automatically.{" "}
        <button type="button" className="linklike" onClick={onRetry}>
          Retry now
        </button>
      </p>
    );
  }
  return (
    <p className="fresh fresh-warn">
      <span className="dot dot-stale" /> Couldn&apos;t load live prices.
      Showing starting prices — they may be out of date.{" "}
      <button type="button" className="linklike" onClick={onRetry}>
        Retry now
      </button>
    </p>
  );
}
