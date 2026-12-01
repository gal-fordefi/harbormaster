// The built-in `jira` source (engines/sources/jira-source.ts) against a
// fake Jira service: idle until configured, one warning without access,
// keys from PR title / branch / title, polling with the cursor, cached
// issue facts between polls with fresh proposal facts, and failures.

import { describe, expect, it } from "vitest";
import type {
  AutomationRepoView,
  AutomationTaskView,
  Snapshot,
  SourceContext,
  SourceServices,
} from "../src/contracts/automations.js";
import type { JiraIssue, JiraSite } from "../src/contracts/jira.js";
import type { Task } from "../src/contracts/model.js";
import { toAutomationTaskView } from "../src/engines/automations/views.js";
import { jiraSource } from "../src/engines/sources/jira-source.js";

const SETTINGS = {
  siteUrl: "https://acme.atlassian.net",
  email: "me@acme.dev",
  projectKeys: ["HM"],
};

function task(overrides: Partial<Task> = {}): AutomationTaskView {
  return toAutomationTaskView({
    id: "t1",
    kind: "task",
    phase: "in-progress",
    type: "development",
    stage: "in-progress",
    title: "Fix login",
    initialPrompt: "",
    repositoryId: "github.com/acme/widgets",
    branch: "alice/hm-12-login",
    pr: {
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      state: "open",
    },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  });
}

function issue(overrides: Partial<JiraIssue> = {}): JiraIssue {
  return {
    key: "HM-12",
    summary: "Fix login",
    status: "To Do",
    statusCategory: "todo",
    priority: "High",
    labels: ["auth"],
    url: "https://acme.atlassian.net/browse/HM-12",
    ...overrides,
  };
}

class FakeJira {
  issues = new Map<string, JiraIssue>();
  reads: string[] = [];
  sites: JiraSite[] = [];
  fail: Error | undefined;
  repoll = false;
  services(): NonNullable<SourceServices["jira"]> {
    return {
      issue: async (site, key) => {
        this.reads.push(key);
        this.sites.push(site);
        if (this.fail) throw this.fail;
        return this.issues.get(key);
      },
      pollRequested: () => {
        const requested = this.repoll;
        this.repoll = false;
        return requested;
      },
    };
  }
}

interface Run {
  snapshots: Snapshot[];
  warnings: string[];
  cursor: unknown;
}

async function run(options: {
  tasks: AutomationTaskView[];
  jira?: FakeJira;
  settings?: Record<string, unknown>;
  previous?: Snapshot[];
  cursor?: unknown;
  now?: string;
  prTitles?: Record<string, string>;
  repositories?: AutomationRepoView[];
}): Promise<Run> {
  const warnings: string[] = [];
  let cursor = options.cursor;
  const ctx: SourceContext = {
    now: () => new Date(options.now ?? "2026-01-01T00:00:00Z"),
    tasks: options.tasks,
    repositories: options.repositories ?? [],
    settings: options.settings ?? SETTINGS,
    previous: options.previous ?? [],
    cursor,
    setCursor: (next) => {
      cursor = next;
    },
    services: {
      github: {
        observed: (taskId) =>
          options.prTitles?.[taskId] !== undefined
            ? {
                status: {
                  number: 7,
                  url: "",
                  state: "OPEN",
                  isDraft: false,
                  reviewRequested: false,
                  reviewSubmitted: false,
                  title: options.prTitles[taskId],
                },
              }
            : undefined,
        containsCommit: async () => true,
        commitLog: async () => [],
      },
      http: { fetchText: async () => "" },
      ...(options.jira ? { jira: options.jira.services() } : {}),
    },
    warn: (message) => warnings.push(message),
  };
  const snapshots = (await jiraSource.snapshot?.(ctx)) ?? [];
  return { snapshots, warnings, cursor };
}

