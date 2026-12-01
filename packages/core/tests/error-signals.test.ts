// The error monitor's pure engine (engines/error-signals.ts): parsing the
// app log in the formats app-log.ts / log-dedupe.ts / core-log.ts write,
// audit entries, fingerprints, noise filters and grouping. Fixtures are
// lines as those writers produce them.

import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/contracts/automations.js";
import type { ErrorGroup, ErrorRecord } from "../src/contracts/errors.js";
import {
  auditErrorRecords,
  compileIgnorePatterns,
  displayText,
  errorFacts,
  errorFingerprint,
  errorNoiseReason,
  foldErrorRecords,
  normalizeErrorText,
  parseLogErrors,
  windowCount,
} from "../src/engines/error-signals.js";

const TASK_A = "3f2b8c1e-9d4a-4b6f-8e2a-1c5d7f9b0a12";
const TASK_B = "a81e44d0-2c3b-4e5f-9a6b-7c8d9e0f1a2b";

/** A slice of main.log: info noise, a crash with its stack, core lines, a renderer error, a dedupe note. */
const MAIN_LOG = [
  "2026-12-01T10:00:00.000Z [LOG] [main] Harbormaster 0.10.0 starting",
  "2026-12-01T10:00:00.120Z [LOG] [main] PATH: /usr/bin:/bin",
  "2026-12-01T10:00:05.000Z [ERROR] [main] uncaughtException: TypeError: Cannot read properties of undefined (reading 'worktreePath')",
  "    at resolveWorkspace (/Applications/Harbormaster.app/Contents/Resources/app.asar/out/main/index.js:4211:33)",
  "    at async CoreManager.startTask (/Applications/Harbormaster.app/Contents/Resources/app.asar/node_modules/@harbormaster/core/dist/manager/core-manager.js:1880:21)",
  '2026-12-01T10:00:06.000Z [INFO] [core:launch] launch queued {"taskId":"' +
    TASK_A +
    '"}',
  `2026-12-01T10:00:07.000Z [ERROR] [core:git] worktree create failed {"taskId":"${TASK_A}","worktreePath":"/Users/gal/.harbormaster/worktrees/acme-widgets/gal-fix-1234","ms":812,"outcome":"failed","error":"fatal: '/Users/gal/.harbormaster/worktrees/acme-widgets/gal-fix-1234' already exists"}`,
  "2026-12-01T10:00:08.000Z [WARN] [core:refresh] PR status lookup failed (transient)",
  "2026-12-01T10:00:09.000Z [ERROR] [renderer] window.onerror: TypeError: board.columns is undefined",
  "TypeError: board.columns is undefined",
  "    at Board (file:///Applications/Harbormaster.app/Contents/Resources/app.asar/out/renderer/assets/index-9f8e7d6c.js:1:48211)",
  '2026-12-01T10:01:07.000Z [ERROR] … repeated 4 times in 60s: [core:git] worktree create failed {"taskId":"' +
    TASK_B +
    '","worktreePath":"/Users/gal/.harbormaster/worktrees/acme-widgets/gal-fix-1299","ms":790,"outcome":"failed","error":"fatal: \'/Users/gal/.harbormaster/worktrees/ac…',
  "2026-12-01T10:01:10.000Z [LOG] … repeated 12 times in 60s: [health] lag=3ms rss=412MB",
  "",
].join("\n");

