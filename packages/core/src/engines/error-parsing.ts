// Engine: parsing, normalizing, and fingerprinting Harbormaster's own app-log
// and audit-log errors (docs/pr-ops-port/error-monitor.md). Pure.
//
// The app log's line format (packages/app/src/main/app-log.ts):
// `<ISO time> [LEVEL] <message>`, where a multi-line message (an Error's
// stack) continues on the following lines without a timestamp, and
// log-dedupe.ts replaces copies of a line within 60 s by one
// `<ISO time> [LEVEL] … repeated N times in 60s: <first line, ≤ 200 chars>`.

import { createHash } from "node:crypto";
import type {
  AuditActionEntry,
  AuditEntry,
  AuditWarningEntry,
} from "../contracts/automations.js";
import type { ErrorRecord } from "../contracts/errors.js";
import { firstErrorLine, truncateText } from "../utilities/timed.js";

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
const FINGERPRINT_HEX_CHARS = 12;

/** The source id whose own events never feed back into the monitor. */
export const ERRORS_SOURCE_ID = "errors";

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
    summary: truncateText(displayText(first), SUMMARY_CHARS),
    sample: truncateText(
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
    summary: truncateText(
      displayText(
        `Automation "${name}": ${entry.action} failed: ${firstErrorLine(detail)}`,
      ),
      SUMMARY_CHARS,
    ),
    sample: truncateText(displayText(JSON.stringify(entry)), SAMPLE_CHARS),
    key: `audit:action:${entry.ruleId}:${entry.action}:${normalizeErrorText(detail)}`,
    occurrences: 1,
  };
}

function warningRecord(entry: AuditWarningEntry): ErrorRecord {
  return {
    origin: "audit",
    at: entry.at,
    summary: truncateText(
      displayText(`Automation warning: ${firstErrorLine(entry.message)}`),
      SUMMARY_CHARS,
    ),
    sample: truncateText(displayText(JSON.stringify(entry)), SAMPLE_CHARS),
    key: `audit:warning:${entry.ruleId ?? ""}:${normalizeErrorText(entry.message)}`,
    occurrences: 1,
  };
}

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
  return createHash("sha256")
    .update(key)
    .digest("hex")
    .slice(0, FINGERPRINT_HEX_CHARS);
}
