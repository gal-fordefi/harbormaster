// Engine: Harbormaster's self-monitoring error loop — noise filtering and
// windowed grouping (ported from PR Ops' error_monitor.py;
// docs/pr-ops-port/error-monitor.md). Parsing, normalization, and
// fingerprinting live in `engines/error-parsing.ts` and are re-exported here.

import type { ErrorGroup, ErrorRecord } from "../contracts/errors.js";
import { compileLoosePattern } from "../utilities/patterns.js";
import { MS_PER_DAY } from "../utilities/poll.js";
import { isConnectivityError, isTransientError } from "./connectivity.js";
import { errorFingerprint } from "./error-parsing.js";

export * from "./error-parsing.js";

/**
 * Built-in noise beyond core's own connectivity / transient classifiers
 * (engines/connectivity.ts): rate limits and GitHub sign-in prompts (ported
 * from PR Ops' `_AUTH_REQUIRED_PATTERNS` and the rate-limit cases). None of
 * these is a Harbormaster bug a code change fixes.
 */
export const DEFAULT_ERROR_NOISE_PATTERNS: readonly RegExp[] = [
  /rate limit/i,
  /not logged in(?:to any github hosts)?/i,
  /gh auth login/i,
  /oauth token expired/i,
  /token is expired/i,
  /bad credentials/i,
  /failed to fetch/i,
  /the network connection was lost/i,
];

/** Why a record is noise, or `undefined` when it is a real error. */
export function errorNoiseReason(
  record: Pick<ErrorRecord, "origin" | "summary" | "sample">,
  ignore: readonly RegExp[] = [],
): "network" | "transient" | "noise" | "ignored" | undefined {
  // An audit sample holds the action's rendered input (prompts, titles):
  // only its summary (which carries the failure detail) is matched.
  const text =
    record.origin === "log"
      ? `${record.summary}\n${record.sample}`
      : record.summary;
  if (isConnectivityError(text)) return "network";
  if (isTransientError(text)) return "transient";
  if (DEFAULT_ERROR_NOISE_PATTERNS.some((pattern) => pattern.test(text))) {
    return "noise";
  }
  if (ignore.some((pattern) => pattern.test(text))) return "ignored";
  return undefined;
}

/**
 * `ignorePatterns` setting → case-insensitive regular expressions; an entry
 * that is invalid or over-long matches as plain text.
 */
export function compileIgnorePatterns(patterns: unknown): RegExp[] {
  if (!Array.isArray(patterns)) return [];
  return patterns
    .filter(
      (entry): entry is string => typeof entry === "string" && !!entry.trim(),
    )
    .map((entry) => compileLoosePattern(entry));
}

export interface ErrorFoldOptions {
  now: Date;
  /** Sliding window the threshold counts over. */
  windowMs: number;
  /** Occurrences inside the window that make a group alert. */
  minOccurrences: number;
  /** Noise filters beyond the built-ins (`ignorePatterns`). */
  ignore?: readonly RegExp[];
}

const MAX_GROUPS = 100;
const MAX_RECENT = 200;
const MAX_SAMPLES = 3;
/** Quiet groups are forgotten after this long (their count restarts). */
const GROUP_RETENTION_MS = 7 * MS_PER_DAY;

/**
 * Fold new records into the groups (keyed by fingerprint): noise dropped,
 * records older than the window dropped (a first read's history only
 * counts if it is recent), counts and first/last seen updated, the window's
 * occurrences recomputed. A group alerts once its window holds
 * `minOccurrences` and keeps alerting until the window is empty, so a
 * count hovering at the threshold does not flap. Quiet groups are
 * forgotten after a week; at most 100 groups are kept (least recent go).
 */
export function foldErrorRecords(
  groups: Readonly<Record<string, ErrorGroup>>,
  records: readonly ErrorRecord[],
  options: ErrorFoldOptions,
): Record<string, ErrorGroup> {
  const now = options.now.getTime();
  const windowStart = now - options.windowMs;
  const next: Record<string, ErrorGroup> = structuredClone({ ...groups });
  for (const record of records) {
    if (errorNoiseReason(record, options.ignore)) continue;
    const at = Date.parse(record.at);
    if (Number.isNaN(at) || at < windowStart) continue;
    const fingerprint = errorFingerprint(record.key);
    const group =
      next[fingerprint] ??
      ({
        fingerprint,
        origin: record.origin,
        summary: record.summary,
        count: 0,
        firstSeen: record.at,
        lastSeen: record.at,
        recent: [],
        samples: [],
        alerting: false,
      } satisfies ErrorGroup);
    group.count += record.occurrences;
    if (record.at < group.firstSeen) group.firstSeen = record.at;
    if (record.at >= group.lastSeen) {
      group.lastSeen = record.at;
      group.summary = record.summary;
    }
    group.recent.push([record.at, record.occurrences]);
    group.samples = [...group.samples, record.sample].slice(-MAX_SAMPLES);
    next[fingerprint] = group;
  }
  for (const [fingerprint, group] of Object.entries(next)) {
    group.recent = group.recent
      .filter(([at]) => Date.parse(at) >= windowStart)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(-MAX_RECENT);
    const inWindow = windowCount(group);
    if (inWindow >= options.minOccurrences) group.alerting = true;
    else if (inWindow === 0) group.alerting = false;
    if (
      !group.alerting &&
      now - Date.parse(group.lastSeen) > GROUP_RETENTION_MS
    ) {
      delete next[fingerprint];
    }
  }
  const kept = Object.values(next);
  if (kept.length <= MAX_GROUPS) return next;
  kept.sort((a, b) =>
    a.alerting !== b.alerting
      ? a.alerting
        ? -1
        : 1
      : a.lastSeen > b.lastSeen
        ? -1
        : a.lastSeen < b.lastSeen
          ? 1
          : 0,
  );
  return Object.fromEntries(
    kept.slice(0, MAX_GROUPS).map((group) => [group.fingerprint, group]),
  );
}

/** Occurrences inside the window (as of the last fold). */
export function windowCount(group: Pick<ErrorGroup, "recent">): number {
  return group.recent.reduce((sum, [, n]) => sum + n, 0);
}

/** The `errors.error.*` facts of one alerting group. */
export function errorFacts(
  group: ErrorGroup,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    fingerprint: group.fingerprint,
    summary: group.summary,
    count: group.count,
    windowCount: windowCount(group),
    firstSeen: group.firstSeen,
    lastSeen: group.lastSeen,
    sample: group.samples.at(-1) ?? "",
    origin: group.origin,
    ...extra,
  };
}
