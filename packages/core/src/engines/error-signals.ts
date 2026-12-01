// Engine: Harbormaster's self-monitoring error loop (ported from PR Ops'
// error_monitor.py; docs/pr-ops-port/error-monitor.md). Pure: turns new
// text of the app log and new audit entries into error records, gives each
// a stable fingerprint, drops transient noise, and folds them into
// per-fingerprint groups with counts, first/last seen and samples.
//
// The app log's line format (packages/app/src/main/app-log.ts):
// `<ISO time> [LEVEL] <message>`, where a multi-line message (an Error's
// stack) continues on the following lines without a timestamp, and
// log-dedupe.ts replaces copies of a line within 60 s by one
// `<ISO time> [LEVEL] … repeated N times in 60s: <first line, ≤ 200 chars>`.
// Core's own lines are `[core:<scope>] message {json fields}`.

import { createHash } from "node:crypto";
import type {
  AuditActionEntry,
  AuditEntry,
  AuditWarningEntry,
} from "../contracts/automations.js";
import type { ErrorGroup, ErrorRecord } from "../contracts/errors.js";
import { isConnectivityError, isTransientError } from "./connectivity.js";

const LOG_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[([A-Z]+)\] ?(.*)$/;
const REPEAT = /^… repeated (\d+) times in \d+s: (.*)$/;
const ERROR_LEVELS = new Set(["ERROR", "FATAL"]);
/** Crash markers that count at any level. */
const CRASH = /\b(?:uncaughtException|unhandledRejection)\b/;
/** log-dedupe.ts quotes at most this much of a repeated line. */
const FIRST_LINE_KEY_CHARS = 200;
const STACK_LINES = 30;
const SUMMARY_CHARS = 160;
const SAMPLE_CHARS = 2_000;
const KEY_CHARS = 300;

/** The source id whose own events never feed back into the monitor. */
export const ERRORS_SOURCE_ID = "errors";

// --- Parsing --------------------------------------------------------------

/**
 * Error records in new app-log text: every ERROR / FATAL line (and any line
 * naming an uncaughtException / unhandledRejection) with the stack lines
 * that follow it, and every `… repeated N times` note of such a line (N
 * occurrences of the quoted line).
 */
export function parseLogErrors(text: string): ErrorRecord[] {
  const records: ErrorRecord[] = [];
  let open:
    | { at: string; level: string; first: string; stack: string[] }
    | undefined;
  const close = (): void => {
    if (!open) return;
    records.push(logRecord(open.at, open.level, open.first, open.stack, 1));
    open = undefined;
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const match = LOG_LINE.exec(line);
    if (!match) {
      if (open && open.stack.length < STACK_LINES && line.trim()) {
        open.stack.push(line);
      }
      continue;
    }
    close();
    const [, at = "", level = "", body = ""] = match;
    const repeat = REPEAT.exec(body);
    const message = repeat ? (repeat[2] ?? "") : body;
    if (!ERROR_LEVELS.has(level) && !CRASH.test(message)) continue;
    if (repeat) {
      records.push(logRecord(at, level, message, [], Number(repeat[1]) || 1));
      continue;
    }
    open = { at, level, first: body, stack: [] };
  }
  close();
  return records;
}

function logRecord(
  at: string,
  level: string,
  first: string,
  stack: readonly string[],
  occurrences: number,
): ErrorRecord {
  // A repeat note quotes a capped first line ending in `…`: the key reads
  // the same capped prefix, so the note groups with the line it repeats.
  // A capped prefix loses its last (cut) word: the cut lands a few
  // characters apart when an id or number in the line has another length.
  const capped = first.endsWith("…") || first.length > FIRST_LINE_KEY_CHARS;
  let keyed = first.replace(/…$/, "").slice(0, FIRST_LINE_KEY_CHARS);
  if (capped) keyed = keyed.replace(/\s+\S*$/, "");
  return {
    origin: "log",
    at,
    summary: cap(displayText(first), SUMMARY_CHARS),
    sample: cap(
      displayText([`${at} [${level}] ${first}`, ...stack].join("\n")),
      SAMPLE_CHARS,
    ),
    key: `log:${normalizeErrorText(keyed)}`,
    occurrences,
  };
}

