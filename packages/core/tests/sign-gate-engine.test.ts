// Unit tests for the pure Sign & Push gate engine
// (docs/pr-ops-port/sign-gate.md) and the staged-numstat parser.

import { describe, expect, it } from "vitest";
import { parseNumstat } from "../src/access/git-staging-access.js";
import type { GlobalConfig, Task } from "../src/contracts/model.js";
import { SIGN_GATE_INBOX_KIND } from "../src/contracts/sign-gate.js";
import {
  buildSignGateInboxItem,
  normalizeCommitMessage,
  proposeCommitRefusal,
  quoteShellArg,
  readSignAndPushData,
  resolveCommitPolicy,
  signAndPushCommand,
  signAndPushPlan,
  signGateItemData,
  signGateProgress,
} from "../src/engines/sign-gate.js";

const config = (launch?: GlobalConfig["launch"]): GlobalConfig => ({
  automation: true,
  captureAgentBrowser: false,
  ...(launch ? { launch } : {}),
});

const task: Task = {
  id: "t1",
  kind: "task",
  phase: "in-progress",
  type: "development",
  stage: "in-progress",
  title: "Fix the flaky test",
  repositoryId: "github.com/acme/web",
  branch: "fix-flaky-t1",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  stateChangedAt: "2026-12-01T00:00:00.000Z",
};

const itemInput = {
  task,
  worktreePath: "/wt/web/fix-flaky",
  branch: "fix-flaky-t1",
  message: "Fix the flaky test\n\nRetry the socket once.",
  messageFile: "/state/commit-proposals/t1.txt",
  headCommit: "a".repeat(40),
  staged: {
    files: 2,
    insertions: 10,
    deletions: 3,
    stat: " a.ts | 8 +++++--\n b.ts | 5 +++--",
  },
};

describe("resolveCommitPolicy", () => {
  it("prefers the repository override, then launch.commitPolicy, then agent", () => {
    expect(resolveCommitPolicy({ config: config() })).toBe("agent");
    expect(
      resolveCommitPolicy({ config: config({ commitPolicy: "human-signs" }) }),
    ).toBe("human-signs");
    expect(
      resolveCommitPolicy({
        repository: { commitPolicy: "agent" },
        config: config({ commitPolicy: "human-signs" }),
      }),
    ).toBe("agent");
    expect(
      resolveCommitPolicy({
        repository: { commitPolicy: "human-signs" },
        config: config(),
      }),
    ).toBe("human-signs");
  });
});

describe("normalizeCommitMessage", () => {
  it("trims trailing whitespace and leading blank lines, rejects empty or non-string", () => {
    expect(normalizeCommitMessage("\n\nSubject\n\nBody  \n\n")).toBe(
      "Subject\n\nBody",
    );
    expect(() => normalizeCommitMessage("  \n ")).toThrow(/must not be empty/);
    expect(() => normalizeCommitMessage(42)).toThrow(/must be a string/);
    expect(() => normalizeCommitMessage("x".repeat(20_001))).toThrow(
      /too long/,
    );
  });
});

describe("proposeCommitRefusal", () => {
  const ok = { task, policy: "human-signs" as const, worktreePath: "/wt" };
  it("allows a human-signs author task with a worktree", () => {
    expect(proposeCommitRefusal(ok)).toBeUndefined();
  });
  it("refuses agent policy, reviewers, repository-less, worktree-less and done tasks", () => {
    expect(proposeCommitRefusal({ ...ok, policy: "agent" })).toMatch(
      /policy is "agent"/,
    );
    expect(
      proposeCommitRefusal({
        ...ok,
        task: { ...task, pr: { number: 3, state: "open", role: "reviewer" } },
      }),
    ).toMatch(/reviewer task never commits/);
    const { repositoryId: _r, ...noRepo } = task;
    expect(proposeCommitRefusal({ ...ok, task: noRepo })).toMatch(
      /repository task with a branch/,
    );
    expect(proposeCommitRefusal({ task, policy: "human-signs" })).toMatch(
      /No worktree/,
    );
    expect(
      proposeCommitRefusal({ ...ok, task: { ...task, phase: "done" } }),
    ).toMatch(/already done/);
  });
});

