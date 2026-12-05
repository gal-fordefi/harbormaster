// The Jira bridge end to end through createCore (real temp git repo, fake
// GitHub, fake Jira; never a real gh or Jira call): refresh() reads the
// task's issue, puts it on the task (`Task.jira`, the board chip), and the
// shipped automations propose updates as inbox items; nothing is written
// to Jira until the item's Apply (`jiraApply`) is pressed, which moves the
// issue, comments, audits, and resolves the item. A failed apply stays
// open, is audited, and says why.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CommitLogEntry,
  PullRequestAccess,
  PullRequestStatus,
} from "../src/contracts/github.js";
import type {
  Clock,
  JiraAccess,
  JiraIssue,
  JiraSite,
  JiraTransition,
} from "../src/contracts/index.js";
import { type Core, createCore } from "../src/index.js";

const execFileAsync = promisify(execFile);
const git = async (args: string[], cwd?: string) =>
  (await execFileAsync("git", args, { cwd })).stdout.trim();

class MutableClock implements Clock {
  constructor(public current: Date) {}
  now(): Date {
    return this.current;
  }
}

class FakePullRequests implements PullRequestAccess {
  statusByBranch = new Map<string, PullRequestStatus | undefined>();
  async status(_repo: string, branch: string) {
    return this.statusByBranch.get(branch);
  }
  async ensureOpen(): Promise<PullRequestStatus> {
    throw new Error("not used");
  }
  async squashMerge(): Promise<PullRequestStatus> {
    throw new Error("not used");
  }
  async containsCommit(): Promise<boolean> {
    return true;
  }
  async commitLog(): Promise<CommitLogEntry[]> {
    return [];
  }
}

class FakeJira implements JiraAccess {
  issues = new Map<string, JiraIssue>();
  available: JiraTransition[] = [
    {
      id: "21",
      name: "Review",
      to: { name: "In Review", statusCategory: "in-progress" },
    },
    { id: "31", name: "Close", to: { name: "Done", statusCategory: "done" } },
  ];
  writes: Array<{ verb: string; key: string; value: unknown }> = [];
  async issue(_site: JiraSite, key: string) {
    return this.issues.get(key);
  }
  async search(
    _site: JiraSite,
    request: import("../src/contracts/jira.js").JiraSearchRequest,
  ) {
    const issues = [...this.issues.values()];
    if (request.jql.includes("currentUser")) {
      return issues.filter((issue) => issue.statusCategory !== "done");
    }
    const keys = [...request.jql.matchAll(/"([A-Z][A-Z0-9]+-\d+)"/g)].map(
      (match) => match[1],
    );
    if (keys.length > 0) {
      return issues.filter((issue) => keys.includes(issue.key));
    }
    return issues.slice(0, request.maxResults);
  }
  async transitions(): Promise<JiraTransition[]> {
    return this.available;
  }
  async transition(_site: JiraSite, key: string, transitionId: string) {
    this.writes.push({ verb: "transition", key, value: transitionId });
    const target = this.available.find((t) => t.id === transitionId);
    const current = this.issues.get(key);
    if (current && target) {
      this.issues.set(key, {
        ...current,
        status: target.to.name,
        statusCategory: target.to.statusCategory,
      });
    }
  }
  async comment(_site: JiraSite, key: string, body: string) {
    this.writes.push({ verb: "comment", key, value: body });
    return { id: "c1" };
  }
}

const pr = (overrides: Partial<PullRequestStatus> = {}): PullRequestStatus => ({
  number: 7,
  url: "https://github.com/acme/repo/pull/7",
  state: "OPEN",
  isDraft: false,
  reviewRequested: false,
  reviewSubmitted: false,
  checkedAt: "2026-01-01T00:00:00Z",
  title: "HM-12: Fix login",
  ...overrides,
});

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

let counter = 0;

async function fixture(): Promise<{
  core: Core;
  jira: FakeJira;
  pullRequests: FakePullRequests;
  clock: MutableClock;
  repositoryId: string;
}> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-jira-")),
  );
  roots.push(root);
  const stateDir = join(root, "state");
  const codeRoot = join(root, "Code");
  await mkdir(stateDir, { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  const bare = join(root, "upstream.git");
  await git(["init", "-q", "--bare", "-b", "main", bare]);
  const checkout = join(codeRoot, "repo");
  await git(["clone", "-q", bare, checkout]);
  await git(
    [
      "-c",
      "user.name=Harbormaster Test",
      "-c",
      "user.email=harbormaster-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "init",
    ],
    checkout,
  );
  await git(["push", "-q", "origin", "main"], checkout);
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({
      automation: true,
      codeRoot,
      branchPrefix: "",
      sources: {
        jira: {
          settings: {
            siteUrl: "https://acme.atlassian.net",
            email: "me@acme.dev",
            projectKeys: ["HM"],
          },
        },
      },
    }),
  );
  const jira = new FakeJira();
  const pullRequests = new FakePullRequests();
  const clock = new MutableClock(new Date("2026-01-01T00:00:00.000Z"));
  const core = createCore({
    stateDir,
    clock,
    ids: { next: () => `id-${(++counter).toString().padStart(8, "0")}` },
    pullRequests,
    versions: { fetchText: async () => "" },
    jira,
  });
  const [repo] = await core.commands.listRepositories();
  if (!repo) throw new Error("fixture repo not discovered");
  return { core, jira, pullRequests, clock, repositoryId: repo.id };
}