/**
 * Error records in new audit entries: `failed` action outcomes and warning
 * entries. Entries caused by the `errors` source's own events (the error
 * automation failing) are skipped, so the monitor never feeds itself.
 */
export function auditErrorRecords(
  entries: readonly AuditEntry[],
): ErrorRecord[] {
  const ownEvents = new Set(
    entries.flatMap((entry) =>
      entry.kind === "event" && entry.event.source === ERRORS_SOURCE_ID
        ? [entry.event.id]
        : [],
    ),
  );
  const records: ErrorRecord[] = [];
  for (const entry of entries) {
    if (entry.kind === "action") {
      if (entry.outcome !== "failed") continue;
      if (
        entry.eventType.startsWith(`${ERRORS_SOURCE_ID}.`) ||
        ownEvents.has(entry.eventId)
      ) {
        continue;
      }
      records.push(actionRecord(entry));
    } else if (entry.kind === "warning") {
      if (entry.eventId && ownEvents.has(entry.eventId)) continue;
      records.push(warningRecord(entry));
    }
  }
  return records;
}

function actionRecord(entry: AuditActionEntry): ErrorRecord {
  const detail = entry.detail ?? entry.reason ?? "no detail";
  const name = entry.ruleLabel ?? entry.ruleId;
  return {
    origin: "audit",
    at: entry.at,
    summary: cap(
      displayText(
        `Automation "${name}": ${entry.action} failed: ${firstLine(detail)}`,
      ),
      SUMMARY_CHARS,
    ),
    sample: cap(displayText(JSON.stringify(entry)), SAMPLE_CHARS),
    key: `audit:action:${entry.ruleId}:${entry.action}:${normalizeErrorText(detail)}`,
    occurrences: 1,
  };
}

function warningRecord(entry: AuditWarningEntry): ErrorRecord {
  return {
    origin: "audit",
    at: entry.at,
    summary: cap(
      displayText(`Automation warning: ${firstLine(entry.message)}`),
      SUMMARY_CHARS,
    ),
    sample: cap(displayText(JSON.stringify(entry)), SAMPLE_CHARS),
    key: `audit:warning:${entry.ruleId ?? ""}:${normalizeErrorText(entry.message)}`,
    occurrences: 1,
  };
}

// --- Normalization ------------------------------------------------------

/**
 * The volatile parts of an error message stripped for grouping (PR Ops'
 * `_normalize_text_for_fingerprint`): timestamps, UUIDs (task, session and
 * event ids), paths under the home folder or file URLs, hex ids (commits,
 * hashed bundle names), PR numbers and every other number; lowercased,
 * whitespace collapsed, capped.
 */
export function normalizeErrorText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/g, "<ts>")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
      "<id>",
    )
    .replace(/file:\/\/[^\s'"()]+/g, "<path>")
    .replace(/(?:\/users|\/home)\/[^\s'"()]+/g, "<path>")
    .replace(/~\/[^\s'"()]+/g, "<path>")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, "<hex>")
    .replace(/#\d+\b/g, "#<n>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, KEY_CHARS);
}

/** The home folder shown as `~` (as Export Diagnostics does). */
export function displayText(text: string): string {
  return text.replace(/(?:\/Users|\/home)\/[^/\s'"()]+(?=\/|\b)/g, "~");
}

/** Short stable id of a normalized key (the subject is `errors/<fingerprint>`). */
export function errorFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

// --- Noise ----------------------------------------------------------------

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
 * `ignorePatterns` setting → case-insensitive regular expressions; an
 * entry that is not a valid expression matches as plain text.
 */
export function compileIgnorePatterns(patterns: unknown): RegExp[] {
  if (!Array.isArray(patterns)) return [];
  return patterns
    .filter(
      (entry): entry is string => typeof entry === "string" && !!entry.trim(),
    )
    .map((entry) => {
      try {
        return new RegExp(entry, "i");
      } catch {
        return new RegExp(entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      }
    });
}

// --- Grouping -------------------------------------------------------------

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
const GROUP_RETENTION_MS = 7 * 24 * 60 * 60_000;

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

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
