// The approval-gated Slack outbox (docs/pr-ops-port/slack.md): drafting
// never sends, Send posts through the (fake) Slack access and audits the
// result, a failed send stays in the inbox with the error on it. The
// runtime's destination rules are unit tested; the inbox round trip and the
// `slack_draft` tool go through `createCore` with a fake Slack access.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  PullRequestAccess,
  VersionAccess,
} from "../src/contracts/github.js";
import type { InboxItem } from "../src/contracts/inbox.js";
import type { Task } from "../src/contracts/model.js";
import type { Clock } from "../src/contracts/services.js";
import type { SlackAccess, SlackPostInput } from "../src/contracts/slack.js";
import { type Core, createCore, TOOL_CATALOG } from "../src/index.js";
import { SlackRuntime } from "../src/manager/slack-runtime.js";

const PERMALINK =
  "https://acme.slack.com/archives/C024BE91L/p1712345678123456?thread_ts=1712340000.000100&cid=C024BE91L";

class FakeSlack implements SlackAccess {
  token = true;
  posts: SlackPostInput[] = [];
  failWith: string | undefined;
  async hasToken(): Promise<boolean> {
    return this.token;
  }
  async whoAmI() {
    return { userId: "U0VIEWER", userName: "viewer" };
  }
  async threadReplies(): Promise<never> {
    throw new Error("not used");
  }
  async postMessage(input: SlackPostInput) {
    if (this.failWith) throw new Error(this.failWith);
    this.posts.push(input);
    return {
      channelId: input.channelId,
      ts: "1712349999.000200",
      permalink: "https://acme.slack.com/archives/C024BE91L/p1712349999000200",
    };
  }
}

describe("SlackRuntime.draft", () => {
  function runtime(task?: Partial<Task>) {
    const added: InboxItem[] = [];
    const outbox = new SlackRuntime({
      slack: new FakeSlack(),
      getTask: async (id) =>
        task && task.id === id ? ({ title: "T", ...task } as Task) : undefined,
      addInboxItem: async (fields) => {
        const item = { ...fields, id: "item-1", createdAt: "now" } as InboxItem;
        added.push(item);
        return item;
      },
      updateInboxItem: async () => undefined,
      ids: { next: () => "id" },
      now: () => new Date("2026-01-01T00:00:00Z"),
    });
    return { outbox, added };
  }

  it("replies in the permalink's thread", async () => {
    const { outbox } = runtime();
    const { item } = await outbox.draft({ text: " hi ", permalink: PERMALINK });
    expect(item.buttons?.[0]).toMatchObject({
      action: "slackSend",
      with: {
        channelId: "C024BE91L",
        threadTs: "1712340000.000100",
        text: "hi",
      },
    });
    expect(item.priority).toBe(true);
    expect(item.title).toBe("Slack reply draft for a session");
  });

  it("posts top-level to a channel id", async () => {
    const { outbox } = runtime();
    const { item } = await outbox.draft({ text: "hi", channelId: "C024BE91L" });
    expect(item.buttons?.[0]?.with).toEqual({
      channelId: "C024BE91L",
      text: "hi",
    });
    expect(item.body).toContain("To: Slack channel C024BE91L");
  });

  it("falls back to the task's Slack stage permalink", async () => {
    const { outbox } = runtime({
      id: "t1",
      title: "Answer Dana",
      stageInputs: { permalink: PERMALINK },
    });
    const { item } = await outbox.draft({ text: "hi", taskId: "t1" });
    expect(item.title).toBe("Slack reply draft for Answer Dana");
    expect(item.taskId).toBe("t1");
    expect(item.buttons?.[0]?.with).toMatchObject({
      threadTs: "1712340000.000100",
    });
  });

  it("rejects bad input without filing anything", async () => {
    const { outbox, added } = runtime({ id: "t1" });
    await expect(outbox.draft({ text: "  " })).rejects.toThrow(
      "text is required",
    );
    await expect(
      outbox.draft({ text: "x", permalink: "https://example.com/p1" }),
    ).rejects.toThrow("Not a Slack message permalink");
    await expect(
      outbox.draft({ text: "x", channelId: "general" }),
    ).rejects.toThrow("Not a Slack channel id");
    await expect(outbox.draft({ text: "x", taskId: "t1" })).rejects.toThrow(
      "this task has no Slack thread permalink",
    );
    await expect(outbox.draft({ text: "x", taskId: "nope" })).rejects.toThrow(
      "Task not found",
    );
    expect(added).toEqual([]);
  });
});

