// access/jira-rest-access.ts against a fake fetch (never the real Jira):
// request shapes, credentials from env / keychain, 404, 401, 429 and
// timeouts, and that the token never shows in an error.

import { describe, expect, it } from "vitest";
import {
  JiraAuthError,
  JiraRateLimitError,
  JiraRestAccess,
} from "../src/access/jira-rest-access.js";

const SITE = { siteUrl: "https://acme.atlassian.net", email: "me@acme.dev" };
const TOKEN = "secret-token-123";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function access(
  fetchFn: typeof fetch,
  overrides: Partial<ConstructorParameters<typeof JiraRestAccess>[0]> = {},
): JiraRestAccess {
  return new JiraRestAccess({
    fetch: fetchFn,
    env: {},
    keychain: async (email) => (email === "me@acme.dev" ? TOKEN : undefined),
    sleep: async () => {},
    ...overrides,
  });
}

describe("JiraRestAccess", () => {
  it("reads an issue with basic auth from the keychain token and maps its fields", async () => {
    const fake = fakeFetch(() =>
      json({
        key: "HM-12",
        fields: {
          summary: "Fix login",
          status: {
            name: "In Progress",
            statusCategory: { key: "indeterminate" },
          },
          priority: { name: "High" },
          assignee: { displayName: "Alice" },
          issuetype: { name: "Story" },
          parent: { key: "HM-1", fields: { summary: "Auth epic" } },
          labels: ["auth", 3],
        },
      }),
    );
    const issue = await access(fake.fetch).issue(SITE, "HM-12");
    expect(issue).toEqual({
      key: "HM-12",
      summary: "Fix login",
      status: "In Progress",
      statusCategory: "in-progress",
      priority: "High",
      assignee: "Alice",
      issueType: "Story",
      parent: { key: "HM-1", summary: "Auth epic" },
      labels: ["auth"],
      url: "https://acme.atlassian.net/browse/HM-12",
    });
    expect(fake.calls[0]?.url).toBe(
      "https://acme.atlassian.net/rest/api/3/issue/HM-12?fields=summary,status,priority,assignee,issuetype,parent,labels",
    );
    expect(fake.calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from(`me@acme.dev:${TOKEN}`).toString("base64")}`,
    );
  });

  it("searches with POST /search/jql and maps updated timestamps", async () => {
    const fake = fakeFetch((call) => {
      expect(call.method).toBe("POST");
      expect(call.url).toBe("https://acme.atlassian.net/rest/api/3/search/jql");
      expect(call.body).toEqual({
        jql: "assignee = currentUser()",
        maxResults: 50,
        fields: [
          "summary",
          "status",
          "priority",
          "assignee",
          "issuetype",
          "parent",
          "labels",
          "updated",
        ],
      });
      return json({
        issues: [
          {
            key: "HM-3",
            fields: {
              summary: "List row",
              status: {
                name: "Open",
                statusCategory: { key: "new" },
              },
              updated: "2026-01-02T10:00:00.000+0000",
            },
          },
        ],
      });
    });
    const rows = await access(fake.fetch).search(SITE, {
      jql: "assignee = currentUser()",
      maxResults: 50,
    });
    expect(rows[0]?.updatedAt).toBe("2026-01-02T10:00:00.000+0000");
    expect(fake.calls[0]?.headers.authorization).toContain("Basic ");
  });

  it("env credentials win over the keychain; a missing token or email is a clear auth error", async () => {
    const fake = fakeFetch(() => json({ key: "HM-1", fields: {} }));
    await access(fake.fetch, {
      env: {
        HARBORMASTER_JIRA_EMAIL: "env@acme.dev",
        HARBORMASTER_JIRA_TOKEN: "env-token",
      },
      keychain: async () => {
        throw new Error("keychain must not be asked");
      },
    }).issue({ siteUrl: SITE.siteUrl }, "HM-1");
    expect(fake.calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from("env@acme.dev:env-token").toString("base64")}`,
    );
    await expect(
      access(fake.fetch).issue({ siteUrl: SITE.siteUrl }, "HM-1"),
    ).rejects.toThrow(/No Jira account email/);
    await expect(
      access(fake.fetch).issue({ ...SITE, email: "other@acme.dev" }, "HM-1"),
    ).rejects.toThrow(
      /No Jira API token for other@acme.dev.*harbormaster-jira/,
    );
  });

  it("a missing issue is undefined; 401 is an auth error that drops the cached token and never shows it", async () => {
    let status = 404;
    let keychainReads = 0;
    const fake = fakeFetch(() => json({ errorMessages: ["nope"] }, status));
    const jira = access(fake.fetch, {
      keychain: async () => {
        keychainReads += 1;
        return TOKEN;
      },
    });
    expect(await jira.issue(SITE, "HM-404")).toBeUndefined();
    status = 401;
    const error = await jira.issue(SITE, "HM-1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraAuthError);
    expect(String(error)).toContain(
      "rejected the credentials for me@acme.dev (HTTP 401)",
    );
    expect(String(error)).not.toContain(TOKEN);
    status = 404;
    await jira.issue(SITE, "HM-404");
    expect(keychainReads).toBe(2);
  });

  it("waits out a short Retry-After once; a long one is a rate-limit error", async () => {
    const slept: number[] = [];
    let first = true;
    const fake = fakeFetch(() => {
      if (first) {
        first = false;
        return json({}, 429, { "retry-after": "2" });
      }
      return json({ key: "HM-1", fields: {} });
    });
    const jira = access(fake.fetch, {
      sleep: async (ms) => void slept.push(ms),
    });
    expect((await jira.issue(SITE, "HM-1"))?.key).toBe("HM-1");
    expect(slept).toEqual([2000]);

    const limited = fakeFetch(() => json({}, 429, { "retry-after": "120" }));
    await expect(
      access(limited.fetch).issue(SITE, "HM-1"),
    ).rejects.toBeInstanceOf(JiraRateLimitError);
    expect(limited.calls).toHaveLength(1);
  });

  it("reports a timeout and other HTTP errors with Jira's message, never the token", async () => {
    const timeout = fakeFetch(() => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    });
    await expect(
      access(timeout.fetch, { timeoutMs: 50 }).issue(SITE, "HM-1"),
    ).rejects.toThrow(
      "Jira GET /issue/HM-1 failed: timed out after 50ms (ETIMEDOUT)",
    );
    const broken = fakeFetch(() =>
      json(
        { errorMessages: ["Field 'x' is bad"], errors: { status: "invalid" } },
        400,
      ),
    );
    const error = await access(broken.fetch)
      .issue(SITE, "HM-1")
      .catch((e: unknown) => String(e));
    expect(error).toContain("HTTP 400: Field 'x' is bad; status: invalid");
    expect(error).not.toContain(TOKEN);
  });

  it("lists transitions, transitions by id or target name, and comments in ADF", async () => {
    const fake = fakeFetch((call) => {
      if (call.url.endsWith("/transitions") && call.method === "GET") {
        return json({
          transitions: [
            {
              id: "11",
              name: "Start review",
              to: {
                name: "In Review",
                statusCategory: { key: "indeterminate" },
              },
            },
            {
              id: 31,
              name: "Finish",
              to: { name: "Done", statusCategory: { key: "done" } },
            },
          ],
        });
      }
      if (call.url.endsWith("/comment")) return json({ id: "10001" }, 201);
      return new Response(null, { status: 204 });
    });
    const jira = access(fake.fetch);
    expect(await jira.transitions(SITE, "HM-1")).toEqual([
      {
        id: "11",
        name: "Start review",
        to: { name: "In Review", statusCategory: "in-progress" },
      },
      {
        id: "31",
        name: "Finish",
        to: { name: "Done", statusCategory: "done" },
      },
    ]);
    await jira.transition(SITE, "HM-1", "31");
    await jira.transition(SITE, "HM-1", "11");
    expect(
      fake.calls.filter((c) => c.method === "POST").map((c) => c.body),
    ).toEqual([{ transition: { id: "31" } }, { transition: { id: "11" } }]);
    expect(
      await jira.comment(
        SITE,
        "HM-1",
        "**Merged** [#7](https://github.com/a/b/pull/7)",
      ),
    ).toEqual({
      id: "10001",
    });
    expect(fake.calls.at(-1)?.body).toEqual({
      body: {
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Merged", marks: [{ type: "strong" }] },
              { type: "text", text: " " },
              {
                type: "text",
                text: "#7",
                marks: [
                  {
                    type: "link",
                    attrs: { href: "https://github.com/a/b/pull/7" },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
  });
});
