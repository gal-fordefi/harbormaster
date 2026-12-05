import { describe, expect, it } from "vitest";
import type { PrOpsStateSnapshot } from "../src/contracts/pr-ops-import.js";
import {
  buildPrOpsInitialPrompt,
  canAdoptPrOpsWorktree,
  isPrOpsTaskFinished,
  planPrOpsImport,
  prOpsEscalationDedupeKey,
  prOpsRepoToRepositoryId,
  prOpsTaskJiraIssue,
  prOpsTaskType,
} from "../src/engines/pr-ops-import.js";

const snapshot: PrOpsStateSnapshot = {
  statePath: "/tmp/state.json",
  readAt: "2026-01-01T00:00:00Z",
  dismissedEscalationIds: ["esc-old"],
  jiraTickets: {
    "SEC-16": {
      key: "SEC-16",
      summary: "Runner egress",
      status: "In Progress",
      status_bucket: "in_progress",
      url: "https://acme.atlassian.net/browse/SEC-16",
    },
  },
  tasks: [
    {
      id: "a",
      title: "Active",
      kind: "code",
      status: "running",
      repo: "arnac-io/infra-runners",
      pr_url: "https://github.com/arnac-io/infra-runners/pull/1",
      jira_key: "SEC-16",
      worktree: "/wt/active",
    },
    {
      id: "b",
      title: "Done",
      kind: "research",
      status: "completed",
    },
  ],
  escalations: [
    {
      id: "esc-open",
      pr_url: "https://github.com/arnac-io/infra-runners/pull/1",
      summary: "Need decision",
    },
    {
      id: "esc-old",
      summary: "Dismissed",
    },
  ],
};

describe("pr-ops-import engine", () => {
  it("maps owner/repo to repository id", () => {
    expect(prOpsRepoToRepositoryId("arnac-io/infra-runners")).toBe(
      "github.com/arnac-io/infra-runners",
    );
  });

  it("detects finished statuses", () => {
    expect(isPrOpsTaskFinished("completed")).toBe(true);
    expect(isPrOpsTaskFinished("running")).toBe(false);
  });

  it("builds prompt with context block", () => {
    const text = buildPrOpsInitialPrompt({
      id: "x",
      title: "T",
      kind: "auto",
      status: "backlog",
      prompt: "Hello",
      context: { note: 1 },
    });
    expect(text).toContain("Hello");
    expect(text).toContain("```json");
  });

  it("derives task type from kind and PR", () => {
    expect(
      prOpsTaskType(
        { id: "x", title: "t", kind: "research", status: "backlog" },
        false,
      ),
    ).toBe("chat");
    expect(
      prOpsTaskType(
        { id: "x", title: "t", kind: "code", status: "backlog" },
        false,
      ),
    ).toBe("development");
    expect(
      prOpsTaskType(
        { id: "x", title: "t", kind: "auto", status: "backlog" },
        true,
      ),
    ).toBe("development");
  });

  it("maps jira ticket to task jira chip fields", () => {
    const issue = prOpsTaskJiraIssue(
      snapshot.tasks[0]!,
      snapshot.jiraTickets,
      "https://acme.atlassian.net",
    );
    expect(issue?.key).toBe("SEC-16");
    expect(issue?.statusCategory).toBe("in-progress");
  });

  it("plans import with idempotency and adoption", () => {
    const plan = planPrOpsImport({
      snapshot,
      ledger: {
        batches: {},
        importedTaskIds: { a: "batch-1" },
        importedEscalationIds: {},
      },
      existingPrOpsTaskIds: new Set(),
      taskByPrUrl: new Map(),
      worktreeFacts: (path) =>
        path === "/wt/active"
          ? {
              path,
              exists: true,
              kind: "worktree",
              repositoryId: "github.com/arnac-io/infra-runners",
              branch: "feat/egress",
              alreadyBound: false,
              harbormasterLeftover: false,
            }
          : undefined,
    });
    expect(plan.skippedFinished).toBe(1);
    expect(plan.tasks.find((t) => t.prOpsTaskId === "a")?.action).toBe("skip");
    expect(plan.tasks.find((t) => t.prOpsTaskId === "a")?.reason).toBe(
      "already imported",
    );
    const fresh = plan.tasks.find(
      (t) => t.prOpsTaskId === "a" && t.action === "skip",
    );
    expect(fresh).toBeDefined();
    const esc = plan.escalations.find(
      (e) => e.prOpsEscalationId === "esc-open",
    );
    expect(esc?.action).toBe("import");
    expect(esc?.dedupeKey).toBe(prOpsEscalationDedupeKey("esc-open"));
    expect(
      plan.escalations.find((e) => e.prOpsEscalationId === "esc-old")?.reason,
    ).toBe("dismissed");
  });

  it("refuses unsafe worktree adoption", () => {
    expect(
      canAdoptPrOpsWorktree({
        path: "/wt",
        exists: true,
        kind: "worktree",
        repositoryId: "github.com/a/b",
        alreadyBound: true,
        harbormasterLeftover: false,
      }),
    ).toBe(false);
  });
});
