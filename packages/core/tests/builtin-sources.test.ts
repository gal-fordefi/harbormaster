// The built-in sources: `version-endpoint` (ported from pi-home's
// tests/unit/version-endpoint-hook.test.ts, now source-side logic) and
// `github` (per-task PR facts, opt-in unbound searches).

import { describe, expect, it, vi } from "vitest";
import type {
  AutomationEnvironmentView,
  Snapshot,
  SourceContext,
} from "../src/contracts/automations.js";
import type { Task } from "../src/contracts/model.js";
import { diffSnapshots } from "../src/engines/automations/snapshot-diff.js";
import {
  toAutomationTaskView,
  toAutomationTaskViewIn,
} from "../src/engines/automations/views.js";
import { parseDeployedVersion } from "../src/engines/deployment.js";
import {
  githubSource,
  pullRequestFacts,
} from "../src/engines/sources/github-source.js";
import { harbormasterSource } from "../src/engines/sources/harbormaster-source.js";
import {
  stageDeployed,
  versionEndpointSource,
} from "../src/engines/sources/version-endpoint-source.js";

const REPO = "github.com/acme/widgets";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    kind: "task",
    state: "awaiting",
    awaiting: { kind: "deploy", stageId: "pre", stageLabel: "Preprod deploy" },
    phase: "waiting",
    type: "development",
    stage: "deploying",
    environment: { id: "pre", label: "Preprod deploy" },
    title: "Permit bug",
    initialPrompt: "",
    repositoryId: REPO,
    branch: "alice/permit-bug-task",
    pr: {
      number: 24161,
      url: `https://${REPO}/pull/24161`,
      state: "merged",
      mergeCommit: { oid: "abc1234def5678", targetBranch: "main" },
    },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const stage = (
  options: Record<string, unknown> = {},
): AutomationEnvironmentView => ({
  id: "pre",
  label: "Preprod deploy",
  hook: "version-endpoint",
  options: { url: "https://api.preprod.example.com/version", ...options },
});

const HOTFIX = {
  oid: "a82117049087dd39410dc04b8062a9c4ad726ac0",
  subject:
    "[Hotfix][pre] alice/token-permit-issue alice/permit-bug-task [DEV-26101] (#24220)",
};
const NOISE = {
  oid: "ca9bdff2aaaaaaaa",
  subject: "[Hotfix][pre] bob/fix_ledger_txs [DEV-26273] (#24226)",
};

function services(
  contained: boolean,
  log: Array<{ oid: string; subject: string }> = [],
) {
  return {
    github: {
      observed: () => undefined,
      containsCommit: vi.fn(async () => contained),
      commitLog: vi.fn(async () => log),
    },
    http: { fetchText: vi.fn(async () => "v0.115.20+ca9bdff2") },
  };
}

async function deployed(
  options: Record<string, unknown>,
  svc: ReturnType<typeof services>,
  overrides: Partial<Task> = {},
  document = "v0.115.20+ca9bdff2",
) {
  return stageDeployed(
    toAutomationTaskView(task(overrides)),
    REPO,
    stage(options),
    { services: svc },
    async () => parseDeployedVersion(document),
  );
}

