// Self-monitoring contracts (docs/pr-ops-port/error-monitor.md): the built-in
// `errors` source watches Harbormaster's own logs (`<userData>/logs/main.log`
// and its rotated siblings) and the automations audit log (failed actions,
// warnings), groups recurring errors by fingerprint and emits one `error`
// fact set per fingerprint over the threshold. Plain types only; reading in
// access/local-error-signal-access.ts, parsing and grouping in
// engines/error-signals.ts, the source in engines/sources/errors-source.ts.

import type { AuditEntry } from "./automations.js";

/** Where one appended-to file was read up to (byte offset of a file identity). */
export interface AppendedFileCursor {
  /** File name the offset belongs to (`main.log`, `2026-12-01.jsonl`). */
  file: string;
  /** Inode of that file, so a rotation (rename) is recognised. */
  ino: number;
  /** Bytes consumed (always at a line boundary). */
  offset: number;
}

/** Persisted read position of the error signals (inside the source cursor). */
export interface ErrorSignalCursor {
  log?: AppendedFileCursor;
  audit?: AppendedFileCursor;
}

/** What one incremental read returned. */
export interface ErrorSignalRead {
  /** New complete lines of the app log, oldest first (a rotated file's remainder first). */
  logText: string;
  /** New audit entries, oldest first. */
  audit: AuditEntry[];
  cursor: ErrorSignalCursor;
}

/**
 * Resource Access: Harbormaster's own logs, read incrementally. A first read
 * (no cursor) starts at most `maxBytes` before the end; every read returns
 * at most `maxBytes` of each log (older text is skipped), so a flood never
 * makes one tick expensive.
 */
export interface ErrorSignalAccess {
  /** Absolute locations, for prompts ("where the logs are"). */
  locations(): { appLog?: string; auditDir: string };
  read(
    cursor: ErrorSignalCursor | undefined,
    options?: { maxBytes?: number },
  ): Promise<ErrorSignalRead>;
}

/** Where an error record came from. */
export type ErrorOrigin = "log" | "audit";

/** One parsed error occurrence (before grouping). */
export interface ErrorRecord {
  origin: ErrorOrigin;
  /** ISO time of the occurrence (the log line's timestamp, the audit entry's `at`). */
  at: string;
  /** One readable line (home folder shown as `~`), capped. */
  summary: string;
  /** The raw text: the log line plus its stack, or the audit entry, capped. */
  sample: string;
  /** The stable grouping key before hashing (normalized). */
  key: string;
  /** How many occurrences this record stands for (a `… repeated N times` line). */
  occurrences: number;
}

/** One fingerprint's running totals, persisted in the source cursor. */
export interface ErrorGroup {
  /** Short hash of the normalized key (the subject is `errors/<fingerprint>`). */
  fingerprint: string;
  origin: ErrorOrigin;
  summary: string;
  /** Total occurrences seen since the group was first recorded. */
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** Occurrences inside the window as `[ISO time, how many]` (newest last, capped). */
  recent: Array<[string, number]>;
  /** The newest samples (newest last, capped). */
  samples: string[];
  /** Over the threshold; stays so until the window holds no occurrence. */
  alerting: boolean;
}
