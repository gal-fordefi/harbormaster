// Utility: HTTP retry timing helpers shared across REST/Web API access
// services (Slack, Jira). Pure except for `delay`.

/** Resolves after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse an HTTP `Retry-After` header (non-negative seconds or an HTTP-date)
 * into milliseconds, falling back to `fallbackMs` when absent or unreadable.
 */
export function parseRetryAfterMs(
  header: string | null,
  options: { fallbackMs: number; now?: () => number },
): number {
  if (!header) return options.fallbackMs;
  const trimmed = header.trim();
  if (!trimmed) return options.fallbackMs;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return options.fallbackMs;
  const now = options.now ? options.now() : Date.now();
  return Math.max(0, at - now);
}
