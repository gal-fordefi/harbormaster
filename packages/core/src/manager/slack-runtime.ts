// Manager-side workflow of the Slack outbox (docs/pr-ops-port/slack.md,
// PR Ops' approval-gated "Slack Outbox"): an agent drafts a Slack message
// (`draftSlackReply`, the `slack_draft` tool) and nothing is sent; the
// draft is a Priority inbox item whose Send button (`slackSend`) posts it
// through the Slack access and records the result in the audit log. A
// failed send stays in the inbox with the error on it (and a warning in the
// audit log); it is never dropped silently. Owned by CoreManager, which
// routes `resolveInboxItem`'s `slackSend` button here.

import type { AuditLogAccess } from "../contracts/automations.js";
import type { InboxButton, InboxItem } from "../contracts/inbox.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task } from "../contracts/model.js";
import type { IdGenerator } from "../contracts/services.js";
import {
  SLACK_KEYCHAIN_SERVICE,
  SLACK_REPLY_TEXT_MAX,
  type SlackAccess,
  type SlackDraftInput,
  type SlackDraftResult,
  type SlackPostResult,
  type SlackSendButtonInput,
} from "../contracts/slack.js";
import { taskSubject } from "../engines/automations/snapshot-diff.js";
import {
  parseSlackPermalink,
  SLACK_CHANNEL_ID,
} from "../engines/slack-permalink.js";
import {
  errorMessage,
  logErrorMessage,
  truncateText,
} from "../utilities/timed.js";
import { safeAppendAudit } from "./audit-append.js";

/** Longest draft text (Slack itself takes far more; a draft is a reply, not a document). */
export const SLACK_DRAFT_MAX = 8000;
/** Inbox item kind of a draft. */
export const SLACK_DRAFT_KIND = "slack-draft";

export interface SlackRuntimeDependencies {
  /** Absent: drafts are still filed, Send fails with "Slack is not configured". */
  slack?: SlackAccess;
  getTask(taskId: string): Promise<Task | undefined>;
  addInboxItem(fields: Omit<InboxItem, "id" | "createdAt">): Promise<InboxItem>;
  updateInboxItem(
    id: string,
    patch: (item: InboxItem) => InboxItem,
  ): Promise<InboxItem | undefined>;
  audit?: AuditLogAccess;
  ids: IdGenerator;
  now(): Date;
  logger?: CoreLogger;
}

export class SlackRuntime {
  private readonly sending = new Set<string>();

  constructor(private readonly deps: SlackRuntimeDependencies) {}

