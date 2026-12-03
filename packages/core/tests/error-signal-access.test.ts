// LocalErrorSignalAccess on temp files: incremental reads of the app log
// (byte offsets, rotation by rename as app-log.ts does it, truncation,
// partial lines, the first read's tail, the per-read cap) and of the audit
// log's day files.

import {
  appendFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalErrorSignalAccess } from "../src/access/local-error-signal-access.js";
import type { ErrorSignalCursor } from "../src/contracts/errors.js";
import { rotatedLogPath } from "../src/utilities/log-rotation.js";

let root: string;
let logs: string;
let events: string;
let live: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harbormaster-error-signals-"));
  logs = join(root, "logs");
  events = join(root, "events");
  live = join(logs, "main.log");
  await mkdir(logs, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const line = (n: number) =>
  `2026-12-01T10:00:${String(n).padStart(2, "0")}.000Z [ERROR] [main] e${n}\n`;

/** One rotation exactly as app-log.ts does it: rename main.N-1 → main.N, …, main.log → main.1.log. */
async function rotate(backups = 3): Promise<void> {
  for (let n = backups; n >= 1; n -= 1) {
    const from = n === 1 ? live : join(logs, rotatedLogPath("main.log", n - 1));
    await rename(from, join(logs, rotatedLogPath("main.log", n))).catch(
      () => {},
    );
  }
}

describe("reading the app log", () => {
  it("first read starts near the end (at a line start), later reads return only what was appended", async () => {
    const access = new LocalErrorSignalAccess({
      appLogFile: live,
      auditDir: events,
    });
    await writeFile(live, `${line(1)}${line(2)}${line(3)}`);
    const first = await access.read(undefined, { maxBytes: 60 });
    // 60 bytes reach back into line 2: only the complete line 3 is returned.
    expect(first.logText).toBe(line(3));
    expect(first.cursor.log).toMatchObject({ file: "main.log" });

    await appendFile(live, line(4));
    const second = await access.read(first.cursor);
    expect(second.logText).toBe(line(4));
    const third = await access.read(second.cursor);
    expect(third.logText).toBe("");
    expect(third.cursor).toEqual(second.cursor);
  });

  it("a partial last line waits for its newline", async () => {
    const access = new LocalErrorSignalAccess({
      appLogFile: live,
      auditDir: events,
    });
    await writeFile(live, "");
    const start = await access.read(undefined);
    await appendFile(live, `${line(1)}2026-12-01T10:00:02.000Z [ERR`);
    const torn = await access.read(start.cursor);
    expect(torn.logText).toBe(line(1));
    await appendFile(live, "OR] [main] e2\n");
    const rest = await access.read(torn.cursor);
    expect(rest.logText).toBe(line(2));
  });

  it("after a rotation, finishes the old file (now main.1.log) and reads the new one from the start", async () => {
    const access = new LocalErrorSignalAccess({
      appLogFile: live,
      auditDir: events,
    });
    await writeFile(live, line(1));
    const start = await access.read(undefined);
    expect(start.logText).toBe(line(1));
    await appendFile(live, line(2));
    await rotate();
    await writeFile(live, line(3));
    const after = await access.read(start.cursor);
    expect(after.logText).toBe(`${line(2)}${line(3)}`);
    await appendFile(live, line(4));
    expect((await access.read(after.cursor)).logText).toBe(line(4));
  });

  it("two rotations between reads: the old remainder, the whole middle file, then the live one", async () => {
    const access = new LocalErrorSignalAccess({
      appLogFile: live,
      auditDir: events,
    });
    await writeFile(live, line(1));
    const start = await access.read(undefined);
    await appendFile(live, line(2));
    await rotate();
    await writeFile(live, line(3));
    await rotate();
    await writeFile(live, line(4));
    expect((await access.read(start.cursor)).logText).toBe(
      `${line(2)}${line(3)}${line(4)}`,
    );
  });

  it("mid-rotation (no live file yet) finishes the old file once; a truncated file is read from the start", async () => {
    const access = new LocalErrorSignalAccess({
      appLogFile: live,
      auditDir: events,
    });
    await writeFile(live, `${line(1)}${line(2)}`);
    const start = await access.read(undefined);
    await appendFile(live, line(3));
    await rotate();
    const missing = await access.read(start.cursor);
    expect(missing.logText).toBe(line(3));
    expect((await access.read(missing.cursor)).logText).toBe("");
    await writeFile(live, line(4));
    expect((await access.read(missing.cursor)).logText).toBe(line(4));

    await writeFile(live, `${line(1)}${line(2)}${line(3)}`);
    const reread = await access.read(undefined);
    await writeFile(live, line(9));
    expect((await access.read(reread.cursor)).logText).toBe(line(9));
  });

  it("a flood returns only the newest maxBytes, starting at a line", async () => {
    const access = new LocalErrorSignalAccess({
      appLogFile: live,
      auditDir: events,
    });
    await writeFile(live, "");
    const start = await access.read(undefined);
    await appendFile(
      live,
      Array.from({ length: 50 }, (_, n) => line(n % 60)).join(""),
    );
    const read = await access.read(start.cursor, { maxBytes: 200 });
    expect(read.logText.length).toBeLessThanOrEqual(200);
    expect(read.logText.startsWith("2026-12-01T")).toBe(true);
    expect(read.logText.endsWith(line(49))).toBe(true);
    expect((await access.read(read.cursor)).logText).toBe("");
  });

  it("without an app log or audit dir there is nothing to read", async () => {
    const access = new LocalErrorSignalAccess({ auditDir: events });
    expect(access.locations()).toEqual({ auditDir: events });
    expect(await access.read(undefined)).toEqual({
      logText: "",
      audit: [],
      cursor: {},
    });
    const missing = new LocalErrorSignalAccess({
      appLogFile: join(logs, "nope.log"),
      auditDir: events,
    });
    expect((await missing.read(undefined)).logText).toBe("");
  });
});

describe("reading the audit log", () => {
  const entry = (at: string, n: number) =>
    `${JSON.stringify({ kind: "warning", at, message: `w${n}` })}\n`;

  it("reads new entries of the cursor's day, then every later day; skips torn lines", async () => {
    await mkdir(events, { recursive: true });
    const access = new LocalErrorSignalAccess({ auditDir: events });
    await writeFile(
      join(events, "2026-11-30.jsonl"),
      entry("2026-11-30T23:00:00.000Z", 0),
    );
    await writeFile(
      join(events, "2026-12-01.jsonl"),
      entry("2026-12-01T08:00:00.000Z", 1),
    );
    const first = await access.read(undefined);
    // A first read starts at the newest day.
    expect(first.audit.map((e) => (e as { message: string }).message)).toEqual([
      "w1",
    ]);
    expect(first.cursor.audit).toMatchObject({ file: "2026-12-01.jsonl" });

    await appendFile(
      join(events, "2026-12-01.jsonl"),
      `${entry("2026-12-01T23:59:00.000Z", 2)}{"torn": \n`,
    );
    await writeFile(
      join(events, "2026-12-02.jsonl"),
      entry("2026-12-02T00:01:00.000Z", 3),
    );
    const next = await access.read(first.cursor);
    expect(next.audit.map((e) => (e as { message: string }).message)).toEqual([
      "w2",
      "w3",
    ]);
    expect(next.cursor.audit).toMatchObject({ file: "2026-12-02.jsonl" });
    expect((await access.read(next.cursor)).audit).toEqual([]);

    // The cursor's day was pruned: later days are read from the start.
    await rm(join(events, "2026-12-01.jsonl"));
    await rm(join(events, "2026-12-02.jsonl"));
    await writeFile(
      join(events, "2026-12-03.jsonl"),
      entry("2026-12-03T00:01:00.000Z", 4),
    );
    const cursor: ErrorSignalCursor = next.cursor;
    expect(
      (await access.read(cursor)).audit.map(
        (e) => (e as { message: string }).message,
      ),
    ).toEqual(["w4"]);
  });

  it("propagates non-ENOENT filesystem errors instead of silently swallowing them", async () => {
    await mkdir(events, { recursive: true });
    // Put a directory where a file is expected (`EISDIR` when read).
    const broken = join(events, "2026-12-05.jsonl");
    await mkdir(broken);
    const access = new LocalErrorSignalAccess({ auditDir: events });
    await expect(access.read(undefined)).rejects.toThrow();
  });
});