describe("parsing main.log", () => {
  const records = parseLogErrors(MAIN_LOG);

  it("finds ERROR lines with their stack, and dedupe notes of error lines (as N occurrences)", () => {
    expect(
      records.map((record) => [record.at, record.occurrences, record.summary]),
    ).toEqual([
      [
        "2026-12-01T10:00:05.000Z",
        1,
        "[main] uncaughtException: TypeError: Cannot read properties of undefined (reading 'worktreePath')",
      ],
      [
        "2026-12-01T10:00:07.000Z",
        1,
        expect.stringMatching(
          /^\[core:git\] worktree create failed \{"taskId"/,
        ),
      ],
      [
        "2026-12-01T10:00:09.000Z",
        1,
        "[renderer] window.onerror: TypeError: board.columns is undefined",
      ],
      ["2026-12-01T10:01:07.000Z", 4, expect.stringContaining("[core:git]")],
    ]);
    // The stack lines belong to the crash, not to the next record.
    expect(records[0]?.sample.split("\n")).toEqual([
      "2026-12-01T10:00:05.000Z [ERROR] [main] uncaughtException: TypeError: Cannot read properties of undefined (reading 'worktreePath')",
      "    at resolveWorkspace (/Applications/Harbormaster.app/Contents/Resources/app.asar/out/main/index.js:4211:33)",
      "    at async CoreManager.startTask (/Applications/Harbormaster.app/Contents/Resources/app.asar/node_modules/@harbormaster/core/dist/manager/core-manager.js:1880:21)",
    ]);
    expect(records[2]?.sample).toContain("index-9f8e7d6c.js");
  });

  it("a dedupe note groups with the line it repeats (other task, path and duration, capped quote)", () => {
    expect(records[3]?.key).toBe(records[1]?.key);
    expect(errorFingerprint(records[3]?.key ?? "")).toBe(
      errorFingerprint(records[1]?.key ?? ""),
    );
    expect(records[0]?.key).not.toBe(records[2]?.key);
  });

  it("…also when a number in the repeated copy is longer, shifting where the quote is cut", () => {
    const line = (ms: number) =>
      `[core:worktree] worktree remove failed {"taskId":"${TASK_A}","ms":${ms},"outcome":"failed","error":"git worktree remove exited 128: fatal: the worktree contains modified or untracked files, use --force to delete it"}`;
    const original = parseLogErrors(
      `2026-12-01T10:00:00.000Z [ERROR] ${line(95)}\n`,
    );
    const quoted = `${line(10234).slice(0, 200)}…`;
    const note = parseLogErrors(
      `2026-12-01T10:01:00.000Z [ERROR] … repeated 3 times in 60s: ${quoted}\n`,
    );
    expect(note[0]?.occurrences).toBe(3);
    expect(note[0]?.key).toBe(original[0]?.key);
  });

  it("shows the home folder as ~ in summaries and samples", () => {
    expect(records[1]?.summary).not.toContain("/Users/gal");
    expect(records[1]?.sample).toContain("~/.harbormaster/worktrees");
  });

  it("an uncaughtException counts at any level; a line torn mid-write still parses; CRLF is tolerated", () => {
    const text =
      "2026-12-01T10:00:00.000Z [LOG] [main] unhandledRejection: Error: boom\r\n" +
      "2026-12-01T10:00:01.000Z [ERROR] [delivery] pass failed: Error: EPIPE";
    expect(parseLogErrors(text).map((record) => record.summary)).toEqual([
      "[main] unhandledRejection: Error: boom",
      "[delivery] pass failed: Error: EPIPE",
    ]);
    expect(parseLogErrors("")).toEqual([]);
    expect(parseLogErrors("    at orphan stack line\nno timestamp")).toEqual(
      [],
    );
  });
});

describe("normalizing into fingerprints", () => {
  it("strips timestamps, uuids (task ids), paths under home and file URLs, hex ids, PR numbers and numbers", () => {
    expect(
      normalizeErrorText(
        `2026-12-01T10:00:07.123Z task ${TASK_A} at /Users/gal/Code/acme/src/a.ts:12:4 file:///Applications/H.app/x.js:1:2 commit ca9bdff2aa PR #24161 took 812ms`,
      ),
    ).toBe("<ts> task <id> at <path> <path> commit <hex> pr #<n> took <n>ms");
    expect(normalizeErrorText("~/.harbormaster/tasks.json   locked\n")).toBe(
      "<path> locked",
    );
    // Words that merely look hex-ish stay.
    expect(normalizeErrorText("deadbeef accepted")).toBe("deadbeef accepted");
  });

  it("the same error from two tasks has one fingerprint; a different error another", () => {
    const one = parseLogErrors(
      `2026-12-01T10:00:00.000Z [ERROR] [presence] report for ${TASK_A} failed: Error: ENOENT: no such file or directory, open '/Users/gal/.harbormaster/presence/${TASK_A}.json'\n`,
    );
    const two = parseLogErrors(
      `2026-12-02T11:30:00.000Z [ERROR] [presence] report for ${TASK_B} failed: Error: ENOENT: no such file or directory, open '/Users/ann/.harbormaster/presence/${TASK_B}.json'\n`,
    );
    const other = parseLogErrors(
      `2026-12-02T11:30:00.000Z [ERROR] [presence] end for ${TASK_B} failed: Error: EACCES\n`,
    );
    expect(errorFingerprint(one[0]?.key ?? "")).toBe(
      errorFingerprint(two[0]?.key ?? ""),
    );
    expect(errorFingerprint(one[0]?.key ?? "")).not.toBe(
      errorFingerprint(other[0]?.key ?? ""),
    );
    expect(errorFingerprint("x")).toMatch(/^[0-9a-f]{12}$/);
  });

  it("displayText keeps paths readable but hides the user name", () => {
    expect(displayText("open /Users/gal/x and /home/ann/y")).toBe(
      "open ~/x and ~/y",
    );
  });
});

const AUDIT: AuditEntry[] = [
  {
    kind: "event",
    at: "2026-12-01T10:00:00.000Z",
    event: {
      specversion: "1.0",
      id: "ev-gh",
      source: "github",
      type: "github.pr.mergedChanged",
      subject: `task/${TASK_A}`,
      time: "2026-12-01T10:00:00.000Z",
    },
  },
  {
    kind: "action",
    at: "2026-12-01T10:00:00.000Z",
    taskId: TASK_A,
    ruleId: "pr-merged-enter-deploy",
    ruleLabel: "PR merged",
    file: "types/development.yaml",
    line: 12,
    eventId: "ev-gh",
    eventType: "github.pr.mergedChanged",
    action: "move",
    outcome: "failed",
    detail: `git error: cannot lock ref 'refs/heads/gal/fix-1234' in /Users/gal/Code/acme`,
    reason: "git error",
  },
  {
    kind: "action",
    at: "2026-12-01T10:00:00.000Z",
    ruleId: "pr-approved",
    file: "types/development.yaml",
    line: 40,
    eventId: "ev-gh",
    eventType: "github.pr.mergedChanged",
    action: "move",
    outcome: "applied",
  },
  {
    kind: "warning",
    at: "2026-12-01T10:00:00.000Z",
    message:
      "Automation stale-check (general.yaml:3): condition failed: No such key: checks",
    ruleId: "stale-check",
    file: "general.yaml",
    line: 3,
    eventId: "ev-gh",
  },
  // The error automation's own events and failures never feed back.
  {
    kind: "event",
    at: "2026-12-01T10:00:00.000Z",
    event: {
      specversion: "1.0",
      id: "ev-err",
      source: "errors",
      type: "errors.error.appeared",
      subject: "errors/abc",
      time: "2026-12-01T10:00:00.000Z",
    },
  },
  {
    kind: "action",
    at: "2026-12-01T10:00:00.000Z",
    ruleId: "harbormaster-error-inbox",
    file: "general.yaml",
    line: 20,
    eventId: "ev-err",
    eventType: "errors.error.appeared",
    action: "inbox",
    outcome: "failed",
    detail: "inbox is not configured",
  },
  {
    kind: "warning",
    at: "2026-12-01T10:00:00.000Z",
    message: "template failed: No such key: summary",
    eventId: "ev-err",
  },
];

describe("audit entries", () => {
  it("failed actions and warnings become records; applied actions, events and the monitor's own entries do not", () => {
    const records = auditErrorRecords(AUDIT);
    expect(records.map((record) => record.summary)).toEqual([
      "Automation \"PR merged\": move failed: git error: cannot lock ref 'refs/heads/gal/fix-1234' in ~/Code/acme",
      "Automation warning: Automation stale-check (general.yaml:3): condition failed: No such key: checks",
    ]);
    expect(records.every((record) => record.origin === "audit")).toBe(true);
    expect(records[0]?.key).toMatch(
      /^audit:action:pr-merged-enter-deploy:move:git error: cannot lock ref/,
    );
  });
});

describe("noise", () => {
  const log = (summary: string): ErrorRecord => ({
    origin: "log",
    at: "2026-12-01T10:00:00.000Z",
    summary,
    sample: summary,
    key: `log:${summary}`,
    occurrences: 1,
  });

  it("network, timeouts, 5xx, rate limits and sign-in prompts are noise; a real bug is not", () => {
    expect(
      errorNoiseReason(log("[main] refresh failed: Error: read ECONNRESET")),
    ).toBe("network");
    expect(
      errorNoiseReason(
        log("[core:github] gh: error connecting to api.github.com"),
      ),
    ).toBe("network");
    expect(
      errorNoiseReason(
        log("[main] fetch failed: net::ERR_INTERNET_DISCONNECTED"),
      ),
    ).toBe("network");
    expect(
      errorNoiseReason(log("[core:git] git fetch timed out after 20000ms")),
    ).toBe("transient");
    expect(errorNoiseReason(log("gh: HTTP 502 Bad Gateway"))).toBe("transient");
    expect(
      errorNoiseReason(log("GraphQL: API rate limit exceeded for user ID 1")),
    ).toBe("noise");
    expect(
      errorNoiseReason(
        log("You are not logged into any GitHub hosts. Run gh auth login"),
      ),
    ).toBe("noise");
    expect(
      errorNoiseReason(
        log("[main] uncaughtException: TypeError: x is undefined"),
      ),
    ).toBeUndefined();
  });

  it("ignorePatterns are case-insensitive regular expressions; an invalid one matches as text", () => {
    const ignore = compileIgnorePatterns(["plannotator.*exited", "a(b", 7, ""]);
    expect(ignore).toHaveLength(2);
    expect(
      errorNoiseReason(log("[review] Plannotator has EXITED early"), ignore),
    ).toBe("ignored");
    expect(errorNoiseReason(log("weird a(b failure"), ignore)).toBe("ignored");
    expect(compileIgnorePatterns("nope")).toEqual([]);
  });

  it("an audit record's sample (the action's rendered input) is not matched, only its summary", () => {
    expect(
      errorNoiseReason({
        origin: "audit",
        summary: 'Automation "x": createTask failed: title missing',
        sample: '{"with":{"prompt":"handle the rate limit"}}',
      }),
    ).toBeUndefined();
  });
});

describe("grouping", () => {
  const at = (minute: number, seconds = 0) =>
    new Date(Date.UTC(2026, 11, 1, 10, minute, seconds)).toISOString();
  const crash = (minute: number, occurrences = 1): ErrorRecord => ({
    origin: "log",
    at: at(minute),
    summary: `[main] uncaughtException: boom (${minute})`,
    sample: `sample ${minute}`,
    key: "log:[main] uncaughtexception: boom",
    occurrences,
  });
  const options = (minute: number) => ({
    now: new Date(at(minute)),
    windowMs: 60 * 60_000,
    minOccurrences: 3,
  });
  const only = (groups: Record<string, ErrorGroup>): ErrorGroup => {
    const values = Object.values(groups);
    expect(values).toHaveLength(1);
    return values[0] as ErrorGroup;
  };

  it("counts, first/last seen, the latest summary, the newest three samples; alerts at the threshold", () => {
    let groups = foldErrorRecords({}, [crash(1), crash(2)], options(2));
    expect(only(groups)).toMatchObject({
      count: 2,
      firstSeen: at(1),
      lastSeen: at(2),
      alerting: false,
    });
    groups = foldErrorRecords(groups, [crash(3), crash(4)], options(4));
    const group = only(groups);
    expect(group).toMatchObject({
      fingerprint: errorFingerprint("log:[main] uncaughtexception: boom"),
      count: 4,
      firstSeen: at(1),
      lastSeen: at(4),
      summary: "[main] uncaughtException: boom (4)",
      samples: ["sample 2", "sample 3", "sample 4"],
      alerting: true,
    });
    expect(windowCount(group)).toBe(4);
    expect(errorFacts(group, { threshold: 3 })).toEqual({
      fingerprint: group.fingerprint,
      summary: "[main] uncaughtException: boom (4)",
      count: 4,
      windowCount: 4,
      firstSeen: at(1),
      lastSeen: at(4),
      sample: "sample 4",
      origin: "log",
      threshold: 3,
    });
  });

  it("a dedupe note's N occurrences count toward the threshold", () => {
    const groups = foldErrorRecords({}, [crash(1), crash(2, 5)], options(2));
    expect(only(groups)).toMatchObject({ count: 6, alerting: true });
  });

  it("keeps alerting while the window holds an occurrence (no flapping at the threshold), stops once it is empty", () => {
    let groups = foldErrorRecords(
      {},
      [crash(0), crash(1), crash(2)],
      options(2),
    );
    expect(only(groups).alerting).toBe(true);
    // 61 minutes later the first two left the window: one left, still alerting.
    groups = foldErrorRecords(groups, [], {
      ...options(2),
      now: new Date(Date.parse(at(1)) + 61 * 60_000),
    });
    expect(windowCount(only(groups))).toBe(1);
    expect(only(groups).alerting).toBe(true);
    groups = foldErrorRecords(groups, [], {
      ...options(2),
      now: new Date(Date.parse(at(2)) + 61 * 60_000),
    });
    expect(only(groups)).toMatchObject({ alerting: false, count: 3 });
    // A quiet week later the group is forgotten.
    groups = foldErrorRecords(groups, [], {
      ...options(2),
      now: new Date(Date.parse(at(2)) + 8 * 24 * 60 * 60_000),
    });
    expect(groups).toEqual({});
  });

  it("drops noise and records older than the window (a first read's old history)", () => {
    const groups = foldErrorRecords(
      {},
      [
        { ...crash(0), summary: "fetch failed: ECONNRESET", key: "log:net" },
        { ...crash(0), at: "2026-11-30T09:00:00.000Z" },
        { ...crash(0), at: "not a time" },
      ],
      options(5),
    );
    expect(groups).toEqual({});
  });

  it("keeps at most 100 groups, alerting and recent ones first", () => {
    const many: ErrorRecord[] = Array.from({ length: 120 }, (_, n) => ({
      ...crash(1),
      at: at(1, n % 60),
      key: `log:error ${String.fromCharCode(97 + (n % 26))}${n}`,
    }));
    const groups = foldErrorRecords({}, many, options(2));
    expect(Object.keys(groups)).toHaveLength(100);
  });
});
