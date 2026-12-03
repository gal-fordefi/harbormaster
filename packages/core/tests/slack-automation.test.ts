// The shipped "Slack reply" automation (general.yaml `slack-reply-resume`)
// over synthetic slack.thread.* events: a reply from someone else to a task
// waiting at the Slack stage moves it to In progress and messages its agent.

import { describe, expect, it } from "vitest";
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

const LINK = "https://acme.slack.com/archives/C0A/p1712345600000100";

const general = parseAutomationFile({
  file: "general.yaml",
  path: "/state/automations/general.yaml",
  scope: { kind: "general" },
  text: defaultAutomationFiles()["general.yaml"] as string,
});

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    kind: "task",
    phase: "waiting",
    type: "development",
    stage: "waiting-on-reply",
    stageInputs: { permalink: LINK },
    title: "Ask infra",
    initialPrompt: "",
    repositoryId: "github.com/acme/widgets",
    branch: "ask-infra",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as Task;
}

const replyFacts = (overrides: Record<string, unknown> = {}) => ({
  permalink: LINK,
  channelId: "C0A",
  threadTs: "1712345600.000100",
  replyCount: 2,
  latestReplyAt: "2024-04-05T19:36:40.000Z",
  latestReplyTs: "1712345800.000300",
  latestReplyBy: "Bob",
  latestReplyIsViewer: false,
  latestReplyText: "Quota raised to 200.",
  ...overrides,
});

const event = (overrides: Partial<CloudEvent> = {}): CloudEvent => ({
  specversion: "1.0",
  id: "e1",
  source: "slack",
  type: "slack.thread.latestReplyAtChanged",
  subject: "task/t1",
  time: "2026-06-01T10:00:00Z",
  data: { from: null, to: "2024-04-05T19:36:40.000Z" },
  ...overrides,
});

function context(
  tasks: Task[],
  facts: Record<string, unknown>,
  files: AutomationFile[] = [general],
): EvaluationContext {
  const byId = new Map(tasks.map((entry) => [entry.id, entry]));
  return {
    files,
    task: (id) => byId.get(id),
    variables: (e, t) => ({
      event: e,
      task: t ? toAutomationTaskView(t) : null,
      facts: { slack: facts, github: {}, harbormaster: {} },
      repo: null,
    }),
    environments: () => [],
    type: (id) => shippedTypeDefinitions().find((type) => type.id === id),
    callJs: async () => {
      throw new Error("no js");
    },
  };
}

async function plan(
  tasks: Task[],
  facts: Record<string, unknown>,
  events: CloudEvent[] = [event()],
) {
  const ctx = context(tasks, facts);
  const matched = await matchAutomations(events, [], ctx);
  expect(matched.warnings).toEqual([]);
  return (await planActions(matched.candidates, ctx)).actions.filter(
    (action) => action.candidate.automation.id === "slack-reply-resume",
  );
}

describe("shipped automation: Slack reply", () => {
  it("ships in general.yaml and loads", () => {
    expect(general.problems).toEqual([]);
    expect(general.automations.map((a) => a.id)).toContain(
      "slack-reply-resume",
    );
  });

  it("a reply from someone else moves the waiting task to In progress and messages its agent", async () => {
    const actions = await plan([task()], replyFacts());
    expect(actions.map((a) => [a.action, a.status])).toEqual([
      ["move", "run"],
      ["message", "run"],
    ]);
    expect(actions[0]?.move).toMatchObject({
      stageId: "in-progress",
      phase: "in-progress",
    });
    expect(actions[1]?.with).toEqual({
      text: `New reply from Bob in the Slack thread this task waits on (${LINK}):\n\nQuota raised to 200.`,
    });
  });

  it("works for a Chat task waiting on a reply too", async () => {
    const actions = await plan(
      [task({ type: "chat", repositoryId: undefined, branch: undefined })],
      replyFacts(),
    );
    expect(actions.map((a) => [a.action, a.status])).toEqual([
      ["move", "run"],
      ["message", "run"],
    ]);
  });

  it("does nothing for your own reply, a task not waiting on the reply, or a reply that went away", async () => {
    expect(
      await plan([task()], replyFacts({ latestReplyIsViewer: true })),
    ).toEqual([]);
    expect(
      await plan(
        [task({ phase: "in-progress", stage: "in-progress" })],
        replyFacts(),
      ),
    ).toEqual([]);
    expect(
      await plan([task()], replyFacts(), [
        event({ data: { from: "2024-04-05T19:36:40.000Z", to: null } }),
      ]),
    ).toEqual([]);
    expect(await plan([task()], {})).toEqual([]);
  });

  it("other slack.thread events (the thread first appearing) do not fire it", async () => {
    expect(
      await plan([task()], replyFacts(), [
        event({ type: "slack.thread.appeared", data: replyFacts() }),
      ]),
    ).toEqual([]);
  });
});
