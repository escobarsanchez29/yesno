/**
 * Visitor-local time formatting. YesNo is for the world: times are shown in
 * the visitor's own local time (the browser's timezone via Intl — no zone
 * is ever hardcoded) — never in one country's timezone.
 */
export function formatLocalDateTime(unixSecs: number): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(unixSecs * 1000));
  } catch {
    return new Date(unixSecs * 1000).toUTCString();
  }
}

export function formatLocalTime(d: Date): string {
  try {
    return d.toLocaleTimeString("en-GB", { hour12: false });
  } catch {
    return d.toUTCString();
  }
}
