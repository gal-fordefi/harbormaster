// The built-in `slack` source (engines/sources/slack-source.ts) against a
// fake Slack access: which tasks it watches, the facts it snapshots, the
// poll interval, and the once-only warnings (no token, read errors).

import { describe, expect, it, vi } from "vitest";
import type {
  Snapshot,
  SourceContext,
  SourceServices,
} from "../src/contracts/automations.js";
import type { Task } from "../src/contracts/model.js";
import type { SlackThreadReplies } from "../src/contracts/slack.js";
import { diffSnapshots } from "../src/engines/automations/snapshot-diff.js";
import { toAutomationTaskView } from "../src/engines/automations/views.js";
import { slackSource } from "../src/engines/sources/slack-source.js";

const LINK = "https://acme.slack.com/archives/C0A/p1712345600000100";
const ROOT_TS = "1712345600.000100";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    kind: "task",
    phase: "waiting",
    type: "development",
    stage: "waiting-on-reply",
    stageInputs: { permalink: LINK },
    title: "Ask infra about quotas",
    initialPrompt: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as Task;
}

function fakeSlack(
  thread: SlackThreadReplies | (() => Promise<SlackThreadReplies>),
  hasToken = true,
) {
  return {
    hasToken: vi.fn(async () => hasToken),
    whoAmI: vi.fn(async () => ({ userId: "U0ME", user: "me" })),
    threadReplies: vi.fn(
      typeof thread === "function" ? thread : async () => thread,
    ),
  };
}

function context(
  tasks: Task[],
  slack: SourceServices["slack"],
  overrides: Partial<SourceContext> = {},
) {
  const warnings: string[] = [];
  let cursor: unknown = overrides.cursor;
  const ctx: SourceContext = {
    now: () => new Date("2026-06-01T10:00:00Z"),
    tasks: tasks.map(toAutomationTaskView),
    repositories: [],
    settings: {},
    previous: [],
    cursor,
    setCursor: (next) => {
      cursor = next;
    },
    services: {
      github: {
        observed: () => undefined,
        containsCommit: async () => false,
        commitLog: async () => [],
      },
      http: { fetchText: async () => "" },
      ...(slack ? { slack } : {}),
    },
    warn: (message) => warnings.push(message),
    ...overrides,
  };
  return { ctx, warnings, cursor: () => cursor };
}

const THREAD: SlackThreadReplies = {
  messages: [
    {
      ts: ROOT_TS,
      userId: "U0ME",
      userName: "me",
      text: "Can we raise the quota?",
    },
    { ts: "1712345700.000200", userId: "U0ME", userName: "me", text: "bump" },
    {
      ts: "1712345800.000300",
      userId: "U0BOB",
      userName: "Bob",
      text: `Done, see <https://x.dev|the dashboard> ${"!".repeat(600)}`,
    },
  ],
};

