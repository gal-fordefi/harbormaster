// Resource Access: the Slack Web API with the user's own token (PR Ops'
// slack_bridge.py Web API path; docs/pr-ops-port/slack.md). The token is an
// `xoxp-` user token read from `HARBORMASTER_SLACK_TOKEN` or the macOS
// keychain (generic password, service `harbormaster-slack`); it never goes
// into a config file, a log line or an error message.
//
// Rate limits: a 429 waits out Slack's `Retry-After` when it is short
// (`maxRetryWaitMs`) and retries; a longer one rejects, and every call until
// it passes rejects at once without touching the API. Every request has a
// timeout; network failures keep their cause so the connectivity classifier
// (engines/connectivity.ts) recognizes them.

import {
  SLACK_KEYCHAIN_SERVICE,
  type SlackAccess,
  type SlackIdentity,
  type SlackPostInput,
  type SlackPostResult,
  type SlackThreadLocation,
  type SlackThreadMessage,
  type SlackThreadReplies,
} from "../contracts/slack.js";
import { delay, parseRetryAfterMs } from "../utilities/http-retry.js";
import { readKeychainPassword } from "../utilities/keychain.js";
import { LruMap } from "../utilities/lru-map.js";
import { describeFetchError } from "./http-version-access.js";

export { SLACK_KEYCHAIN_SERVICE };
/** Environment variable that overrides the keychain. */
export const SLACK_TOKEN_ENV = "HARBORMASTER_SLACK_TOKEN";
/** `1` turns the Slack bridge off whatever the token (tests, e2e). */
export const SLACK_DISABLED_ENV = "HARBORMASTER_SLACK_DISABLED";

const API = "https://slack.com/api/";
const DEFAULT_SLACK_TIMEOUT_MS = 15_000;
const DEFAULT_SLACK_MAX_RETRY_WAIT_MS = 10_000;
const DEFAULT_SLACK_RETRY_AFTER_FALLBACK_MS = 30_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const TOKEN_TTL_MS = 10 * 60_000;
const NO_TOKEN_TTL_MS = 60_000;
const REPLY_PAGES = 5;
const REPLIES_PAGE_LIMIT = "200";
const USER_NAME_CACHE_CAPACITY = 2_000;
const AUTH_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
]);
/** `users.info` error codes where caching a blank name avoids pointless retries. */
const PERMANENT_USER_LOOKUP_ERRORS = new Set([
  "missing_scope",
  "user_not_found",
  "not_allowed_token_type",
]);

class SlackApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SlackApiError";
  }
}

export interface SlackWebAccessOptions {
  /** Environment to read the token / kill switch from (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Reads the keychain token (default: `security find-generic-password -s harbormaster-slack -w`). */
  readKeychain?: () => Promise<string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Longest `Retry-After` waited out in place; longer ones reject. */
  maxRetryWaitMs?: number;
}

export class SlackWebAccess implements SlackAccess {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly readKeychain: () => Promise<string | undefined>;
  private readonly get: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetryWaitMs: number;
  private token: { value: string | undefined; until: number } | undefined;
  private identity: { token: string; value: SlackIdentity } | undefined;
  private readonly userNames = new LruMap<string, string>(
    USER_NAME_CACHE_CAPACITY,
  );
  private blockedUntil = 0;

  constructor(options: SlackWebAccessOptions = {}) {
    this.env = options.env ?? process.env;
    this.readKeychain =
      options.readKeychain ??
      (() => readKeychainPassword(SLACK_KEYCHAIN_SERVICE));
    this.get = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? delay;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SLACK_TIMEOUT_MS;
    this.maxRetryWaitMs =
      options.maxRetryWaitMs ?? DEFAULT_SLACK_MAX_RETRY_WAIT_MS;
  }

  async hasToken(): Promise<boolean> {
    return (await this.resolveToken()) !== undefined;
  }

  async whoAmI(): Promise<SlackIdentity> {
    const token = await this.requireToken();
    if (this.identity?.token === token) return this.identity.value;
    const data = await this.call(token, "auth.test", {});
    const value: SlackIdentity = {
      userId: String(data.user_id ?? ""),
      user: String(data.user ?? ""),
      ...(typeof data.team_id === "string" ? { teamId: data.team_id } : {}),
      ...(typeof data.team === "string" ? { team: data.team } : {}),
      ...(typeof data.url === "string" ? { url: data.url } : {}),
    };
    if (!value.userId) throw new Error("Slack auth.test returned no user id");
    this.identity = { token, value };
    return value;
  }