describe("version-endpoint source: is the merge deployed at a stage?", () => {
  it("yes when the merge commit is inside the deployed commit, without scanning hotfixes", async () => {
    const svc = services(true);
    expect(await deployed({}, svc)).toBe(true);
    expect(svc.github.containsCommit).toHaveBeenCalledWith(
      REPO,
      "abc1234def5678",
      "ca9bdff2",
    );
    expect(svc.github.commitLog).not.toHaveBeenCalled();
  });

  it("detects a cherry-picked hotfix by branch name, or by PR number (#241610 is not #24161)", async () => {
    const svc = services(false, [NOISE, HOTFIX]);
    expect(await deployed({}, svc)).toBe(true);
    expect(svc.github.commitLog).toHaveBeenCalledWith(REPO, "ca9bdff2", 100);

    const byNumber = services(false, [
      { oid: "feedbeef1234567", subject: "cherry-pick fix from (#24161)" },
    ]);
    expect(await deployed({}, byNumber, { branch: "other" })).toBe(true);
    const near = services(false, [
      { oid: "feedbeef1234567", subject: "unrelated (#241610)" },
    ]);
    expect(await deployed({}, near, { branch: "other" })).toBe(false);
  });

  it("respects hotfixScan and hotfixDepth (1-100)", async () => {
    const disabled = services(false, [HOTFIX]);
    expect(await deployed({ hotfixScan: false }, disabled)).toBe(false);
    expect(disabled.github.commitLog).not.toHaveBeenCalled();
    const shallow = services(false, [HOTFIX]);
    expect(await deployed({ hotfixDepth: 25 }, shallow)).toBe(true);
    expect(shallow.github.commitLog).toHaveBeenCalledWith(REPO, "ca9bdff2", 25);
    await expect(deployed({ hotfixDepth: 0 }, services(false))).rejects.toThrow(
      "hotfixDepth",
    );
    await expect(
      deployed({ hotfixDepth: 101 }, services(false)),
    ).rejects.toThrow("hotfixDepth");
  });

  it("is not deployed without a merge commit; fails loudly on bad configuration or data", async () => {
    expect(
      await deployed({}, services(true), {
        pr: { number: 1, state: "open" },
      }),
    ).toBe(false);
    await expect(deployed({ url: undefined }, services(true))).rejects.toThrow(
      "https options.url",
    );
    await expect(
      deployed({ url: "http://insecure" }, services(true)),
    ).rejects.toThrow("https options.url");
    await expect(
      deployed({}, services(true), {}, "<html>down</html>"),
    ).rejects.toThrow("Unrecognized deployed version");
  });
});

function sourceContext(
  tasks: Task[],
  overrides: Partial<SourceContext> = {},
): SourceContext & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    now: () => new Date("2026-01-01T00:00:00Z"),
    tasks: tasks.map(toAutomationTaskView),
    repositories: [
      {
        id: REPO,
        deployment: {
          environments: [
            stage({ url: "https://pre.example/version" }),
            {
              id: "prod",
              label: "Production",
              hook: "version-endpoint",
              options: { url: "https://prod.example/version" },
            },
          ],
        },
      },
    ],
    settings: {},
    previous: [],
    cursor: undefined,
    setCursor: () => {},
    services: {
      github: {
        observed: () => undefined,
        containsCommit: async (_r, _a, d) => d === "2222222",
        commitLog: async () => [],
      },
      http: {
        fetchText: async (url) =>
          url.includes("pre.") ? "v1+1111111" : "v1+2222222",
      },
    },
    warn: (message) => warnings.push(message),
    warnings,
    ...overrides,
  };
}

