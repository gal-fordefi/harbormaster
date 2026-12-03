// Utility: shared time/cadence helpers for periodic sources and filters.

/** Milliseconds in one day. */
export const MS_PER_DAY = 24 * 60 * 60_000;

/** Whether a source with `lastPollAt` (ISO string) is due to poll again at `now`. */
export function isPollDue(
  lastPollAt: string | undefined,
  now: Date,
  intervalMs: number,
): boolean {
  if (!lastPollAt) return true;
  return now.getTime() - Date.parse(lastPollAt) >= intervalMs;
}
