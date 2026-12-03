// The Slack Web API access (access/slack-web-access.ts) against a fake
// fetch: token sources, request shapes, paging, rate limits, and that the
// token never reaches an error message. No real Slack call is made.

import { describe, expect, it, vi } from "vitest";
import {
  redact,
  SlackWebAccess,
  type SlackWebAccessOptions,
} from "../src/access/slack-web-access.js";

const TOKEN = "xoxp-1234-5678-secret";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeFetch(
  respond: (call: Call) => {
    status?: number;
    body?: unknown;
    headers?: Record<string, string>;
  },
) {
  const calls: Call[] = [];
  const fn = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      };
      calls.push(call);
      const reply = respond(call);
      return new Response(JSON.stringify(reply.body ?? { ok: true }), {
        status: reply.status ?? 200,
        headers: reply.headers ?? {},
      });
    },
  );
  return { fn: fn as unknown as typeof fetch, calls };
}

function access(
  respond: Parameters<typeof fakeFetch>[0],
  options: SlackWebAccessOptions = {},
) {
  const fetcher = fakeFetch(respond);
  const sleep = vi.fn(async () => {});
  let now = 1_000_000;
  const slack = new SlackWebAccess({
    env: { HARBORMASTER_SLACK_TOKEN: TOKEN },
    readKeychain: async () => undefined,
    fetch: fetcher.fn,
    sleep,
    now: () => now,
    ...options,
  });
  return {
    slack,
    calls: fetcher.calls,
    sleep,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("SlackWebAccess token", () => {
  it("reads the env token first, else the keychain (cached), and honors the kill switch", async () => {
    const keychain = vi.fn(async () => "xoxp-from-keychain\n");
    const fromKeychain = new SlackWebAccess({
      env: {},
      readKeychain: keychain,
      fetch: fakeFetch(() => ({})).fn,
    });
    expect(await fromKeychain.hasToken()).toBe(true);
    expect(await fromKeychain.hasToken()).toBe(true);
    expect(keychain).toHaveBeenCalledTimes(1);

    const none = new SlackWebAccess({
      env: {},
      readKeychain: async () => undefined,
    });
    expect(await none.hasToken()).toBe(false);
    await expect(none.whoAmI()).rejects.toThrow(
      /Slack is not connected: no token in the keychain \(service harbormaster-slack\) or HARBORMASTER_SLACK_TOKEN/,
    );

    const disabled = new SlackWebAccess({
      env: {
        HARBORMASTER_SLACK_TOKEN: TOKEN,
        HARBORMASTER_SLACK_DISABLED: "1",
      },
      readKeychain: keychain,
    });
    expect(await disabled.hasToken()).toBe(false);
  });
});

describe("SlackWebAccess verbs", () => {
  it("whoAmI calls auth.test with a bearer header once per token", async () => {
    const { slack, calls } = access(() => ({
      body: {
        ok: true,
        user_id: "U0ME",
        user: "me",
        team: "Acme",
        url: "https://acme.slack.com/",
      },
    }));
    expect(await slack.whoAmI()).toEqual({
      userId: "U0ME",
      user: "me",
      team: "Acme",
      url: "https://acme.slack.com/",
    });
    await slack.whoAmI();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://slack.com/api/auth.test?");
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("threadReplies pages through conversations.replies and resolves names", async () => {
    const { slack, calls } = access((call) => {
      const url = new URL(call.url);
      if (url.pathname.endsWith("users.info")) {
        return {
          body: {
            ok: true,
            user: { name: "bob", profile: { display_name: "Bobby" } },
          },
        };
      }
      return url.searchParams.get("cursor")
        ? {
            body: {
              ok: true,
              messages: [{ ts: "2.0", user: "U2", text: "second" }],
            },
          }
        : {
            body: {
              ok: true,
              messages: [
                { ts: "1.0", user: "U2", text: "root" },
                { bad: true },
              ],
              response_metadata: { next_cursor: "c1" },
            },
          };
    });
    const replies = await slack.threadReplies({
      channelId: "C0A",
      threadTs: "1.0",
    });
    expect(replies.messages).toEqual([
      { ts: "1.0", userId: "U2", userName: "Bobby", text: "root" },
      { ts: "2.0", userId: "U2", userName: "Bobby", text: "second" },
    ]);
    const first = new URL(calls[0]?.url ?? "");
    expect(first.pathname).toBe("/api/conversations.replies");
    expect(first.searchParams.get("channel")).toBe("C0A");
    expect(first.searchParams.get("ts")).toBe("1.0");
    // users.info once (cached).
    expect(calls.filter((c) => c.url.includes("users.info"))).toHaveLength(1);
  });

  it("userName retries after transient failures but caches missing_scope", async () => {
    let userCalls = 0;
    const { slack } = access((call) => {
      if (call.url.includes("users.info")) {
        userCalls += 1;
        if (call.url.includes("U_MISSING")) {
          return { body: { ok: false, error: "missing_scope" } };
        }
        return userCalls === 1
          ? { status: 500, body: { ok: false } }
          : {
              body: { ok: true, user: { profile: { display_name: "Alice" } } },
            };
      }
      return {
        body: {
          ok: true,
          messages: [
            { ts: "1.0", user: "U_TEMP", text: "first" },
            { ts: "2.0", user: "U_MISSING", text: "second" },
          ],
        },
      };
    });
    const first = await slack.threadReplies({
      channelId: "C0A",
      threadTs: "1.0",
    });
    expect(first.messages[0]?.userName).toBeUndefined();
    expect(first.messages[1]?.userName).toBeUndefined();
    const second = await slack.threadReplies({
      channelId: "C0A",
      threadTs: "1.0",
    });
    expect(second.messages[0]?.userName).toBe("Alice");
    expect(second.messages[1]?.userName).toBeUndefined();
    // U_TEMP called twice (retried after 500), U_MISSING called once (cached).
    expect(userCalls).toBe(3);
  });

  it("postMessage posts JSON to chat.postMessage in the thread and fetches the permalink", async () => {
    const { slack, calls } = access((call) =>
      call.url.includes("chat.postMessage")
        ? { body: { ok: true, channel: "C0A", ts: "9.9" } }
        : {
            body: {
              ok: true,
              permalink: "https://acme.slack.com/archives/C0A/p99",
            },
          },
    );
    expect(
      await slack.postMessage({
        channelId: "C0A",
        text: "hello",
        threadTs: "1.0",
      }),
    ).toEqual({
      channelId: "C0A",
      ts: "9.9",
      permalink: "https://acme.slack.com/archives/C0A/p99",
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://slack.com/api/chat.postMessage",
      body: { channel: "C0A", text: "hello", thread_ts: "1.0" },
    });
  });

  it("an API error rejects with Slack's code; an auth error drops the cached token", async () => {
    let reads = 0;
    const { slack } = access(
      () => ({ body: { ok: false, error: "invalid_auth" } }),
      {
        env: {},
        readKeychain: async () => {
          reads += 1;
          return TOKEN;
        },
      },
    );
    await expect(slack.whoAmI()).rejects.toThrow(
      "Slack auth.test failed: invalid_auth",
    );
    await expect(slack.whoAmI()).rejects.toThrow("invalid_auth");
    expect(reads).toBe(2);
  });

  it("network failures keep their cause and never carry the token", async () => {
    const slack = new SlackWebAccess({
      env: { HARBORMASTER_SLACK_TOKEN: TOKEN },
      fetch: (async () => {
        throw new Error(`fetch failed for ${TOKEN}`, {
          cause: Object.assign(new Error("getaddrinfo ENOTFOUND slack.com"), {
            code: "ENOTFOUND",
          }),
        });
      }) as unknown as typeof fetch,
    });
    const error = await slack.whoAmI().catch((e: Error) => e);
    expect(String(error)).toMatch(/ENOTFOUND/);
    expect(String(error)).not.toContain("secret");
  });
});

describe("SlackWebAccess rate limits", () => {
  it("waits out a short Retry-After and retries", async () => {
    let count = 0;
    const { slack, sleep } = access(() => {
      count += 1;
      return count === 1
        ? {
            status: 429,
            headers: { "retry-after": "2" },
            body: { ok: false, error: "ratelimited" },
          }
        : { body: { ok: true, user_id: "U0ME", user: "me" } };
    });
    expect((await slack.whoAmI()).userId).toBe("U0ME");
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("a long Retry-After rejects and blocks calls without touching the API until it passes", async () => {
    let count = 0;
    const { slack, calls, advance } = access(() => {
      count += 1;
      return count === 1
        ? { status: 429, headers: { "retry-after": "120" } }
        : { body: { ok: true, user_id: "U0ME", user: "me" } };
    });
    await expect(slack.whoAmI()).rejects.toThrow(
      "Slack rate limited auth.test; retrying after 120s",
    );
    await expect(slack.whoAmI()).rejects.toThrow(/rate limited/);
    expect(calls).toHaveLength(1);
    advance(121_000);
    expect((await slack.whoAmI()).userId).toBe("U0ME");
  });
});

describe("redact", () => {
  it("removes token shapes", () => {
    expect(redact(`bad ${TOKEN} and xoxb-1-2`)).toBe("bad xox?-… and xox?-…");
  });
});