describe("Jira bridge through createCore", () => {
  it("chip on the task, review proposal on PR open, Apply transitions; the done proposal comments", async () => {
    const f = await fixture();
    f.jira.issues.set("HM-12", {
      key: "HM-12",
      summary: "Fix login",
      status: "To Do",
      statusCategory: "todo",
      labels: [],
      url: "https://acme.atlassian.net/browse/HM-12",
    });
    const task = await f.core.commands.createTask({
      title: "Fix login",
      initialPrompt: "do it",
      repositoryId: f.repositoryId,
      start: true,
      branch: "alice/fix-login",
    });
    f.pullRequests.statusByBranch.set(task.branch as string, pr());
    await f.core.commands.refresh();

    expect((await f.core.commands.getTask(task.id))?.jira).toEqual({
      key: "HM-12",
      summary: "Fix login",
      status: "To Do",
      statusCategory: "todo",
      url: "https://acme.atlassian.net/browse/HM-12",
    });
    const [proposal] = await f.core.commands.listInbox();
    expect(proposal).toMatchObject({
      title: "Jira: move HM-12 to In Review?",
      taskId: task.id,
      source: "jira",
      ruleId: "jira-propose-review",
      buttons: [
        {
          label: "Apply",
          action: "jiraApply",
          with: { key: "HM-12", status: "In Review" },
        },
        { label: "Dismiss", action: "dismiss" },
      ],
    });
    // A proposal is never a write.
    expect(f.jira.writes).toEqual([]);
    // A second tick does not propose again.
    await f.core.commands.refresh();
    expect(await f.core.commands.listInbox()).toHaveLength(1);

    const applyId = proposal?.buttons[0]?.id as string;
    const result = await f.core.commands.resolveInboxItem(
      proposal?.id as string,
      {
        buttonId: applyId,
      },
    );
    expect(result.jira).toEqual({
      key: "HM-12",
      transitionedTo: "In Review",
      commented: false,
      detail: "Jira HM-12: moved To Do → In Review",
    });
    expect(result.item.resolvedBy).toBe(applyId);
    expect(f.jira.writes).toEqual([
      { verb: "transition", key: "HM-12", value: "21" },
    ]);
    const audit = await f.core.commands.listEvents({ taskId: task.id });
    expect(
      audit.filter(
        (entry) => entry.kind === "action" && entry.action === "jiraApply",
      ),
    ).toEqual([
      expect.objectContaining({
        ruleId: "jira-propose-review",
        outcome: "applied",
        detail: "Jira HM-12: moved To Do → In Review",
      }),
    ]);
    // Apply asked for a fresh read: the chip follows on the next tick.
    await f.core.commands.refresh();
    expect((await f.core.commands.getTask(task.id))?.jira?.status).toBe(
      "In Review",
    );

    // The PR merges (no deploy pipeline): propose Done with a comment.
    f.pullRequests.statusByBranch.set(
      task.branch as string,
      pr({ state: "MERGED", mergedAt: "2026-01-01T01:00:00Z" }),
    );
    f.clock.current = new Date("2026-12-01T10:00:00.000Z");
    await f.core.commands.refresh();
    const done = (await f.core.commands.listInbox()).find((item) =>
      item.title.includes("to Done"),
    );
    expect(done?.title).toBe("Jira: move HM-12 to Done?");
    await f.core.commands.resolveInboxItem(done?.id as string, {
      buttonId: done?.buttons[0]?.id as string,
    });
    expect(f.jira.writes.slice(1)).toEqual([
      { verb: "transition", key: "HM-12", value: "31" },
      {
        verb: "comment",
        key: "HM-12",
        value:
          "**PR merged, 1 Dec.** [acme/repo#7](https://github.com/acme/repo/pull/7) merged — Fix login.",
      },
    ]);
  });

  it("a failed apply leaves the item open, is audited, and says why", async () => {
    const f = await fixture();
    f.jira.issues.set("HM-12", {
      key: "HM-12",
      summary: "Fix login",
      status: "To Do",
      statusCategory: "todo",
      labels: [],
      url: "https://acme.atlassian.net/browse/HM-12",
    });
    f.jira.available = [];
    const task = await f.core.commands.createTask({
      title: "HM-12 login",
      initialPrompt: "do it",
      repositoryId: f.repositoryId,
      start: true,
      branch: "alice/login",
    });
    f.pullRequests.statusByBranch.set(
      task.branch as string,
      pr({ title: "Fix login" }),
    );
    await f.core.commands.refresh();
    const [proposal] = await f.core.commands.listInbox();
    await expect(
      f.core.commands.resolveInboxItem(proposal?.id as string, {
        buttonId: proposal?.buttons[0]?.id as string,
      }),
    ).rejects.toThrow(
      "Jira HM-12: failed: no transition from To Do to In Review (available: none)",
    );
    expect((await f.core.commands.listInbox()).map((item) => item.id)).toEqual([
      proposal?.id,
    ]);
    expect(f.jira.writes).toEqual([]);
    const audit = await f.core.commands.listEvents({ taskId: task.id });
    expect(
      audit.find(
        (entry) => entry.kind === "action" && entry.action === "jiraApply",
      ),
    ).toMatchObject({
      outcome: "failed",
      reason: "jira error",
    });
  });
});
