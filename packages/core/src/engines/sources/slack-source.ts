// Built-in source `slack` (docs/pr-ops-port/slack.md, ported from PR Ops'
// slack_bridge.py thread sync): per task facts about the Slack thread it
// waits on (subject `task/<id>`, entity `thread` → `slack.thread.*`). A
// task's thread is its Slack stage's `permalink` input, else the first
// Slack permalink in its title. Done tasks are never read. Threads are read
// at most every `pollIntervalMs` (the cursor remembers the last poll), one
// at a time; between polls the known facts are kept as they are.
//
// Without a token the source does nothing but say so once (and again only
// after a token worked and went away); a thread that cannot be read keeps
// its facts and is reported once per distinct error.

import type {
  Snapshot,
  Source,
  SourceContext,
  SourceServices,
} from "../../contracts/automations.js";
import {
  DEFAULT_SLACK_ENABLED,
  DEFAULT_SLACK_POLL_INTERVAL_MS,
} from "../../contracts/settings.js";
import {
  SLACK_KEYCHAIN_SERVICE,
  SLACK_REPLY_TEXT_MAX,
  type SlackPermalink,
  type SlackThreadReplies,
} from "../../contracts/slack.js";
import { isPollDue } from "../../utilities/poll.js";
import { firstErrorLine } from "../../utilities/timed.js";
import { taskSubject } from "../automations/snapshot-diff.js";
import {
  cleanSlackText,
  parseSlackPermalink,
  slackTsToIso,
} from "../slack-permalink.js";

export { SLACK_REPLY_TEXT_MAX };
export const SLACK_SOURCE_ID = "slack";
/** Cursor `errors` key of a failed `whoAmI`. */
const IDENTITY = "(identity)";

interface SlackCursor {
  lastPollAt?: string;
  /** The "not connected" warning was given (cleared once a token works). */
  noTokenWarned?: boolean;
  /** Per subject: the last read error reported (reported again only when it changes). */
  errors?: Record<string, string>;
}

export const slackSource: Source = {
  id: SLACK_SOURCE_ID,
  title: "Slack",
  interval: 0,
  settingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      enabled: {
        type: "boolean",
        title: "Watch Slack threads of waiting tasks",
        default: DEFAULT_SLACK_ENABLED,
        description: `Read the Slack thread a task waits on (its Slack stage permalink) and emit slack.thread.* events. Needs a Slack user token in the keychain (service ${SLACK_KEYCHAIN_SERVICE}).`,
      },
      pollIntervalMs: {
        type: "integer",
        title: "Check interval (ms)",
        minimum: 30000,
        default: DEFAULT_SLACK_POLL_INTERVAL_MS,
        description: "Minimum time between Slack thread reads.",
      },
    },
  },
  async snapshot(ctx) {
    const enabled =
      typeof ctx.settings.enabled === "boolean"
        ? ctx.settings.enabled
        : DEFAULT_SLACK_ENABLED;
    if (!enabled) return [];
    const watched = watchedThreads(ctx);
    const cursor = (ctx.cursor ?? {}) as SlackCursor;
    if (watched.length === 0) {
      if (cursor.errors) ctx.setCursor({ ...cursor, errors: undefined });
      return [];
    }
    const previous = new Map(
      ctx.previous.map((entry) => [entry.subject, entry]),
    );
    const keep = (subject: string): Snapshot[] => {
      const known = previous.get(subject);
      return known ? [{ ...known, stale: true }] : [];
    };
    const keepAll = () => watched.flatMap((entry) => keep(entry.subject));

    const interval =
      typeof ctx.settings.pollIntervalMs === "number"
        ? ctx.settings.pollIntervalMs
        : DEFAULT_SLACK_POLL_INTERVAL_MS;
    const now = ctx.now();
    if (!isPollDue(cursor.lastPollAt, now, interval)) return keepAll();

    const slack = ctx.services.slack;
    if (!slack || !(await slack.hasToken())) {
      if (!cursor.noTokenWarned) {
        ctx.warn(
          `Slack is not connected: ${watched.length} task${watched.length === 1 ? " waits" : "s wait"} on a Slack thread. Store a Slack user token in the keychain (security add-generic-password -s ${SLACK_KEYCHAIN_SERVICE} -a "$USER" -w) to follow replies.`,
        );
      }
      ctx.setCursor({
        ...cursor,
        noTokenWarned: true,
        lastPollAt: now.toISOString(),
      });
      return keepAll();
    }

    let viewer: string;
    try {
      viewer = (await slack.whoAmI()).userId;
    } catch (error) {
      const message = `Slack: ${firstErrorLine(error)}`;
      if (cursor.errors?.[IDENTITY] !== message) ctx.warn(message);
      ctx.setCursor({
        lastPollAt: now.toISOString(),
        errors: { [IDENTITY]: message },
      });
      return keepAll();
    }

    const { snapshots, errors } = await pollWatchedThreads(
      watched,
      slack,
      viewer,
      cursor.errors,
      keep,
      (message) => ctx.warn(message),
    );
    ctx.setCursor({
      lastPollAt: now.toISOString(),
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
    });
    return snapshots;
  },
};