describe("jira source", () => {
  it("is idle without a site URL; with one but no Jira access it warns once", async () => {
    expect(await run({ tasks: [task()], settings: {} })).toEqual({
      snapshots: [],
      warnings: [],
      cursor: undefined,
    });
    const first = await run({ tasks: [task()] });
    expect(first.snapshots).toEqual([]);
    expect(first.warnings).toEqual([
      expect.stringContaining("has no Jira access"),
    ]);
    const second = await run({ tasks: [task()], cursor: first.cursor });
    expect(second.warnings).toEqual([]);
  });

  it("emits the issue facts plus proposal facts per task with a key", async () => {
    const jira = new FakeJira();
    jira.issues.set(
      "HM-12",
      issue({ parent: { key: "HM-1", summary: "Auth" } }),
    );
    const result = await run({
      tasks: [task(), task({ id: "t2", branch: "bob/no-key", title: "Chore" })],
      jira,
    });
    expect(jira.reads).toEqual(["HM-12"]);
    expect(jira.sites).toEqual([
      { siteUrl: "https://acme.atlassian.net", email: "me@acme.dev" },
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.snapshots).toEqual([
      {
        subject: "task/t1",
        entity: "issue",
        facts: {
          key: "HM-12",
          summary: "Fix login",
          status: "To Do",
          statusCategory: "todo",
          priority: "High",
          assignee: null,
          issueType: null,
          parentKey: "HM-1",
          parentSummary: "Auth",
          labels: ["auth"],
          url: "https://acme.atlassian.net/browse/HM-12",
          reviewStatus: "In Review",
          doneStatus: "Done",
          commentOnDone: true,
          proposeReview: true,
          proposeDone: false,
          doneTrigger: null,
        },
      },
    ]);
    expect(result.cursor).toEqual({
      lastPollAt: "2026-01-01T00:00:00.000Z",
      keys: { t1: "HM-12" },
    });
  });

  it("prefers a key leading the PR title, and keeps a task's key while its PR title is not observed", async () => {
    const jira = new FakeJira();
    jira.issues.set("HM-99", issue({ key: "HM-99" }));
    const observed = await run({
      tasks: [task()],
      jira,
      prTitles: { t1: "HM-99: the real ticket" },
    });
    expect(observed.snapshots[0]?.facts.key).toBe("HM-99");
    const later = await run({
      tasks: [task()],
      jira,
      previous: observed.snapshots,
      cursor: observed.cursor,
      now: "2026-01-01T00:01:00Z",
    });
    expect(later.snapshots[0]?.facts.key).toBe("HM-99");
    expect(jira.reads).toEqual(["HM-99"]);
  });

  it("between polls reuses the cached issue and recomputes the proposals from the board", async () => {
    const jira = new FakeJira();
    jira.issues.set("HM-12", issue());
    const first = await run({ tasks: [task()], jira });
    const merged = task({
      pr: {
        number: 7,
        url: "https://github.com/acme/widgets/pull/7",
        state: "merged",
      },
    });
    const between = await run({
      tasks: [merged],
      jira,
      previous: first.snapshots,
      cursor: first.cursor,
      now: "2026-01-01T00:02:00Z",
    });
    expect(jira.reads).toEqual(["HM-12"]);
    expect(between.snapshots[0]?.facts).toMatchObject({
      status: "To Do",
      proposeReview: false,
      proposeDone: true,
      doneTrigger: "merged",
    });
    // Due again after pollIntervalMs (or when an Apply asked for it).
    jira.issues.set("HM-12", issue({ status: "Done", statusCategory: "done" }));
    const due = await run({
      tasks: [merged],
      jira,
      previous: between.snapshots,
      cursor: between.cursor,
      now: "2026-01-01T00:05:00Z",
    });
    expect(jira.reads).toEqual(["HM-12", "HM-12"]);
    expect(due.snapshots[0]?.facts).toMatchObject({
      status: "Done",
      proposeDone: false,
    });
    jira.repoll = true;
    await run({
      tasks: [merged],
      jira,
      previous: due.snapshots,
      cursor: due.cursor,
      now: "2026-01-01T00:05:30Z",
    });
    expect(jira.reads).toHaveLength(3);
  });

  it("a deploy pipeline holds the done proposal until the task lands", async () => {
    const jira = new FakeJira();
    jira.issues.set(
      "HM-12",
      issue({ status: "In Review", statusCategory: "in-progress" }),
    );
    const repositories: AutomationRepoView[] = [
      {
        id: "github.com/acme/widgets",
        deployment: {
          environments: [{ id: "prod", label: "Prod", options: {} }],
        },
      },
    ];
    const merged = { number: 7, state: "merged" as const };
    const deploying = await run({
      tasks: [task({ phase: "waiting", stage: "deploying", pr: merged })],
      jira,
      repositories,
    });
    expect(deploying.snapshots[0]?.facts.proposeDone).toBe(false);
    const landed = await run({
      tasks: [
        task({
          phase: "done",
          stage: "done",
          outcome: "completed",
          pr: merged,
        }),
      ],
      jira,
      repositories,
    });
    expect(landed.snapshots[0]?.facts).toMatchObject({
      proposeDone: true,
      doneTrigger: "landed",
    });
  });

  it("credential failures stop the poll with one warning and keep the cached facts", async () => {
    const jira = new FakeJira();
    jira.issues.set("HM-12", issue());
    const first = await run({ tasks: [task()], jira });
    const auth = new Error(
      "Jira rejected the credentials for me@acme.dev (HTTP 401)",
    );
    auth.name = "JiraAuthError";
    jira.fail = auth;
    const failing = await run({
      tasks: [task(), task({ id: "t2", branch: "x/HM-13" })],
      jira,
      previous: first.snapshots,
      cursor: first.cursor,
      now: "2026-01-01T00:06:00Z",
    });
    expect(failing.warnings).toEqual([
      "Jira: Jira rejected the credentials for me@acme.dev (HTTP 401)",
    ]);
    expect(failing.snapshots.map((s) => s.facts.key)).toEqual(["HM-12"]);
    expect(failing.cursor).toMatchObject({ failing: true });
    // Not due, still failing: a new key waits for the next poll (no warning storm).
    const quiet = await run({
      tasks: [task(), task({ id: "t3", branch: "x/HM-14" })],
      jira,
      previous: failing.snapshots,
      cursor: failing.cursor,
      now: "2026-01-01T00:07:00Z",
    });
    expect(quiet.warnings).toEqual([]);
    expect(jira.reads.filter((key) => key === "HM-14")).toEqual([]);
  });

  it("a per-issue error warns about that key only; a missing issue disappears", async () => {
    const jira = new FakeJira();
    const services = jira.services();
    const flaky = new FakeJira();
    flaky.services = () => ({
      issue: async (site, key) => {
        if (key === "HM-13") throw new Error("HTTP 500");
        return services.issue(site, key);
      },
    });
    jira.issues.set("HM-12", issue());
    const result = await run({
      tasks: [
        task(),
        task({ id: "t2", branch: "x/HM-13" }),
        task({ id: "t3", branch: "x/HM-404" }),
      ],
      jira: flaky,
    });
    expect(result.warnings).toEqual(["Jira HM-13: HTTP 500"]);
    expect(result.snapshots.map((s) => s.subject)).toEqual(["task/t1"]);
  });
});
