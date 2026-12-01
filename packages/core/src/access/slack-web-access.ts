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

import type {
  SlackAccess,
  SlackIdentity,
  SlackPostInput,
  SlackPostResult,
  SlackThreadLocation,
  SlackThreadMessage,
  SlackThreadReplies,
} from "../contracts/slack.js";
import { tryRun } from "../utilities/run.js";
import { describeFetchError } from "./http-version-access.js";

/** Keychain generic-password service the token is stored under. */
export const SLACK_KEYCHAIN_SERVICE = "harbormaster-slack";
/** Environment variable that overrides the keychain. */
export const SLACK_TOKEN_ENV = "HARBORMASTER_SLACK_TOKEN";
/** `1` turns the Slack bridge off whatever the token (tests, e2e). */
export const SLACK_DISABLED_ENV = "HARBORMASTER_SLACK_DISABLED";

const API = "https://slack.com/api/";
const TOKEN_TTL_MS = 10 * 60_000;
const NO_TOKEN_TTL_MS = 60_000;
const REPLY_PAGES = 5;
const AUTH_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
]);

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
  private readonly userNames = new Map<string, string>();
  private blockedUntil = 0;

  constructor(options: SlackWebAccessOptions = {}) {
    this.env = options.env ?? process.env;
    this.readKeychain = options.readKeychain ?? readKeychainToken;
    this.get = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 10_000;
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
        limit: "200",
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
      // The message is posted; a missing permalink only loses a link.
    }
    return { channelId, ts, ...(permalink ? { permalink } : {}) };
  }

  // --- internals --------------------------------------------------------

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
    let name = "";
    try {
      const data = await this.call(token, "users.info", { user: userId });
      const user = (data.user ?? {}) as Record<string, unknown>;
      const profile = (user.profile ?? {}) as Record<string, unknown>;
      name =
        [profile.display_name, profile.real_name, user.real_name, user.name]
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .find((value) => value.length > 0) ?? "";
    } catch {
      // Names are decoration (users:read may be missing); the id stays.
    }
    if (this.userNames.size > 2000) this.userNames.clear();
    this.userNames.set(userId, name);
    return name || undefined;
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
        const retryAfterMs = retryAfter(response.headers.get("retry-after"));
        if (retryAfterMs <= this.maxRetryWaitMs && attempt < 2) {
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
        throw new Error(redact(`Slack ${method} failed: ${code}`));
      }
      return data;
    }
  }
}

/** `Retry-After` seconds as ms (default 30 s when absent or unreadable). */
function retryAfter(header: string | null): number {
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 30_000;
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

async function readKeychainToken(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  return tryRun(
    "security",
    ["find-generic-password", "-s", SLACK_KEYCHAIN_SERVICE, "-w"],
    undefined,
    { timeoutMs: 5_000 },
  );
}