  async threadReplies(
    thread: SlackThreadLocation,
  ): Promise<SlackThreadReplies> {
    const token = await this.requireToken();
    const messages: SlackThreadMessage[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < REPLY_PAGES; page += 1) {
      const data = await this.call(token, "conversations.replies", {
        channel: thread.channelId,
        ts: thread.threadTs,
        limit: REPLIES_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      for (const raw of Array.isArray(data.messages) ? data.messages : []) {
        const message = toMessage(raw);
        if (message) messages.push(message);
      }
      const next = (data.response_metadata as { next_cursor?: unknown })
        ?.next_cursor;
      if (typeof next !== "string" || !next) break;
      cursor = next;
    }
    for (const message of messages) {
      if (message.userId) {
        const name = await this.userName(token, message.userId);
        if (name) message.userName = name;
      }
    }
    return { messages };
  }

  async postMessage(input: SlackPostInput): Promise<SlackPostResult> {
    const token = await this.requireToken();
    const data = await this.call(
      token,
      "chat.postMessage",
      {
        channel: input.channelId,
        text: input.text,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      },
      "POST",
    );
    const channelId = String(data.channel ?? input.channelId);
    const ts = String(data.ts ?? "");
    let permalink: string | undefined;
    try {
      const link = await this.call(token, "chat.getPermalink", {
        channel: channelId,
        message_ts: ts,
      });
      if (typeof link.permalink === "string") permalink = link.permalink;
    } catch {
      // The message is already posted; a missing permalink only loses a link.
    }
    return { channelId, ts, ...(permalink ? { permalink } : {}) };
  }

  private async resolveToken(): Promise<string | undefined> {
    if (this.env[SLACK_DISABLED_ENV] === "1") return undefined;
    const fromEnv = this.env[SLACK_TOKEN_ENV]?.trim();
    if (fromEnv) return fromEnv;
    const now = this.now();
    if (this.token && this.token.until > now) return this.token.value;
    const value = (await this.readKeychain())?.trim() || undefined;
    this.token = {
      value,
      until: now + (value ? TOKEN_TTL_MS : NO_TOKEN_TTL_MS),
    };
    return value;
  }

  private async requireToken(): Promise<string> {
    const token = await this.resolveToken();
    if (!token) {
      throw new Error(
        `Slack is not connected: no token in the keychain (service ${SLACK_KEYCHAIN_SERVICE}) or ${SLACK_TOKEN_ENV}`,
      );
    }
    return token;
  }

  private async userName(
    token: string,
    userId: string,
  ): Promise<string | undefined> {
    const cached = this.userNames.get(userId);
    if (cached !== undefined) return cached || undefined;
    try {
      const data = await this.call(token, "users.info", { user: userId });
      const user = (data.user ?? {}) as Record<string, unknown>;
      const profile = (user.profile ?? {}) as Record<string, unknown>;
      const name =
        [profile.display_name, profile.real_name, user.real_name, user.name]
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .find((value) => value.length > 0) ?? "";
      this.userNames.set(userId, name);
      return name || undefined;
    } catch (error) {
      // Names are decoration (users:read may be missing): cache blank only on
      // permanent lookup errors so rate limits or transient network blips can
      // resolve on a future poll.
      if (
        error instanceof SlackApiError &&
        PERMANENT_USER_LOOKUP_ERRORS.has(error.code)
      ) {
        this.userNames.set(userId, "");
      }
      return undefined;
    }
  }

  /** One Web API call; resolves the response body when `ok`, rejects (token-free) otherwise. */
  private async call(
    token: string,
    method: string,
    params: Record<string, string>,
    verb: "GET" | "POST" = "GET",
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt += 1) {
      const waitMs = this.blockedUntil - this.now();
      if (waitMs > 0) {
        throw new Error(
          `Slack rate limited ${method}; retrying after ${Math.ceil(waitMs / 1000)}s`,
        );
      }
      let response: Response;
      try {
        response =
          verb === "GET"
            ? await this.get(`${API}${method}?${new URLSearchParams(params)}`, {
                headers: { authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(this.timeoutMs),
              })
            : await this.get(`${API}${method}`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json; charset=utf-8",
                },
                body: JSON.stringify(params),
                signal: AbortSignal.timeout(this.timeoutMs),
              });
      } catch (error) {
        throw new Error(
          redact(
            `Slack ${method} failed: ${describeFetchError(error, this.timeoutMs)}`,
          ),
        );
      }
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          {
            fallbackMs: DEFAULT_SLACK_RETRY_AFTER_FALLBACK_MS,
            now: this.now,
          },
        );
        if (
          retryAfterMs <= this.maxRetryWaitMs &&
          attempt < MAX_RATE_LIMIT_RETRIES
        ) {
          await this.sleep(retryAfterMs);
          continue;
        }
        this.blockedUntil = this.now() + retryAfterMs;
        throw new Error(
          `Slack rate limited ${method}; retrying after ${Math.ceil(retryAfterMs / 1000)}s`,
        );
      }
      if (!response.ok) {
        throw new Error(`Slack ${method} failed: HTTP ${response.status}`);
      }
      let data: Record<string, unknown>;
      try {
        data = (await response.json()) as Record<string, unknown>;
      } catch {
        throw new Error(`Slack ${method} failed: not a JSON response`);
      }
      if (data.ok !== true) {
        const code = typeof data.error === "string" ? data.error : "error";
        if (AUTH_ERRORS.has(code)) {
          this.token = undefined;
          this.identity = undefined;
        }
        throw new SlackApiError(
          code,
          redact(`Slack ${method} failed: ${code}`),
        );
      }
      return data;
    }
  }
}

function toMessage(raw: unknown): SlackThreadMessage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const message = raw as Record<string, unknown>;
  if (typeof message.ts !== "string" || !message.ts) return undefined;
  return {
    ts: message.ts,
    ...(typeof message.user === "string" && message.user
      ? { userId: message.user }
      : {}),
    ...(typeof message.bot_id === "string" && message.bot_id
      ? { botId: message.bot_id }
      : {}),
    ...(typeof message.username === "string" && message.username
      ? { userName: message.username }
      : {}),
    text: typeof message.text === "string" ? message.text : "",
  };
}

/** Any Slack token shape removed from a message bound for a log or a toast. */
export function redact(text: string): string {
  return text.replace(/xox[a-z]-[A-Za-z0-9-]+/g, "xox?-…");
}