describe("version-endpoint source snapshots", () => {
  it("per task: the furthest deployed stage, what comes next, whether it lands; per stage: the deployed commit", async () => {
    const ctx = sourceContext([
      task(),
      task({
        id: "t2",
        state: "working",
        phase: "in-progress",
        stage: "in-progress",
        awaiting: undefined,
        environment: undefined,
      } as Partial<Task>),
    ]);
    const snapshots = (await versionEndpointSource.snapshot?.(ctx)) ?? [];
    expect(snapshots).toEqual([
      {
        subject: "task/t1",
        entity: "deployment",
        // prod (a later stage) already has it: the scan jumps past pre.
        facts: {
          stageId: "pre",
          satisfiedStageId: "prod",
          next: null,
          land: true,
        },
      },
      {
        subject: `repo/${REPO}/stage/prod`,
        entity: "stage",
        facts: { commit: "2222222", version: "v1+2222222" },
      },
    ]);
    expect(ctx.warnings).toEqual([]);
  });

  it("a failing endpoint is a warning and keeps the previous facts (stale)", async () => {
    const previous: Snapshot[] = [
      {
        subject: `repo/${REPO}/stage/pre`,
        entity: "stage",
        facts: { commit: "x" },
      },
    ];
    const ctx = sourceContext([task()], { previous });
    ctx.services.http.fetchText = async () => {
      throw new Error("ECONNRESET");
    };
    const snapshots = (await versionEndpointSource.snapshot?.(ctx)) ?? [];
    expect(snapshots).toEqual([
      { subject: "task/t1", entity: "deployment", facts: {}, stale: true },
      { ...previous[0], stale: true },
    ]);
    expect(ctx.warnings).toEqual(["Permit bug: ECONNRESET"]);
  });

  describe("targetReached, for a task with a target environment", () => {
    const PRE = stage({ url: "https://pre.example/version" });
    const PROD: AutomationEnvironmentView = {
      id: "prod",
      label: "Production",
      hook: "version-endpoint",
      options: { url: "https://prod.example/version" },
    };
    const GATE: AutomationEnvironmentView = {
      id: "approval",
      label: "Approval",
      options: {},
    };
    async function factsFor(
      overrides: Partial<Task>,
      environments: AutomationEnvironmentView[],
      deployed: string[],
    ) {
      const ctx = sourceContext([], {
        tasks: [
          toAutomationTaskViewIn(
            task(overrides),
            environments.map(({ id, label }) => ({ id, label })),
          ),
        ],
        repositories: [{ id: REPO, deployment: { environments } }],
      });
      ctx.services.github.containsCommit = async (_r, _a, d) =>
        deployed.includes(d);
      const snapshots = (await versionEndpointSource.snapshot?.(ctx)) ?? [];
      return snapshots.find((entry) => entry.subject === "task/t1")?.facts;
    }

    it("true once the target has the merge (deployed at or past it), false before", async () => {
      expect(
        await factsFor({ targetEnvironment: "pre" }, [PRE, PROD], ["1111111"]),
      ).toEqual({
        stageId: "pre",
        satisfiedStageId: "pre",
        next: "prod",
        land: false,
        targetReached: true,
      });
      expect(
        await factsFor(
          { targetEnvironment: "production" },
          [PRE, PROD],
          ["1111111"],
        ),
      ).toMatchObject({ satisfiedStageId: "pre", targetReached: false });
      expect(
        await factsFor({ targetEnvironment: "prod" }, [PRE, PROD], []),
      ).toMatchObject({ satisfiedStageId: null, targetReached: false });
    });

    it("true for a target behind the environment the task waits at", async () => {
      expect(
        await factsFor(
          {
            targetEnvironment: "pre",
            environment: { id: "prod", label: "Production" },
          },
          [PRE, PROD],
          [],
        ),
      ).toMatchObject({
        stageId: "prod",
        satisfiedStageId: null,
        targetReached: true,
      });
    });

    it("never past a manual gate, even when the target beyond it has the merge", async () => {
      expect(
        await factsFor(
          { targetEnvironment: "prod" },
          [PRE, GATE, PROD],
          ["1111111", "2222222"],
        ),
      ).toEqual({
        stageId: "pre",
        satisfiedStageId: "pre",
        next: "approval",
        land: false,
        targetReached: false,
      });
    });

    it("absent without a target, or for none / a target outside the pipeline", async () => {
      for (const targetEnvironment of [undefined, "none", "qa"]) {
        const facts = await factsFor(
          targetEnvironment ? { targetEnvironment } : {},
          [PRE, PROD],
          ["1111111"],
        );
        expect(facts).not.toHaveProperty("targetReached");
      }
    });
  });
});

