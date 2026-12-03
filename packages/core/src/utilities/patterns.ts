// Utility: regex escaping and safe user-supplied pattern compilation shared
// across engines (PR care blockers, error-monitor ignores, Jira key matchers).

/** Maximum length compiled as a regex; longer user strings fall back to literal matching to bound backtracking. */
export const MAX_LOOSE_PATTERN_CHARS = 500;

/** Escape every RegExp metacharacter in `text`. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a case-insensitive user pattern: valid patterns up to `maxLength`
 * compile as a `RegExp`; invalid or over-long patterns match as plain text.
 */
export function compileLoosePattern(
  pattern: string,
  maxLength = MAX_LOOSE_PATTERN_CHARS,
): RegExp {
  if (pattern.length <= maxLength) {
    try {
      return new RegExp(pattern, "i");
    } catch {
      // Fall through to literal match.
    }
  }
  return new RegExp(escapeRegExp(pattern), "i");
}
