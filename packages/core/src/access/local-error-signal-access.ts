// Resource Access: Harbormaster's own logs, read incrementally for the
// `errors` source (docs/pr-ops-port/error-monitor.md). Two append-only
// resources:
//
// - the app's main-process log (`<userData>/logs/main.log`, path handed in
//   by the host). The app rotates it by renaming `main.log` → `main.1.log`
//   → … (app-log.ts), so the cursor keeps the inode: when the live file's
//   inode changed, the old file's remainder is read from whichever rotated
//   sibling now has that inode, then every newer sibling, then the live
//   file from the start. A live file shorter than the offset was truncated
//   and is read from the start.
// - the automations audit log (`<stateDir>/events/YYYY-MM-DD.jsonl`): the
//   cursor's day file from its offset, then every later day.
//
// Only complete lines are consumed from a file that may still grow. At
// most `maxBytes` of each resource is returned per read (the newest text);
// a first read starts `maxBytes` before the end, so a fresh install never
// replays weeks of history.

import { open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AuditEntry } from "../contracts/automations.js";
import type {
  AppendedFileCursor,
  ErrorSignalAccess,
  ErrorSignalCursor,
  ErrorSignalRead,
} from "../contracts/errors.js";
import {
  DEFAULT_MAX_LOG_BACKUPS,
  rotatedLogPath,
} from "../utilities/log-rotation.js";

/** Bytes of each log one read returns at most. */
export const DEFAULT_ERROR_SIGNAL_MAX_BYTES = 256 * 1024;

const AUDIT_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export interface LocalErrorSignalAccessOptions {
  /** The app's live log file; absent = no app log (the CLI, tests). */
  appLogFile?: string;
  /** `<stateDir>/events`. */
  auditDir: string;
}

interface Segment {
  path: string;
  from: number;
  /** No more writes will land in it (a rotated file, an earlier day). */
  final: boolean;
  /** `from` is not known to be a line start (a first read's tail). */
  cut?: boolean;
}

interface SegmentText {
  file: string;
  text: string;
  /** Offset consumed (a line boundary unless the segment is final). */
  end: number;
  ino: number;
}

export class LocalErrorSignalAccess implements ErrorSignalAccess {
  constructor(private readonly options: LocalErrorSignalAccessOptions) {}

  locations(): { appLog?: string; auditDir: string } {
    return {
      ...(this.options.appLogFile ? { appLog: this.options.appLogFile } : {}),
      auditDir: this.options.auditDir,
    };
  }

  async read(
    cursor: ErrorSignalCursor | undefined,
    options: { maxBytes?: number } = {},
  ): Promise<ErrorSignalRead> {
    const maxBytes = options.maxBytes ?? DEFAULT_ERROR_SIGNAL_MAX_BYTES;
    const log = this.options.appLogFile
      ? await this.readLog(this.options.appLogFile, cursor?.log, maxBytes)
      : { text: "", cursor: undefined };
    const audit = await this.readAudit(cursor?.audit, maxBytes);
    const entries: AuditEntry[] = [];
    for (const line of audit.text.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as AuditEntry);
      } catch {
        // A torn or cut line is skipped, never fatal.
      }
    }
    return {
      logText: log.text,
      audit: entries,
      cursor: {
        ...(log.cursor ? { log: log.cursor } : {}),
        ...(audit.cursor ? { audit: audit.cursor } : {}),
      },
    };
  }

  private async readLog(
    live: string,
    previous: AppendedFileCursor | undefined,
    maxBytes: number,
  ): Promise<{ text: string; cursor?: AppendedFileCursor }> {
    const liveStat = await statOrMissing(live);
    const segments: Segment[] = [];
    if (previous && liveStat?.ino !== previous.ino) {
      // Rotated (or the live file is briefly missing mid-rotation): finish
      // the old file wherever it went, then every newer sibling.
      const siblings = await this.rotatedSiblings(live);
      const index = siblings.findIndex((entry) => entry.ino === previous.ino);
      if (index >= 0) {
        segments.push({
          path: siblings[index]?.path as string,
          from: previous.offset,
          final: true,
        });
        for (let newer = index - 1; newer >= 0; newer -= 1) {
          segments.push({
            path: siblings[newer]?.path as string,
            from: 0,
            final: true,
          });
        }
      }
    }
    if (!liveStat) {
      // Mid-rotation: whatever was finished of the old file is consumed.
      const read = await readSegments(segments, maxBytes);
      const cursor = read.last
        ? { file: basename(live), ino: read.last.ino, offset: read.last.end }
        : previous;
      return { text: read.text, ...(cursor ? { cursor } : {}) };
    }
    const from = !previous
      ? Math.max(0, liveStat.size - maxBytes)
      : previous.ino === liveStat.ino && liveStat.size >= previous.offset
        ? previous.offset
        : 0;
    segments.push({ path: live, from, final: false, cut: !previous });
    const read = await readSegments(segments, maxBytes);
    return {
      text: read.text,
      cursor: {
        file: basename(live),
        ino: read.last?.ino ?? liveStat.ino,
        offset: read.last?.end ?? from,
      },
    };
  }

  private async readAudit(
    previous: AppendedFileCursor | undefined,
    maxBytes: number,
  ): Promise<{ text: string; cursor?: AppendedFileCursor }> {
    let names: string[];
    try {
      names = (await readdir(this.options.auditDir))
        .filter((name) => AUDIT_FILE.test(name))
        .sort();
    } catch (error) {
      if (isMissingFileError(error)) {
        return { text: "", ...(previous ? { cursor: previous } : {}) };
      }
      throw error;
    }
    const newest = names.at(-1);
    if (!newest) return { text: "", ...(previous ? { cursor: previous } : {}) };
    const segments: Segment[] = [];
    if (!previous) {
      const path = join(this.options.auditDir, newest);
      const size = (await statOrMissing(path))?.size ?? 0;
      segments.push({
        path,
        from: Math.max(0, size - maxBytes),
        final: false,
        cut: true,
      });
    } else {
      for (const name of names) {
        if (name < previous.file) continue;
        const path = join(this.options.auditDir, name);
        let from = 0;
        if (name === previous.file) {
          const current = await statOrMissing(path);
          if (
            current &&
            current.ino === previous.ino &&
            current.size >= previous.offset
          ) {
            from = previous.offset;
          }
        }
        segments.push({ path, from, final: name !== newest });
      }
    }
    const read = await readSegments(segments, maxBytes);
    if (!read.last) {
      return { text: "", ...(previous ? { cursor: previous } : {}) };
    }
    return {
      text: read.text,
      cursor: {
        file: read.last.file,
        ino: read.last.ino,
        offset: read.last.end,
      },
    };
  }

  /** `main.1.log` … `main.<n>.log` that exist, newest (`.1`) first. */
  private async rotatedSiblings(
    live: string,
  ): Promise<Array<{ path: string; ino: number }>> {
    const found: Array<{ path: string; ino: number }> = [];
    for (let n = 1; n <= DEFAULT_MAX_LOG_BACKUPS; n += 1) {
      const path = join(dirname(live), rotatedLogPath(basename(live), n));
      const info = await statOrMissing(path);
      if (info) found.push({ path, ino: info.ino });
    }
    return found;
  }
}

