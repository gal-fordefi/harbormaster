// PR Ops port intake: authoredPr facts, dedupe, stage placement, shipped automations.

import { describe, expect, it, vi } from "vitest";
import type {
  AutomationFile,
  CloudEvent,
} from "../src/contracts/automations.js";
import type { Task } from "../src/contracts/model.js";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import {
  defaultAutomationFiles,
  shippedTypeDefinitions,
} from "../src/engines/automations/default-files.js";
import {
  type EvaluationContext,
  matchAutomations,
  planActions,
} from "../src/engines/automations/evaluation.js";
import { toAutomationTaskView } from "../src/engines/automations/views.js";
import {
  authoredIntakeStageId,
  authoredPrFacts,
  openTaskBoundToPullRequest,
  resolveNewTaskStage,
} from "../src/engines/pr-intake.js";
import {
  githubSource,
  pullRequestFacts,
} from "../src/engines/sources/github-source.js";
import { builtinTaskTypes } from "../src/engines/task-types.js";

describe("authoredPrFacts", () => {
  it("maps search hits including draft state", () => {
    expect(
      authoredPrFacts({
        repository: "github.com/acme/api",
        number: 4,
        url: "https://github.com/acme/api/pull/4",
        title: "Feature",
        author: "gal",
        isDraft: true,
      }),
    ).toEqual({
      repository: "github.com/acme/api",
      number: 4,
      url: "https://github.com/acme/api/pull/4",
      title: "Feature",
      author: "gal",
      isDraft: true,
    });
  });
});

describe("openTaskBoundToPullRequest", () => {
  const live = (overrides: Partial<Task>): Task =>
    ({
      id: "t1",
      kind: "task",
      phase: "waiting",
      type: "development",
      stage: "in-review",
      title: "PR",
      initialPrompt: "",
      repositoryId: "github.com/acme/api",
      pr: { number: 9, url: "u", role: "author", state: "open" },
      createdAt: "",
      updatedAt: "",
      stateChangedAt: "",
      ...overrides,
    }) as Task;

  it("finds a non-done task on the same repository and PR number", () => {
    const tasks = [
      live({}),
      live({ id: "done", phase: "done", pr: { number: 9, url: "u" } }),
      live({ id: "other", pr: { number: 10, url: "u" } }),
    ];
    expect(
      openTaskBoundToPullRequest(tasks, "github.com/acme/api", 9)?.id,
    ).toBe("t1");
    expect(
      openTaskBoundToPullRequest(tasks, "github.com/acme/api", 11),
    ).toBeUndefined();
  });
});

describe("resolveNewTaskStage / authoredIntakeStageId", () => {
  const development = builtinTaskTypes().find((t) => t.id === "development");
  if (!development) throw new Error("missing development type");

  it("authored intake picks in-progress for drafts and in-review otherwise", () => {
    expect(authoredIntakeStageId(true)).toBe("in-progress");
    expect(authoredIntakeStageId(false)).toBe("in-review");
    expect(
      resolveNewTaskStage(development, {
        startNow: false,
        stageId: authoredIntakeStageId(false),
      }).id,
    ).toBe("in-review");
    expect(
      resolveNewTaskStage(development, {
        startNow: false,
        stageId: authoredIntakeStageId(true),
      }).phase,
    ).toBe("in-progress");
  });
});

describe("github source authoredPr", () => {
  it("searches when watchAuthoredPrs is on (default)", async () => {
    const search = vi.fn(async () => [
      {
        repository: "github.com/acme/api",
        number: 2,
        url: "https://github.com/acme/api/pull/2",
        title: "Mine",
        author: "gal",
        isDraft: false,
      },
    ]);
    const ctx = {
      now: () => new Date("2026-01-01T00:00:00Z"),
      tasks: [],
      repositories: [],
      settings: {},
      previous: [],
      cursor: {},
      setCursor: () => {},
      warn: () => {},
      services: {
        github: { searchPullRequests: search, observed: () => undefined },
      },
    };
    const snapshots = (await githubSource.snapshot?.(ctx)) ?? [];
    expect(search).toHaveBeenCalledWith("is:pr is:open author:@me");
    expect(snapshots).toEqual([
      {
        subject: "github/authoredPr/github.com/acme/api#2",
        entity: "authoredPr",
        facts: authoredPrFacts({
          repository: "github.com/acme/api",
          number: 2,
          url: "https://github.com/acme/api/pull/2",
          title: "Mine",
          author: "gal",
          isDraft: false,
        }),
      },
    ]);
  });
});

