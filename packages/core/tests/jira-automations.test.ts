// biome-ignore-all lint/suspicious/noTemplateCurlyInString: automation templates are literal `${…}` strings.
// The shipped Jira proposal automations (types/development.yaml:
// jira-propose-review, jira-propose-done) over synthetic `jira.issue.*`
// events: they fire when a proposal fact turns true, render an inbox item
// "Jira: move <KEY> to <status>?" with Apply (`jiraApply`) and Dismiss, and
// never move the task.

import { describe, expect, it } from "vitest";
import type {
  AutomationFile,
  CloudEvent,
} from "../src/contracts/automations.js";
import type { Task } from "../src/contracts/model.js";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import { defaultAutomationFiles } from "../src/engines/automations/default-files.js";
import {
  type EvaluationContext,
  matchAutomations,
  planActions,
} from "../src/engines/automations/evaluation.js";
import { toAutomationTaskView } from "../src/engines/automations/views.js";
import { builtinTaskTypes } from "../src/engines/task-types.js";

const development = parseAutomationFile({
  file: "types/development.yaml",
  path: "/state/automations/types/development.yaml",
  scope: { kind: "type", typeId: "development" },
  text: defaultAutomationFiles()["types/development.yaml"] as string,
});

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    kind: "task",
    phase: "waiting",
    type: "development",
    stage: "in-review",
    title: "Fix login",
    initialPrompt: "",
    repositoryId: "github.com/acme/widgets",
    branch: "alice/HM-12-login",
    pr: {
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      state: "open",
    },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const ISSUE = {
  key: "HM-12",
  summary: "Fix login",
  status: "To Do",
  statusCategory: "todo",
  url: "https://acme.atlassian.net/browse/HM-12",
  reviewStatus: "In Review",
  doneStatus: "Done",
  commentOnDone: true,
  proposeReview: false,
  proposeDone: false,
  doneTrigger: null,
};

function context(
  files: AutomationFile[],
  t: Task,
  facts: Record<string, Record<string, unknown>>,
): EvaluationContext {
  return {
    files,
    task: (id) => (id === t.id ? t : undefined),
    variables: (event, current) => ({
      event,
      task: current ? toAutomationTaskView(current) : null,
      facts,
      repo: null,
    }),
    environments: () => [],
    type: (typeId) => builtinTaskTypes().find((type) => type.id === typeId),
    callJs: async () => {
      throw new Error("no js");
    },
  };
}

const event = (type: string, data: unknown): CloudEvent => ({
  specversion: "1.0",
  id: `e-${type}`,
  source: "jira",
  type,
  subject: "task/t1",
  time: "2026-01-01T00:00:00Z",
  data,
});

async function plan(
  events: CloudEvent[],
  t: Task,
  facts: Record<string, Record<string, unknown>>,
) {
  const ctx = context([development], t, facts);
  const matched = await matchAutomations(events, [], ctx);
  expect(matched.warnings).toEqual([]);
  return (await planActions(matched.candidates, ctx)).actions;
}

describe("shipped Jira proposal automations", () => {
  it("parse with the jiraApply button", () => {
    expect(development.problems).toEqual([]);
    expect(
      development.automations
        .filter((automation) => automation.id.startsWith("jira-"))
        .map((automation) => [automation.id, automation.on]),
    ).toEqual([
      [
        "jira-propose-review",
        ["jira.issue.appeared", "jira.issue.proposeReviewChanged"],
      ],
      [
        "jira-propose-done",
        ["jira.issue.appeared", "jira.issue.proposeDoneChanged"],
      ],
    ]);
  });

  it("the review proposal: an inbox item to move the issue to the review status", async () => {
    const actions = await plan(
      [event("jira.issue.proposeReviewChanged", { from: false, to: true })],
      task(),
      { jira: { ...ISSUE, proposeReview: true }, github: {} },
    );
    expect(
      actions.map((a) => [a.candidate.automation.id, a.action, a.status]),
    ).toEqual([["jira-propose-review", "inbox", "run"]]);
    expect(actions[0]?.with).toEqual({
      title: "Jira: move HM-12 to In Review?",
      body: "HM-12 Fix login is To Do; the PR is ready for review.",
      buttons: [
        {
          label: "Apply",
          action: "jiraApply",
          with: { key: "HM-12", status: "In Review" },
        },
        { label: "Dismiss", action: "dismiss" },
      ],
    });
  });

  it("the done proposal carries the comment request and the PR", async () => {
    const actions = await plan(
      [
        event("jira.issue.appeared", {
          ...ISSUE,
          proposeDone: true,
          doneTrigger: "merged",
        }),
      ],
      task({
        pr: {
          number: 7,
          url: "https://github.com/acme/widgets/pull/7",
          state: "merged",
        },
      }),
      {
        jira: { ...ISSUE, proposeDone: true, doneTrigger: "merged" },
        github: {
          url: "https://github.com/acme/widgets/pull/7",
          state: "merged",
        },
      },
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.with).toEqual({
      title: "Jira: move HM-12 to Done?",
      body: "HM-12 Fix login is To Do; the PR merged. Apply also comments with the PR link.",
      buttons: [
        {
          label: "Apply",
          action: "jiraApply",
          with: {
            key: "HM-12",
            status: "Done",
            comment: true,
            event: "merged",
            prUrl: "https://github.com/acme/widgets/pull/7",
            prNumber: 7,
            prTitle: "Fix login",
            repository: "github.com/acme/widgets",
          },
        },
        { label: "Dismiss", action: "dismiss" },
      ],
    });
  });

  it("the landed done proposal keeps prUrl from task.pr even after githubSource drops done tasks", async () => {
    const actions = await plan(
      [event("jira.issue.proposeDoneChanged", { from: false, to: true })],
      task({
        phase: "done",
        stage: "done",
        outcome: "completed",
        pr: {
          number: 7,
          url: "https://github.com/acme/widgets/pull/7",
          state: "merged",
        },
      }),
      {
        jira: { ...ISSUE, proposeDone: true, doneTrigger: "landed" },
        github: {},
      },
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.with).toMatchObject({
      buttons: [
        {
          action: "jiraApply",
          with: {
            key: "HM-12",
            event: "landed",
            prUrl: "https://github.com/acme/widgets/pull/7",
            prNumber: 7,
            prTitle: "Fix login",
          },
        },
        { label: "Dismiss", action: "dismiss" },
      ],
    });
  });

  it("stays quiet when no proposal fact is true, or on other issue changes", async () => {
    expect(
      await plan(
        [
          event("jira.issue.appeared", ISSUE),
          event("jira.issue.proposeReviewChanged", { from: true, to: false }),
          event("jira.issue.statusChanged", { from: "To Do", to: "In Review" }),
        ],
        task(),
        { jira: ISSUE, github: {} },
      ),
    ).toEqual([]);
    // No Jira facts at all (Jira not configured): no error, nothing.
    expect(
      await plan(
        [event("jira.issue.proposeDoneChanged", { from: false, to: true })],
        task(),
        {
          jira: {},
          github: {},
        },
      ),
    ).toEqual([]);
  });
});
