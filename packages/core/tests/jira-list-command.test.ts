import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JiraAccess, JiraIssue, JiraSite } from "../src/contracts/jira.js";
import { type Core, createCore } from "../src/index.js";

const SITE: JiraSite = {
  siteUrl: "https://acme.atlassian.net",
  email: "me@acme.dev",
};

class StubJira implements JiraAccess {
  searches: string[] = [];
  constructor(private readonly issues: JiraIssue[]) {}

  async issue(): Promise<undefined> {
    return undefined;
  }
  async search(_site: JiraSite, request: { jql: string }) {
    this.searches.push(request.jql);
    if (request.jql.includes("currentUser")) {
      return this.issues.filter((issue) => issue.statusCategory !== "done");
    }
    return this.issues;
  }
  async transitions() {
    return [];
  }
  async transition() {}
  async comment() {
    return { id: "1" };
  }
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture(jira: StubJira): Promise<Core> {
  const root = await mkdtemp(join(tmpdir(), "hm-jira-list-"));
  roots.push(root);
  const stateDir = join(root, "state");
  await import("node:fs/promises").then((fs) =>
    fs.mkdir(stateDir, { recursive: true }),
  );
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(
      join(stateDir, "config.json"),
      JSON.stringify({
        sources: {
          jira: {
            settings: {
              siteUrl: SITE.siteUrl,
              email: SITE.email,
            },
          },
        },
      }),
    ),
  );
  return createCore({ stateDir, jira });
}

describe("listJiraTickets command", () => {
  it("returns unconfigured when siteUrl is absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "hm-jira-list-"));
    roots.push(root);
    const stateDir = join(root, "state");
    await import("node:fs/promises").then((fs) =>
      fs.mkdir(stateDir, { recursive: true }),
    );
    const core = createCore({ stateDir, jira: new StubJira([]) });
    const result = await core.commands.listJiraTickets();
    expect(result.status).toBe("unconfigured");
    core.close();
  });

  it("lists assigned issues and caches the second read", async () => {
    const jira = new StubJira([
      {
        key: "HM-4",
        summary: "Open work",
        status: "Open",
        statusCategory: "todo",
        labels: [],
        url: "https://acme.atlassian.net/browse/HM-4",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    const core = await fixture(jira);
    const first = await core.commands.listJiraTickets();
    expect(first.status).toBe("ok");
    expect(first.rows?.[0]?.key).toBe("HM-4");
    expect(jira.searches.some((jql) => jql.includes("currentUser"))).toBe(true);
    jira.searches.length = 0;
    const second = await core.commands.listJiraTickets();
    expect(second.cached).toBe(true);
    expect(jira.searches).toHaveLength(0);
    core.close();
  });
});