class TestClock implements Clock {
  private ms = Date.parse("2026-01-01T00:00:00.000Z");
  now(): Date {
    const current = new Date(this.ms);
    this.ms += 1000;
    return current;
  }
}

const noGithub = new Proxy({} as PullRequestAccess & VersionAccess, {
  get: () => () => {
    throw new Error("GitHub/HTTP access must not be used in these tests");
  },
});

describe("Slack outbox through createCore", () => {
  let root: string;
  let core: Core;
  let slack: FakeSlack;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "harbormaster-slack-outbox-"));
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "config.json"),
      JSON.stringify({ automation: false, movers: [] }),
    );
    let counter = 0;
    slack = new FakeSlack();
    core = createCore({
      stateDir,
      clock: new TestClock(),
      ids: { next: () => `id-${String(++counter).padStart(4, "0")}` },
      pullRequests: noGithub,
      versions: noGithub,
      slack,
    });
  });

  afterEach(async () => {
    core.close();
    await rm(root, { recursive: true, force: true });
  });

  const draftTool = () => {
    const tool = TOOL_CATALOG.find((entry) => entry.name === "slack_draft");
    if (!tool) throw new Error("slack_draft is not in the catalog");
    return tool;
  };

  it("the tool drafts without sending; Send posts, resolves and audits", async () => {
    const result = await draftTool().handler(
      { text: "On it, PR coming today.", permalink: PERMALINK },
      { commands: core.commands, caller: {} },
    );
    expect(result.text).toContain("Drafted, not sent");
    expect(slack.posts).toEqual([]);

    const [item] = await core.commands.listInbox();
    expect(item?.kind).toBe("slack-draft");
    expect(item?.body).toContain("On it, PR coming today.");

    const resolved = await core.commands.resolveInboxItem(item!.id, {
      buttonId: "send",
    });
    expect(slack.posts).toEqual([
      {
        channelId: "C024BE91L",
        threadTs: "1712340000.000100",
        text: "On it, PR coming today.",
      },
    ]);
    expect(resolved.slackPost?.ts).toBe("1712349999.000200");
    expect(await core.commands.listInbox()).toEqual([]);
    const events = await core.commands.listEvents();
    expect(
      events.find(
        (entry) =>
          entry.kind === "event" && entry.event.type === "slack.message.sent",
      ),
    ).toMatchObject({
      event: { data: { channelId: "C024BE91L", ts: "1712349999.000200" } },
    });
  });

  it("a failed send keeps the item open with the error and audits a warning", async () => {
    slack.failWith = "channel_not_found";
    const { item } = await core.commands.draftSlackReply({
      text: "hello",
      channelId: "C024BE91L",
    });
    await expect(
      core.commands.resolveInboxItem(item.id, { buttonId: "send" }),
    ).rejects.toThrow("Slack send failed: channel_not_found");
    const [open] = await core.commands.listInbox();
    expect(open?.id).toBe(item.id);
    expect(open?.body).toContain("Send failed");
    expect(open?.body).toContain("channel_not_found");
    const events = await core.commands.listEvents();
    expect(
      events.some(
        (entry) =>
          entry.kind === "warning" &&
          entry.message.includes("channel_not_found"),
      ),
    ).toBe(true);

    slack.failWith = undefined;
    await core.commands.resolveInboxItem(item.id, { buttonId: "send" });
    expect(slack.posts).toHaveLength(1);
    expect(await core.commands.listInbox()).toEqual([]);
  });

  it("notes a missing token on the draft", async () => {
    slack.token = false;
    const { item } = await core.commands.draftSlackReply({
      text: "hello",
      channelId: "C024BE91L",
    });
    expect(item.body).toContain("Slack is not connected yet");
  });

  it("rejects slackSend if the persisted button channelId is invalid", async () => {
    const { item } = await core.commands.draftSlackReply({
      text: "hello",
      channelId: "C024BE91L",
    });
    const inboxPath = join(root, "state", "inbox", "items.json");
    const { readFile } = await import("node:fs/promises");
    const raw = JSON.parse(await readFile(inboxPath, "utf8")) as {
      items: Array<{
        id: string;
        buttons: Array<{ with?: Record<string, unknown> }>;
      }>;
    };
    const entry = raw.items.find((candidate) => candidate.id === item.id);
    if (entry?.buttons[0]?.with) {
      entry.buttons[0].with.channelId = "../bad";
    }
    await writeFile(inboxPath, JSON.stringify(raw, null, 2));

    await expect(
      core.commands.resolveInboxItem(item.id, { buttonId: "send" }),
    ).rejects.toThrow(/valid channelId/);
    expect(slack.posts).toEqual([]);
  });
});