const general = parseAutomationFile({
  file: "general.yaml",
  path: "/state/automations/general.yaml",
  scope: { kind: "general" },
  text: defaultAutomationFiles()["general.yaml"] as string,
});

function intakeContext(files: AutomationFile[] = [general]): EvaluationContext {
  return {
    files,
    task: () => undefined,
    variables: (event, task) => ({
      event,
      task: task ? toAutomationTaskView(task) : null,
      facts: { github: {}, harbormaster: {} },
      repo: null,
    }),
    environments: () => [],
    type: (id) => shippedTypeDefinitions().find((type) => type.id === id),
    callJs: async () => {
      throw new Error("no js");
    },
  };
}

const authoredEvent = (draft: boolean): CloudEvent => ({
  specversion: "1.0",
  id: "e-authored",
  source: "github",
  type: "github.authoredPr.appeared",
  subject: "github/authoredPr/github.com/acme/api#3",
  time: "2026-06-01T00:00:00Z",
  data: {
    repository: "github.com/acme/api",
    number: 3,
    url: "https://github.com/acme/api/pull/3",
    title: "Add intake",
    author: "gal",
    isDraft: draft,
  },
});

const reviewEvent = (): CloudEvent => ({
  specversion: "1.0",
  id: "e-review",
  source: "github",
  type: "github.reviewRequest.appeared",
  subject: "github/reviewRequest/github.com/acme/api#8",
  time: "2026-06-01T00:00:00Z",
  data: {
    repository: "github.com/acme/api",
    number: 8,
    url: "https://github.com/acme/api/pull/8",
    title: "Please review",
    author: "peer",
    isDraft: false,
  },
});

describe("shipped PR intake automations", () => {
  it("ship in general.yaml", () => {
    expect(general.problems).toEqual([]);
    expect(general.automations.map((a) => a.id)).toEqual(
      expect.arrayContaining(["authored-pr-intake", "review-request-intake"]),
    );
    expect(general.automations.map((a) => a.id)).not.toContain(
      "review-requested-inbox",
    );
  });

  it("authored-pr-intake creates a development author task without starting", async () => {
    const ctx = intakeContext();
    const matched = await matchAutomations([authoredEvent(false)], [], ctx);
    const actions = (await planActions(matched.candidates, ctx)).actions.filter(
      (a) => a.candidate.automation.id === "authored-pr-intake",
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.with).toMatchObject({
      role: "author",
      type: "development",
      start: false,
      stage: "in-review",
      repository: "github.com/acme/api",
      pr: 3,
    });
  });

  it("authored-pr-intake lands drafts in In progress", async () => {
    const ctx = intakeContext();
    const matched = await matchAutomations([authoredEvent(true)], [], ctx);
    const actions = (await planActions(matched.candidates, ctx)).actions.filter(
      (a) => a.candidate.automation.id === "authored-pr-intake",
    );
    expect(actions[0]?.with).toMatchObject({ stage: "in-progress" });
  });

  it("review-request-intake starts a reviewer task", async () => {
    const ctx = intakeContext();
    const matched = await matchAutomations([reviewEvent()], [], ctx);
    const actions = (await planActions(matched.candidates, ctx)).actions.filter(
      (a) => a.candidate.automation.id === "review-request-intake",
    );
    expect(actions[0]?.with).toMatchObject({
      role: "reviewer",
      type: "review",
      start: true,
      repository: "github.com/acme/api",
      pr: 8,
    });
  });
});

describe("intake-created tasks and PR care", () => {
  it("task-bound facts still use pullRequestFacts for github.pr.* automations", () => {
    const facts = pullRequestFacts({
      number: 3,
      url: "https://github.com/acme/api/pull/3",
      state: "OPEN",
      isDraft: false,
      reviewDecision: "APPROVED",
      reviewRequested: true,
      reviewSubmitted: false,
    });
    expect(facts.state).toBe("open");
    expect(facts.reviewDecision).toBe("approved");
  });
});