describe("slack source", () => {
  it("snapshots facts about a waiting task's thread", async () => {
    const slack = fakeSlack(THREAD);
    const { ctx, cursor } = context([task()], slack);
    const snapshots = (await slackSource.snapshot?.(ctx)) ?? [];
    expect(slack.threadReplies).toHaveBeenCalledWith({
      channelId: "C0A",
      threadTs: ROOT_TS,
    });
    expect(snapshots).toHaveLength(1);
    const [snapshot] = snapshots as [Snapshot];
    expect(snapshot.subject).toBe("task/t1");
    expect(snapshot.entity).toBe("thread");
    expect(snapshot.facts).toMatchObject({
      permalink: LINK,
      channelId: "C0A",
      threadTs: ROOT_TS,
      replyCount: 2,
      latestReplyTs: "1712345800.000300",
      latestReplyAt: "2024-04-05T19:36:40.000Z",
      latestReplyBy: "Bob",
      latestReplyIsViewer: false,
    });
    const text = snapshot.facts.latestReplyText as string;
    expect(text.startsWith("Done, see the dashboard (https://x.dev)")).toBe(
      true,
    );
    expect(text).toHaveLength(500);
    expect(cursor()).toEqual({ lastPollAt: "2026-06-01T10:00:00.000Z" });
  });

  it("a thread without replies has null reply facts", async () => {
    const { ctx } = context(
      [task()],
      fakeSlack({ messages: [{ ts: ROOT_TS, userId: "U0ME", text: "q" }] }),
    );
    const [snapshot] = (await slackSource.snapshot?.(ctx)) ?? [];
    expect(snapshot?.facts).toMatchObject({
      replyCount: 0,
      latestReplyAt: null,
      latestReplyBy: null,
      latestReplyIsViewer: null,
      latestReplyText: null,
    });
  });

  it("watches non-done tasks with a stage permalink or a permalink in the title; reads a shared thread once", async () => {
    const slack = fakeSlack(THREAD);
    const { ctx } = context(
      [
        task(),
        task({
          id: "t2",
          stageInputs: {},
          stage: "in-progress",
          phase: "in-progress",
          title: `Follow ${LINK}`,
        }),
        task({ id: "t3", phase: "done", stage: "done" }),
        task({ id: "t4", stageInputs: { permalink: "not a link" } }),
        task({ id: "t5", stageInputs: {} }),
      ],
      slack,
    );
    const snapshots = (await slackSource.snapshot?.(ctx)) ?? [];
    expect(snapshots.map((s) => s.subject)).toEqual(["task/t1", "task/t2"]);
    expect(slack.threadReplies).toHaveBeenCalledTimes(1);
  });

  it("polls at most every pollIntervalMs: in between, known facts are kept (stale) and nothing is read", async () => {
    const slack = fakeSlack(THREAD);
    const previous: Snapshot[] = [
      { subject: "task/t1", entity: "thread", facts: { replyCount: 1 } },
    ];
    const { ctx } = context([task()], slack, {
      previous,
      cursor: { lastPollAt: "2026-06-01T09:59:00.000Z" },
      settings: { pollIntervalMs: 120_000 },
    });
    expect(await slackSource.snapshot?.(ctx)).toEqual([
      { ...previous[0], stale: true },
    ]);
    expect(slack.threadReplies).not.toHaveBeenCalled();

    const later = context([task()], slack, {
      previous,
      cursor: { lastPollAt: "2026-06-01T09:57:00.000Z" },
    });
    expect(
      (await slackSource.snapshot?.(later.ctx))?.[0]?.stale,
    ).toBeUndefined();
  });

  it("without a token (or without the service) warns once, keeps facts, never reads", async () => {
    const slack = fakeSlack(THREAD, false);
    const first = context([task()], slack);
    expect(await slackSource.snapshot?.(first.ctx)).toEqual([]);
    expect(first.warnings).toEqual([
      expect.stringMatching(
        /^Slack is not connected: 1 task waits on a Slack thread\./,
      ),
    ]);
    expect(slack.threadReplies).not.toHaveBeenCalled();
    const second = context([task()], slack, {
      cursor: {
        ...(first.cursor() as object),
        lastPollAt: "2026-01-01T00:00:00Z",
      },
    });
    await slackSource.snapshot?.(second.ctx);
    expect(second.warnings).toEqual([]);

    const absent = context([task()], undefined);
    await slackSource.snapshot?.(absent.ctx);
    expect(absent.warnings).toHaveLength(1);
  });

  it("no watched task: no Slack call and no warning, even without a token", async () => {
    const slack = fakeSlack(THREAD, false);
    const { ctx, warnings } = context([task({ stageInputs: {} })], slack);
    expect(await slackSource.snapshot?.(ctx)).toEqual([]);
    expect(slack.hasToken).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("a read error keeps the task's facts and is reported once per distinct error", async () => {
    const slack = fakeSlack(async () => {
      throw new Error("Slack conversations.replies failed: channel_not_found");
    });
    const previous: Snapshot[] = [
      { subject: "task/t1", entity: "thread", facts: { replyCount: 1 } },
    ];
    const first = context([task()], slack, { previous });
    expect(await slackSource.snapshot?.(first.ctx)).toEqual([
      { ...previous[0], stale: true },
    ]);
    expect(first.warnings).toEqual([
      'Slack thread of "Ask infra about quotas" could not be read: Slack conversations.replies failed: channel_not_found',
    ]);
    const again = context([task()], slack, {
      previous,
      cursor: {
        ...(first.cursor() as object),
        lastPollAt: "2026-01-01T00:00:00Z",
      },
    });
    await slackSource.snapshot?.(again.ctx);
    expect(again.warnings).toEqual([]);
  });

  it("settings.enabled false turns it off", async () => {
    const slack = fakeSlack(THREAD);
    const { ctx } = context([task()], slack, { settings: { enabled: false } });
    expect(await slackSource.snapshot?.(ctx)).toEqual([]);
    expect(slack.hasToken).not.toHaveBeenCalled();
  });

  it("a new reply diffs into slack.thread.latestReplyAtChanged", async () => {
    const before = {
      "task/t1": {
        entity: "thread",
        facts: { replyCount: 1, latestReplyAt: "2024-04-05T19:41:40.000Z" },
      },
    };
    const { ctx } = context([task()], fakeSlack(THREAD));
    const snapshots = (await slackSource.snapshot?.(ctx)) ?? [];
    let id = 0;
    const diff = diffSnapshots(
      "slack",
      before,
      snapshots,
      "t",
      () => `e${++id}`,
    );
    expect(diff.events.map((event) => event.type)).toContain(
      "slack.thread.latestReplyAtChanged",
    );
  });
});