describe("signAndPushCommand", () => {
  it("commits with the message file then pushes the branch, quoting what needs it", () => {
    expect(
      signAndPushCommand({ messageFile: "/s/t1.txt", branch: "alice/fix-1" }),
    ).toBe("git commit -F /s/t1.txt && git push -u origin alice/fix-1");
    expect(
      signAndPushCommand({
        messageFile: "/Users/a b/it's.txt",
        branch: "fix",
        edit: true,
      }),
    ).toBe(
      "git commit -e -F '/Users/a b/it'\\''s.txt' && git push -u origin fix",
    );
    expect(quoteShellArg("$(rm -rf ~)")).toBe("'$(rm -rf ~)'");
  });
});

describe("buildSignGateInboxItem", () => {
  it("is a Priority item showing repository, branch, PR, diffstat and message, with the four buttons", () => {
    const item = buildSignGateInboxItem(itemInput);
    expect(item).toMatchObject({
      kind: SIGN_GATE_INBOX_KIND,
      source: "harbormaster",
      priority: true,
      title: "Ready to sign & push: Fix the flaky test",
      taskId: "t1",
    });
    expect(item.body).toContain("**Repository:** github.com/acme/web");
    expect(item.body).toContain("**Branch:** `fix-flaky-t1`");
    expect(item.body).toContain("none yet (a draft opens after the push)");
    expect(item.body).toContain("2 files changed, +10 −3");
    expect(item.body).toContain(" a.ts | 8 +++++--");
    expect(item.body).toContain("Retry the socket once.");
    expect(item.buttons.map((b) => [b.id, b.action])).toEqual([
      ["sign-and-push", "signAndPush"],
      ["edit-and-sign", "signAndPush"],
      ["open", "openTask"],
      ["dismiss", "dismiss"],
    ]);
    expect(item.buttons[0]?.with).toEqual({
      taskId: "t1",
      worktreePath: "/wt/web/fix-flaky",
      branch: "fix-flaky-t1",
      messageFile: "/state/commit-proposals/t1.txt",
      headCommit: "a".repeat(40),
    });
    expect(item.buttons[1]?.with).toMatchObject({ edit: true });
  });

  it("names an existing PR", () => {
    const item = buildSignGateInboxItem({
      ...itemInput,
      task: {
        ...task,
        pr: {
          number: 12,
          state: "draft",
          url: "https://github.com/acme/web/pull/12",
        },
      },
    });
    expect(item.body).toContain(
      "**Pull request:** #12 (https://github.com/acme/web/pull/12)",
    );
  });

  it("round-trips through signGateItemData and plans the pane line", () => {
    const fields = buildSignGateInboxItem(itemInput);
    const item = { ...fields, id: "i1", createdAt: "2026-12-01T00:00:00Z" };
    const data = signGateItemData(item);
    expect(data?.taskId).toBe("t1");
    expect(signGateItemData({ ...item, resolvedAt: "x" })).toBeUndefined();
    expect(signGateItemData({ ...item, kind: "rule" })).toBeUndefined();
    const edit = readSignAndPushData(item.buttons[1]?.with);
    expect(edit && signAndPushPlan(edit)).toEqual({
      taskId: "t1",
      cwd: "/wt/web/fix-flaky",
      branch: "fix-flaky-t1",
      messageFile: "/state/commit-proposals/t1.txt",
      command:
        "git commit -e -F /state/commit-proposals/t1.txt && git push -u origin fix-flaky-t1",
    });
    expect(readSignAndPushData({ taskId: "t1" })).toBeUndefined();
  });
});

describe("signGateProgress", () => {
  const data = { headCommit: "aaa" };
  it("pending while HEAD is unchanged, committed until origin has the new HEAD, then pushed", () => {
    expect(
      signGateProgress(data, { headCommit: "aaa", remoteCommit: "aaa" }),
    ).toBe("pending");
    expect(signGateProgress(data, { headCommit: "bbb" })).toBe("committed");
    expect(
      signGateProgress(data, { headCommit: "bbb", remoteCommit: "aaa" }),
    ).toBe("committed");
    expect(
      signGateProgress(data, { headCommit: "bbb", remoteCommit: "bbb" }),
    ).toBe("pushed");
  });
});

describe("parseNumstat", () => {
  it("sums text files and counts binary files", () => {
    expect(parseNumstat("3\t1\ta.ts\n-\t-\timg.png\n10\t0\tb.ts\n")).toEqual({
      files: 3,
      insertions: 13,
      deletions: 1,
    });
    expect(parseNumstat("")).toEqual({ files: 0, insertions: 0, deletions: 0 });
  });
});