/**
 * The segments' text in order, each read from at most `maxBytes` before its
 * end, then trimmed to the newest `maxBytes` overall (at a line start).
 * `last` is where the final segment was consumed up to.
 */
async function readSegments(
  segments: readonly Segment[],
  maxBytes: number,
): Promise<{ text: string; last?: SegmentText }> {
  const parts: string[] = [];
  let last: SegmentText | undefined;
  for (const segment of segments) {
    const read = await readSegment(segment, maxBytes);
    if (!read) continue;
    if (read.text) parts.push(read.text);
    last = read;
  }
  let text = parts.join("");
  if (text.length > maxBytes) {
    const cut = text.length - maxBytes;
    const lineStart = text.indexOf("\n", cut - 1);
    text = lineStart === -1 ? "" : text.slice(lineStart + 1);
  }
  return { text, ...(last ? { last } : {}) };
}

async function readSegment(
  segment: Segment,
  maxBytes: number,
): Promise<SegmentText | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(segment.path, "r");
    const info = await handle.stat();
    const end = info.size;
    const start = Math.max(segment.from, end - maxBytes, 0);
    const file = basename(segment.path);
    if (start >= end) {
      return {
        file,
        text: "",
        end: Math.min(segment.from, end),
        ino: info.ino,
      };
    }
    // Starting anywhere but a known line start (skipped ahead, or a first
    // read's tail): read one byte earlier and drop through the first newline,
    // so a cut line is never parsed.
    const cut = start > 0 && (start > segment.from || segment.cut === true);
    const readFrom = cut ? start - 1 : start;
    const buffer = Buffer.alloc(end - readFrom);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readFrom);
    let bytes = buffer.subarray(0, bytesRead);
    let consumed = readFrom + bytesRead;
    if (!segment.final) {
      const lastNewline = bytes.lastIndexOf(0x0a);
      bytes = bytes.subarray(0, lastNewline + 1);
      consumed = Math.max(segment.from, readFrom + bytes.length);
    }
    if (cut) {
      const firstNewline = bytes.indexOf(0x0a);
      bytes =
        firstNewline === -1
          ? bytes.subarray(bytes.length)
          : bytes.subarray(firstNewline + 1);
    }
    let text = bytes.toString("utf8");
    if (segment.final && text && !text.endsWith("\n")) text += "\n";
    return { file, text, end: consumed, ino: info.ino };
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  } finally {
    if (handle) {
      await handle.close().catch((closeError: unknown) => {
        if ((closeError as NodeJS.ErrnoException).code !== "EBADF") {
          throw closeError;
        }
      });
    }
  }
}

async function statOrMissing(
  path: string,
): Promise<{ ino: number; size: number } | undefined> {
  try {
    const info = await stat(path);
    return { ino: info.ino, size: info.size };
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
