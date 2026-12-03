// Slack bridge contracts (docs/pr-ops-port/slack.md): a Slack thread a task
// waits on, the Slack Web API verbs core uses (user token, never in config
// files), and the approval-gated outbox (`draftSlackReply` files an inbox
// item; its `slackSend` button posts). Plain types; the parser lives in
// engines/slack-permalink.ts, the I/O in access/slack-web-access.ts, the
// orchestration in manager/slack-runtime.ts.

import type { InboxItem } from "./inbox.js";

/** Keychain generic-password service the Slack user token is stored under. */
export const SLACK_KEYCHAIN_SERVICE = "harbormaster-slack";
/** Longest Slack reply/message text kept in facts and audit logs. */
export const SLACK_REPLY_TEXT_MAX = 500;

/** A parsed Slack message permalink. */
export interface SlackPermalink {
  /** The permalink as found (trailing punctuation trimmed). */
  url: string;
  /** Workspace subdomain (`acme` in acme.slack.com); `""` for app.slack.com client links. */
  workspace: string;
  /** Channel id (`C…` public, `G…` private, `D…` DM), upper-cased. */
  channelId: string;
  /** The linked message's ts (`1712345678.123456`). */
  messageTs: string;
  /** The thread's root ts: `thread_ts` from the query when present, else `messageTs`. */
  threadTs: string;
}

/** A thread to read or reply to. */
export interface SlackThreadLocation {
  channelId: string;
  threadTs: string;
}

/** One message of a thread (the root first). */
export interface SlackThreadMessage {
  ts: string;
  /** Author user id (`U…`); absent for bot / integration posts. */
  userId?: string;
  /** Display name when the access could resolve it. */
  userName?: string;
  botId?: string;
  /** Raw Slack mrkdwn text. */
  text: string;
}

export interface SlackThreadReplies {
  /** Root message first, then replies oldest first. */
  messages: SlackThreadMessage[];
}

/** Who the token belongs to (`auth.test`). */
export interface SlackIdentity {
  userId: string;
  user: string;
  teamId?: string;
  team?: string;
  /** Workspace URL (`https://acme.slack.com/`). */
  url?: string;
}

export interface SlackPostInput {
  channelId: string;
  text: string;
  /** Reply in this thread; absent = a top-level channel message. */
  threadTs?: string;
}

export interface SlackPostResult {
  channelId: string;
  /** The posted message's ts. */
  ts: string;
  /** Its permalink, when Slack returned one. */
  permalink?: string;
}

/**
 * Resource Access: the Slack Web API with the user's token (macOS keychain
 * generic password `harbormaster-slack`, or `HARBORMASTER_SLACK_TOKEN`).
 * Every verb rejects with a token-free message; a 429 is waited out when
 * Slack's `Retry-After` is short, otherwise rejected.
 */
export interface SlackAccess {
  /** Whether a token is available (cheap; cached). */
  hasToken(): Promise<boolean>;
  whoAmI(): Promise<SlackIdentity>;
  threadReplies(thread: SlackThreadLocation): Promise<SlackThreadReplies>;
  postMessage(input: SlackPostInput): Promise<SlackPostResult>;
}

/** `draftSlackReply` input: where to post (a permalink's thread, or a channel id) and what. */
export interface SlackDraftInput {
  text: string;
  /** Reply in this message's thread. */
  permalink?: string;
  /** Post top-level to this channel id (`C…` / `G…` / `D…`) when there is no permalink. */
  channelId?: string;
  /**
   * The task the draft is for (the calling session's task). Without a
   * destination, its Slack stage permalink is used.
   */
  taskId?: string;
}

export interface SlackDraftResult {
  item: InboxItem;
}

/** What a `slackSend` inbox button carries in `with`. */
export interface SlackSendButtonInput {
  channelId: string;
  text: string;
  threadTs?: string;
  /** The permalink the draft named (shown as the destination). */
  permalink?: string;
}