describe("github source", () => {
  it("targetEnvironment: the PR body's target-env tag, else a target-env label, normalized; null when absent", () => {
    const base = {
      number: 7,
      url: "u",
      state: "MERGED" as const,
      isDraft: false,
      reviewRequested: false,
      reviewSubmitted: false,
    };
    expect(
      pullRequestFacts({ ...base, body: "x\nTarget-Env: Prod\n" })
        .targetEnvironment,
    ).toBe("production");
    expect(
      pullRequestFacts({ ...base, labels: ["target-env:non-prod"] })
        .targetEnvironment,
    ).toBe("staging");
    expect(
      pullRequestFacts({
        ...base,
        body: "target-env: none",
        labels: ["target-env:pre"],
      }).targetEnvironment,
    ).toBe("none");
    expect(
      pullRequestFacts({ ...base, body: "no tag", labels: ["bug"] })
        .targetEnvironment,
    ).toBeNull();
  });

  it("maps an observed PR to diffable facts (absent values null)", () => {
    expect(
      pullRequestFacts({
        number: 7,
        url: "u",
        state: "OPEN",
        isDraft: true,
        reviewDecision: "CHANGES_REQUESTED",
        reviewRequested: true,
        reviewSubmitted: false,
        headRefOid: "h",
        viewerIsAuthor: false,
        unresolvedThreads: 2,
      }),
    ).toEqual({
      number: 7,
      url: "u",
      state: "draft",
      reviewDecision: "changes_requested",
      changesRequestedOnHead: null,
      humanFeedbackOnHead: null,
      reviewRequested: true,
      reviewSubmitted: false,
      reviewersRequested: true,
      headSha: "h",
      merged: false,
      mergedAt: null,
      mergeCommit: null,
      closed: false,
      isDraft: true,
      checks: null,
      unresolvedThreads: 2,
      lastAuthorActivityAt: null,
      lastReviewerActivityAt: null,
      author: null,
      viewerIsAuthor: false,
      targetEnvironment: null,
      mergeable: null,
      failingChecks: null,
      failingRunIds: null,
      unresolvedThreadsUntouched: null,
      blocked: null,
    });
  });

  it("maps the PR care facts: mergeable, failing checks, untouched threads, blocked", () => {
    const base = {
      number: 7,
      url: "u",
      state: "OPEN" as const,
      isDraft: false,
      reviewDecision: null,
      reviewRequested: false,
      reviewSubmitted: false,
    };
    expect(
      pullRequestFacts({
        ...base,
        title: "Fix the thing",
        body: "Blocked on #12 landing first.",
        mergeable: "conflicting",
        failingChecks: ["lint", "test"],
        failingRunIds: ["42"],
        unresolvedThreadsUntouched: 1,
      }),
    ).toMatchObject({
      mergeable: "conflicting",
      failingChecks: ["lint", "test"],
      failingRunIds: ["42"],
      unresolvedThreadsUntouched: 1,
      blocked: true,
    });
    expect(pullRequestFacts({ ...base, title: "Fix", body: "" })).toMatchObject(
      { blocked: false },
    );
    expect(
      pullRequestFacts({ ...base, title: "Fix", body: "HOLD: wait" }, [
        "^hold:",
      ]),
    ).toMatchObject({ blocked: true });
  });

  it("reports observed tasks, keeps unobserved known ones stale, and drops tasks without a PR", async () => {
    const observed = new Map<string, { status?: never }>([
      [
        "a",
        {
          status: {
            number: 1,
            url: "u",
            state: "OPEN",
            isDraft: false,
            reviewRequested: false,
            reviewSubmitted: false,
          } as never,
        },
      ],
      ["b", {}],
    ]);
    const ctx = sourceContext(
      [
        task({ id: "a", state: "working" }),
        task({ id: "b", state: "working" }),
        task({ id: "c", state: "working" }),
      ],
      {
        previous: [{ subject: "task/c", entity: "pr", facts: { number: 3 } }],
      },
    );
    ctx.services.github.observed = (id) => observed.get(id);
    const snapshots = (await githubSource.snapshot?.(ctx)) ?? [];
    expect(snapshots.map((s) => [s.subject, s.stale ?? false])).toEqual([
      ["task/a", false],
      ["task/c", true],
    ]);
  });

  it("searches review requests / mentions only when opted in, at most every searchIntervalMs", async () => {
    const search = vi.fn(async () => [
      {
        repository: "github.com/acme/api",
        number: 9,
        url: "https://github.com/acme/api/pull/9",
        title: "Fix",
        author: "bob",
      },
    ]);
    let cursor: unknown;
    const make = (now: string, previous: Snapshot[] = []) => {
      const ctx = sourceContext([], {
        settings: { watchReviewRequests: true, watchAuthoredPrs: false },
        now: () => new Date(now),
        cursor,
        setCursor: (next) => {
          cursor = next;
        },
        previous,
      });
      ctx.services.github.searchPullRequests = search;
      return ctx;
    };
    const off = sourceContext([], {
      settings: {
        watchReviewRequests: false,
        watchAuthoredPrs: false,
        watchMentions: false,
      },
    });
    off.services.github.searchPullRequests = search;
    expect(await githubSource.snapshot?.(off)).toEqual([]);
    expect(search).not.toHaveBeenCalled();

    const first =
      (await githubSource.snapshot?.(make("2026-01-01T00:00:00Z"))) ?? [];
    expect(first).toEqual([
      {
        subject: "github/reviewRequest/github.com/acme/api#9",
        entity: "reviewRequest",
        facts: {
          repository: "github.com/acme/api",
          number: 9,
          url: "https://github.com/acme/api/pull/9",
          title: "Fix",
          author: "bob",
        },
      },
    ]);
    expect(search).toHaveBeenCalledWith("is:pr is:open review-requested:@me");
    const soon =
      (await githubSource.snapshot?.(make("2026-01-01T00:01:00Z", first))) ??
      [];
    expect(soon).toEqual([{ ...first[0], stale: true }]);
    expect(search).toHaveBeenCalledTimes(1);
    await githubSource.snapshot?.(make("2026-01-01T00:06:00Z", first));
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("enriched review requests: how you were asked as facts, filtered by the reviewRequests* settings", async () => {
    const hit = (number: number, overrides: Record<string, unknown> = {}) => ({
      repository: "github.com/acme/api",
      number,
      url: `https://github.com/acme/api/pull/${number}`,
      title: `PR ${number}`,
      author: "bob",
      updatedAt: "2026-01-09T00:00:00Z",
      createdAt: "2026-01-08T00:00:00Z",
      isDraft: false,
      requestedDirectly: true,
      requestedAsCodeOwner: false,
      teamSlugs: [],
      viewerHasReviewed: false,
      viewerReviewedHead: false,
      approvedByOthers: false,
      othersReviewedHead: false,
      ...overrides,
    });
    const searchReviewRequests = vi.fn(async () => [
      hit(1),
      hit(2, { isDraft: true }),
      hit(3, { viewerHasReviewed: true, viewerReviewedHead: true }),
      hit(4, { updatedAt: "2025-12-01T00:00:00Z" }),
      hit(5, { requestedDirectly: false, teamSlugs: ["web"] }),
      hit(6, {
        requestedDirectly: false,
        teamSlugs: ["web"],
        approvedByOthers: true,
      }),
    ]);
    const searchPullRequests = vi.fn(async () => []);
    const numbers = async (settings: Record<string, unknown>) => {
      const ctx = sourceContext([], {
        settings: {
          watchReviewRequests: true,
          watchAuthoredPrs: false,
          ...settings,
        },
        now: () => new Date("2026-01-10T00:00:00Z"),
      });
      ctx.services.github.searchPullRequests = searchPullRequests;
      ctx.services.github.searchReviewRequests = searchReviewRequests;
      return ((await githubSource.snapshot?.(ctx)) ?? []).map(
        (snapshot) => snapshot.facts.number,
      );
    };

    expect(await numbers({})).toEqual([1, 5]);
    expect(await numbers({ reviewRequestsSkipTeamOnly: true })).toEqual([1]);
    expect(
      await numbers({
        reviewRequestsSkipDrafts: false,
        reviewRequestsSkipReviewed: false,
        reviewRequestsSkipTeamWhenReviewed: false,
        reviewRequestsMaxAgeDays: 0,
      }),
    ).toEqual([1, 2, 3, 4, 5, 6]);
    expect(searchPullRequests).not.toHaveBeenCalled();

    const ctx = sourceContext([], {
      settings: { watchReviewRequests: true, watchAuthoredPrs: false },
      now: () => new Date("2026-01-10T00:00:00Z"),
    });
    ctx.services.github.searchPullRequests = searchPullRequests;
    ctx.services.github.searchReviewRequests = async () => [
      hit(5, { requestedDirectly: false, teamSlugs: ["web"] }),
    ];
    expect((await githubSource.snapshot?.(ctx))?.[0]?.facts).toEqual({
      repository: "github.com/acme/api",
      number: 5,
      url: "https://github.com/acme/api/pull/5",
      title: "PR 5",
      author: "bob",
      isDraft: false,
      createdAt: "2026-01-08T00:00:00Z",
      requestedDirectly: false,
      requestedAsCodeOwner: false,
      teamSlugs: ["web"],
      viewerHasReviewed: false,
      viewerReviewedHead: false,
    });
  });

  it("reviewersRequested: true once anyone is requested or a human reviewed (bot reviews don't count)", () => {
    const facts = (overrides: Record<string, unknown>) =>
      pullRequestFacts({
        number: 1,
        url: "u",
        state: "OPEN",
        isDraft: false,
        reviewRequested: false,
        reviewSubmitted: false,
        ...overrides,
      } as never).reviewersRequested;
    expect(facts({})).toBe(false);
    expect(facts({ reviewRequested: true })).toBe(true);
    expect(facts({ reviewSubmitted: true, humanReviewSubmitted: false })).toBe(
      false,
    );
    expect(facts({ reviewSubmitted: true, humanReviewSubmitted: true })).toBe(
      true,
    );
    // An older status without the human split falls back to any review.
    expect(facts({ reviewSubmitted: true })).toBe(true);
  });
});

describe("harbormaster source (the board itself)", () => {
  const snapshot = async (tasks: Task[]) =>
    (await harbormasterSource.snapshot?.(sourceContext(tasks))) ?? [];

  it("one subject per task with phase, type, stage, outcome and environment facts (no state / awaitingKind / stageId)", async () => {
    const [deploying] = await snapshot([task()]);
    expect(deploying).toMatchObject({
      subject: "task/t1",
      entity: "task",
      facts: {
        phase: "waiting",
        type: "development",
        stage: "deploying",
        outcome: null,
        environment: "pre",
        repository: REPO,
        branch: "alice/permit-bug-task",
        pipeline: ["pre", "prod"],
      },
    });
    expect(deploying?.facts).not.toHaveProperty("state");
    expect(deploying?.facts).not.toHaveProperty("awaitingKind");
    expect(deploying?.facts).not.toHaveProperty("stageId");
    expect(deploying?.facts).not.toHaveProperty("targetEnvironment");
  });

  it("a target environment is a fact, so setting or clearing it is a targetEnvironmentChanged event", async () => {
    const ctx = (targetEnvironment?: string) =>
      sourceContext([], {
        tasks: [
          toAutomationTaskViewIn(
            task(targetEnvironment ? { targetEnvironment } : {}),
            [{ id: "pre", label: "Preprod deploy" }],
          ),
        ],
      });
    const before = (await harbormasterSource.snapshot?.(ctx())) ?? [];
    const after = (await harbormasterSource.snapshot?.(ctx("pre-prod"))) ?? [];
    expect(after[0]?.facts).toMatchObject({ targetEnvironment: "pre" });
    let id = 0;
    const base = diffSnapshots("harbormaster", {}, before, "t", () =>
      String(++id),
    );
    const diff = diffSnapshots("harbormaster", base.subjects, after, "t", () =>
      String(++id),
    );
    expect(diff.events.map((event) => [event.type, event.data])).toEqual([
      ["harbormaster.task.targetEnvironmentChanged", { from: null, to: "pre" }],
    ]);
  });

  it("every move becomes a phaseChanged / stageChanged / typeChanged / outcomeChanged / environmentChanged event", async () => {
    let id = 0;
    const next = () => String(++id);
    const before = await snapshot([task()]);
    const base = diffSnapshots("harbormaster", {}, before, "t", next);
    const after = await snapshot([
      task({
        state: "done",
        phase: "done",
        type: "chat",
        stage: "done",
        outcome: "dropped",
        environment: undefined,
        awaiting: undefined,
      } as Partial<Task>),
    ]);
    const diff = diffSnapshots("harbormaster", base.subjects, after, "t", next);
    expect(diff.events.map((event) => [event.type, event.data])).toEqual([
      ["harbormaster.task.phaseChanged", { from: "waiting", to: "done" }],
      ["harbormaster.task.typeChanged", { from: "development", to: "chat" }],
      ["harbormaster.task.stageChanged", { from: "deploying", to: "done" }],
      ["harbormaster.task.outcomeChanged", { from: null, to: "dropped" }],
      ["harbormaster.task.environmentChanged", { from: "pre", to: null }],
    ]);
  });
});