interface WatchedThread {
  subject: string;
  title: string;
  link: SlackPermalink;
}

async function pollWatchedThreads(
  watched: readonly WatchedThread[],
  slack: NonNullable<SourceServices["slack"]>,
  viewer: string,
  previousErrors: Readonly<Record<string, string>> | undefined,
  keep: (subject: string) => Snapshot[],
  warn: (message: string) => void,
): Promise<{ snapshots: Snapshot[]; errors: Record<string, string> }> {
  const snapshots: Snapshot[] = [];
  const errors: Record<string, string> = {};
  const read = new Map<string, Promise<SlackThreadReplies>>();
  for (const entry of watched) {
    const key = `${entry.link.channelId}/${entry.link.threadTs}`;
    let replies = read.get(key);
    if (!replies) {
      replies = slack.threadReplies({
        channelId: entry.link.channelId,
        threadTs: entry.link.threadTs,
      });
      read.set(key, replies);
    }
    try {
      snapshots.push({
        subject: entry.subject,
        entity: "thread",
        facts: threadFacts(entry.link, await replies, viewer),
      });
    } catch (error) {
      const message = `Slack thread of "${entry.title}" could not be read: ${firstErrorLine(error)}`;
      errors[entry.subject] = message;
      if (previousErrors?.[entry.subject] !== message) warn(message);
      snapshots.push(...keep(entry.subject));
    }
  }
  return { snapshots, errors };
}

/** Non-done tasks with a Slack thread: the stage's `permalink` input, else a permalink in the title. */
export function watchedThreads(
  ctx: Pick<SourceContext, "tasks">,
): WatchedThread[] {
  const watched: WatchedThread[] = [];
  for (const task of ctx.tasks) {
    if (task.phase === "done") continue;
    const link =
      parseSlackPermalink(task.stageInputs.permalink ?? "") ??
      parseSlackPermalink(task.title);
    if (link) {
      watched.push({ subject: taskSubject(task.id), title: task.title, link });
    }
  }
  return watched;
}

/** The diffable facts of one thread (absent values are `null`). */
export function threadFacts(
  link: SlackPermalink,
  thread: SlackThreadReplies,
  viewerUserId: string,
): Record<string, unknown> {
  const replies = thread.messages.filter(
    (message) => message.ts !== link.threadTs,
  );
  const latest = replies.at(-1);
  return {
    permalink: link.url,
    channelId: link.channelId,
    threadTs: link.threadTs,
    replyCount: replies.length,
    latestReplyAt: latest ? (slackTsToIso(latest.ts) ?? null) : null,
    latestReplyTs: latest?.ts ?? null,
    latestReplyBy: latest
      ? (latest.userName ?? latest.userId ?? latest.botId ?? null)
      : null,
    latestReplyIsViewer: latest ? latest.userId === viewerUserId : null,
    latestReplyText: latest
      ? cleanSlackText(latest.text, SLACK_REPLY_TEXT_MAX)
      : null,
  };
}