  /** File a draft as a Priority inbox item; never sends. */
  async draft(input: SlackDraftInput): Promise<SlackDraftResult> {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) throw new Error("text is required");
    if (text.length > SLACK_DRAFT_MAX) {
      throw new Error(
        `text is too long (${text.length} characters; at most ${SLACK_DRAFT_MAX})`,
      );
    }
    const task = input.taskId
      ? await this.deps.getTask(input.taskId)
      : undefined;
    if (input.taskId && !task)
      throw new Error(`Task not found: ${input.taskId}`);
    const destination = resolveDestination(input, task);
    const send: SlackSendButtonInput = { ...destination, text };
    const connected = (await this.deps.slack?.hasToken()) ?? false;
    const item = await this.deps.addInboxItem({
      kind: SLACK_DRAFT_KIND,
      source: "slack",
      priority: true,
      title: `Slack reply draft for ${task?.title ?? "a session"}`,
      body: draftBody(
        send,
        connected
          ? undefined
          : `Slack is not connected yet: Send fails until a token is stored in the keychain (service ${SLACK_KEYCHAIN_SERVICE}).`,
      ),
      buttons: [
        {
          id: "send",
          label: "Send",
          action: "slackSend",
          with: { ...send },
        },
        { id: "dismiss", label: "Dismiss", action: "dismiss" },
      ],
      ...(task ? { taskId: task.id } : {}),
    });
    return { item };
  }

  /**
   * The `slackSend` button: post the draft. On failure the item stays open
   * with the error in its body, a warning is audited, and this rejects.
   */
  async send(item: InboxItem, button: InboxButton): Promise<SlackPostResult> {
    const input = sendInput(button);
    if (this.sending.has(item.id)) {
      throw new Error("This Slack draft is already being sent");
    }
    this.sending.add(item.id);
    const at = this.deps.now().toISOString();
    try {
      if (!this.deps.slack) throw new Error("Slack is not configured");
      const posted = await this.deps.slack.postMessage({
        channelId: input.channelId,
        text: input.text,
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      });
      await safeAppendAudit(
        this.deps.audit,
        [
          {
            kind: "event",
            at,
            ...(item.taskId ? { taskId: item.taskId } : {}),
            event: {
              specversion: "1.0",
              id: this.deps.ids.next(),
              source: "slack",
              type: "slack.message.sent",
              ...(item.taskId ? { subject: taskSubject(item.taskId) } : {}),
              time: at,
              datacontenttype: "application/json",
              data: {
                inboxItemId: item.id,
                channelId: posted.channelId,
                ts: posted.ts,
                ...(input.threadTs ? { threadTs: input.threadTs } : {}),
                ...(posted.permalink ? { permalink: posted.permalink } : {}),
                text: truncateText(input.text, SLACK_REPLY_TEXT_MAX),
              },
            },
          },
        ],
        this.deps.logger,
        "slack",
        "could not write the audit log",
      );
      this.deps.logger?.info("slack", "draft sent", {
        taskId: item.taskId,
        outcome: "ok",
      });
      return posted;
    } catch (error) {
      const message = errorMessage(error);
      await this.deps.updateInboxItem(item.id, (current) => ({
        ...current,
        body: draftBody(
          input,
          `Send failed (${at}): ${message}. Press Send to retry.`,
        ),
      }));
      await safeAppendAudit(
        this.deps.audit,
        [
          {
            kind: "warning",
            at,
            ...(item.taskId ? { taskId: item.taskId } : {}),
            message: `Slack send failed for "${item.title}": ${message}`,
          },
        ],
        this.deps.logger,
        "slack",
        "could not write the audit log",
      );
      this.deps.logger?.warn("slack", "draft send failed", {
        taskId: item.taskId,
        outcome: "failed",
        error: logErrorMessage(message),
      });
      throw new Error(`Slack send failed: ${message}`);
    } finally {
      this.sending.delete(item.id);
    }
  }
}

/** Where a draft goes: the permalink's thread, the channel id, else the task's Slack stage permalink. */
function resolveDestination(
  input: SlackDraftInput,
  task: Task | undefined,
): Omit<SlackSendButtonInput, "text"> {
  const permalink = input.permalink?.trim();
  if (permalink) {
    const link = parseSlackPermalink(permalink);
    if (!link) {
      throw new Error(
        `Not a Slack message permalink: ${permalink} (expected https://<workspace>.slack.com/archives/<channel>/p<digits>)`,
      );
    }
    return {
      channelId: link.channelId,
      threadTs: link.threadTs,
      permalink: link.url,
    };
  }
  const channel = input.channelId?.trim();
  if (channel) {
    if (!SLACK_CHANNEL_ID.test(channel)) {
      throw new Error(
        `Not a Slack channel id: ${input.channelId} (expected C…, G… or D…)`,
      );
    }
    return { channelId: channel };
  }
  const fromTask = parseSlackPermalink(task?.stageInputs?.permalink ?? "");
  if (fromTask) {
    return {
      channelId: fromTask.channelId,
      threadTs: fromTask.threadTs,
      permalink: fromTask.url,
    };
  }
  throw new Error(
    task
      ? "Pass permalink or channelId: this task has no Slack thread permalink"
      : "Pass permalink or channelId",
  );
}

function draftBody(input: SlackSendButtonInput, note?: string): string {
  const to = input.permalink
    ? `To: reply in the Slack thread ${input.permalink}`
    : `To: Slack channel ${input.channelId}`;
  return `${to}\n\n${input.text}${note ? `\n\n${note}` : ""}`;
}

function sendInput(button: InboxButton): SlackSendButtonInput {
  const value = button.with ?? {};
  if (
    typeof value.channelId !== "string" ||
    !SLACK_CHANNEL_ID.test(value.channelId) ||
    typeof value.text !== "string"
  ) {
    throw new Error("slackSend needs a valid channelId and a text");
  }
  return {
    channelId: value.channelId,
    text: value.text,
    ...(typeof value.threadTs === "string" ? { threadTs: value.threadTs } : {}),
    ...(typeof value.permalink === "string"
      ? { permalink: value.permalink }
      : {}),
  };
}
