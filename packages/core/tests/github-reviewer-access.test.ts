import { describe, expect, it } from "vitest";
import { GithubReviewerAccess } from "../src/access/github-reviewer-access.js";

type Call = { command: string; args: string[] };

/** A fake `gh` answering by what the query asks for; records every call. */
function fakeGh(respond: (query: string, args: string[]) => unknown) {
  const calls: Call[] = [];
  const execute = async (command: string, args: string[]) => {
    calls.push({ command, args });
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    return JSON.stringify(respond(query, args));
  };
  return { calls, execute };
}

const arg = (args: string[], key: string) =>
  args.find((value) => value.startsWith(`${key}=`))?.slice(key.length + 1);

const detailPayload = {
  data: {
    repository: {
      pullRequest: {
        state: "OPEN",
        isDraft: false,
        author: { login: "me" },
        files: { nodes: [{ path: "src/a.ts" }, null, { path: "README.md" }] },
        reviewRequests: {
          nodes: [
            { requestedReviewer: { __typename: "User", login: "bob" } },
            { requestedReviewer: { __typename: "Team", slug: "web" } },
            null,
          ],
        },
        reviews: {
          nodes: [
            {
              state: "COMMENTED",
              submittedAt: "2026-06-01T00:00:00Z",
              author: { login: "carol" },
            },
            { state: "APPROVED", author: null },
          ],
        },
        comments: {
          nodes: [
            { author: { login: "dave" } },
            { author: { login: "dave" } },
            { author: null },
          ],
        },
      },
    },
  },
};

const historyPr = (
  number: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  number,
  state: "MERGED",
  mergedAt: "2026-05-01T00:00:00Z",
  author: { login: `author${number}` },
  files: { nodes: [{ path: `f${number}.ts` }] },
  reviews: {
    nodes: [
      { author: { login: "approver" } },
      { author: { login: "approver" } },
    ],
  },
  ...extra,
});

describe("GithubReviewerAccess", () => {
  it("one memoized PR detail query feeds both changed files and reviewers", async () => {
    let now = 0;
    const gh = fakeGh(() => detailPayload);
    const access = new GithubReviewerAccess(gh.execute, () => now);
    expect(await access.changedFiles("github.com/o/r", 7)).toEqual([
      "src/a.ts",
      "README.md",
    ]);
    expect(await access.pullRequestReviewers("github.com/o/r", 7)).toEqual({
      state: "OPEN",
      isDraft: false,
      author: "me",
      requestedUsers: ["bob"],
      requestedTeams: ["web"],
      reviews: [
        {
          login: "carol",
          state: "COMMENTED",
          submittedAt: "2026-06-01T00:00:00Z",
        },
      ],
      commenters: ["dave"],
    });
    expect(gh.calls).toHaveLength(1);
    const args = gh.calls[0]?.args ?? [];
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(arg(args, "owner")).toBe("o");
    expect(arg(args, "name")).toBe("r");
    expect(arg(args, "number")).toBe("7");
    expect(args).not.toContain("--hostname");

    now = 61_000;
    await access.changedFiles("github.com/o/r", 7);
    expect(gh.calls).toHaveLength(2);
  });

  it("a missing PR rejects (the runtime turns that into a skip)", async () => {
    const gh = fakeGh(() => ({ data: { repository: {} } }));
    const access = new GithubReviewerAccess(gh.execute);
    await expect(access.changedFiles("github.com/o/r", 7)).rejects.toThrow(
      /not found/,
    );
  });

  it("merged history: search by author, merged only, deduped, approvers once; memoized for 30 minutes", async () => {
    let now = 0;
    const gh = fakeGh(() => ({
      data: {
        search: {
          nodes: [
            historyPr(3),
            historyPr(3),
            historyPr(4, { state: "OPEN" }),
            null,
            historyPr(5, { author: null, mergedAt: null }),
          ],
        },
      },
    }));
    const access = new GithubReviewerAccess(gh.execute, () => now);
    const list = await access.mergedPullRequests("github.com/o/r", {
      author: "me",
      limit: 99,
    });
    expect(list).toEqual([
      {
        number: 3,
        author: "author3",
        files: ["f3.ts"],
        approvers: ["approver"],
        mergedAt: "2026-05-01T00:00:00Z",
      },
      { number: 5, files: ["f5.ts"], approvers: ["approver"] },
    ]);
    const args = gh.calls[0]?.args ?? [];
    expect(arg(args, "q")).toBe(
      "repo:o/r is:pr is:merged sort:updated-desc author:me",
    );
    expect(arg(args, "n")).toBe("30");

    now = 29 * 60_000;
    await access.mergedPullRequests("github.com/o/r", {
      author: "me",
      limit: 99,
    });
    expect(gh.calls).toHaveLength(1);
    await expect(
      access.mergedPullRequests("github.com/o/r", {
        author: "me; rm -rf",
        limit: 5,
      }),
    ).rejects.toThrow(/Not a GitHub login/);
  });

  it("history touching paths: one aliased query, at most 6 paths, PRs collected across aliases", async () => {
    const gh = fakeGh(() => ({
      data: {
        repository: {
          defaultBranchRef: {
            target: {
              p0: {
                nodes: [
                  { associatedPullRequests: { nodes: [historyPr(8)] } },
                  { associatedPullRequests: { nodes: [] } },
                ],
              },
              p1: {
                nodes: [{ associatedPullRequests: { nodes: [historyPr(8)] } }],
              },
              p2: {
                nodes: [{ associatedPullRequests: { nodes: [historyPr(9)] } }],
              },
            },
          },
        },
      },
    }));
    const access = new GithubReviewerAccess(gh.execute);
    const paths = ["/a/", "b", "c", "d", "e", "f", "g", "a"];
    const list = await access.mergedPullRequestsTouching(
      "github.com/o/r",
      paths,
      50,
    );
    expect(list.map((pr) => pr.number)).toEqual([8, 9]);
    const args = gh.calls[0]?.args ?? [];
    expect(arg(args, "p0")).toBe("a");
    expect(arg(args, "p5")).toBe("f");
    expect(arg(args, "p6")).toBeUndefined();
    expect(arg(args, "n")).toBe("10");
    expect(
      await access.mergedPullRequestsTouching("github.com/o/r", ["/"], 3),
    ).toEqual([]);
    expect(gh.calls).toHaveLength(1);
  });

  it("an empty repository has no history", async () => {
    const gh = fakeGh(() => ({
      data: { repository: { defaultBranchRef: null } },
    }));
    const access = new GithubReviewerAccess(gh.execute);
    expect(
      await access.mergedPullRequestsTouching("github.com/o/r", ["a"], 3),
    ).toEqual([]);
  });

  it("CODEOWNERS: .github/ first, then the root, then docs/; none is undefined", async () => {
    const gh = fakeGh(() => ({
      data: {
        repository: { a: null, b: { text: "* @root" }, c: { text: "* @docs" } },
      },
    }));
    expect(
      await new GithubReviewerAccess(gh.execute).codeOwners("github.com/o/r"),
    ).toBe("* @root");
    const none = fakeGh(() => ({
      data: { repository: { a: null, b: null, c: null } },
    }));
    expect(
      await new GithubReviewerAccess(none.execute).codeOwners("github.com/o/r"),
    ).toBeUndefined();
  });

  it("review-request search: direct vs team vs CODEOWNERS asks, and who reviewed the head", async () => {
    const gh = fakeGh(() => ({
      data: {
        viewer: { login: "me" },
        search: {
          nodes: [
            {
              number: 1,
              url: "https://github.com/Org/Repo/pull/1",
              title: "Direct",
              createdAt: "2026-06-01T00:00:00Z",
              updatedAt: "2026-06-02T00:00:00Z",
              isDraft: true,
              headRefOid: "head1",
              author: { login: "alice" },
              repository: { url: "https://github.com/Org/Repo/" },
              reviewRequests: {
                nodes: [
                  {
                    asCodeOwner: false,
                    requestedReviewer: { __typename: "User", login: "me" },
                  },
                  { requestedReviewer: { __typename: "Team", slug: "zeta" } },
                  { requestedReviewer: { __typename: "Team", slug: "alpha" } },
                ],
              },
              reviews: {
                nodes: [
                  {
                    state: "COMMENTED",
                    author: { login: "me" },
                    commit: { oid: "old" },
                  },
                  {
                    state: "APPROVED",
                    author: { login: "alice" },
                    commit: { oid: "head1" },
                  },
                  {
                    state: "APPROVED",
                    author: { login: "x[bot]" },
                    commit: { oid: "head1" },
                  },
                ],
              },
            },
            {
              number: 2,
              url: "https://github.com/o/r/pull/2",
              title: "Team",
              headRefOid: "head2",
              repository: { url: "https://github.com/o/r" },
              reviewRequests: {
                nodes: [
                  { requestedReviewer: { __typename: "Team", slug: "web" } },
                ],
              },
              reviews: {
                nodes: [
                  {
                    state: "APPROVED",
                    author: { login: "peer" },
                    commit: { oid: "old" },
                  },
                  {
                    state: "COMMENTED",
                    author: { login: "me" },
                    commit: { oid: "head2" },
                  },
                ],
              },
            },
            {
              number: 3,
              url: "https://github.com/o/r/pull/3",
              title: "Owner",
              repository: { url: "https://github.com/o/r" },
              reviewRequests: {
                nodes: [
                  {
                    asCodeOwner: true,
                    requestedReviewer: { __typename: "User", login: "me" },
                  },
                ],
              },
            },
            { number: 4, url: "u" },
          ],
        },
      },
    }));
    const hits = await new GithubReviewerAccess(
      gh.execute,
    ).searchReviewRequests();
    expect(hits).toEqual([
      {
        repository: "github.com/org/repo",
        number: 1,
        url: "https://github.com/Org/Repo/pull/1",
        title: "Direct",
        author: "alice",
        updatedAt: "2026-06-02T00:00:00Z",
        createdAt: "2026-06-01T00:00:00Z",
        isDraft: true,
        requestedDirectly: true,
        requestedAsCodeOwner: false,
        teamSlugs: ["alpha", "zeta"],
        viewerHasReviewed: true,
        viewerReviewedHead: false,
        approvedByOthers: false,
        othersReviewedHead: false,
      },
      expect.objectContaining({
        number: 2,
        requestedDirectly: false,
        requestedAsCodeOwner: false,
        teamSlugs: ["web"],
        viewerReviewedHead: true,
        approvedByOthers: true,
        othersReviewedHead: false,
      }),
      expect.objectContaining({
        number: 3,
        requestedDirectly: false,
        requestedAsCodeOwner: true,
        teamSlugs: [],
        viewerHasReviewed: false,
      }),
    ]);
    expect(arg(gh.calls[0]?.args ?? [], "q")).toBe(
      "is:pr is:open review-requested:@me",
    );
  });

  it("the search reads no result as no hits (the e2e fake gh), but rejects results without a viewer", async () => {
    for (const payload of [[], { data: { repository: {} } }]) {
      const gh = fakeGh(() => payload);
      expect(
        await new GithubReviewerAccess(gh.execute).searchReviewRequests(),
      ).toEqual([]);
    }
    const gh = fakeGh(() => ({ data: { search: { nodes: [] } } }));
    await expect(
      new GithubReviewerAccess(gh.execute).searchReviewRequests(),
    ).rejects.toThrow(/review-request search/);
  });

  it("requestReviewers posts users and teams, validates every input, and refreshes the detail memo", async () => {
    const gh = fakeGh(() => detailPayload);
    const access = new GithubReviewerAccess(gh.execute, () => 0);
    await access.pullRequestReviewers("ghe.corp/o/r", 7);
    await access.requestReviewers("ghe.corp/o/r", 7, {
      users: ["bob", "ci[bot]"],
      teams: ["web-team"],
    });
    expect(gh.calls[1]?.args).toEqual([
      "api",
      "-X",
      "POST",
      "repos/o/r/pulls/7/requested_reviewers",
      "-f",
      "reviewers[]=bob",
      "-f",
      "reviewers[]=ci[bot]",
      "-f",
      "team_reviewers[]=web-team",
      "--hostname",
      "ghe.corp",
    ]);
    await access.pullRequestReviewers("ghe.corp/o/r", 7);
    expect(gh.calls).toHaveLength(3);

    for (const [request, number, message] of [
      [{}, 7, /Nobody/],
      [{ users: ["-bad"] }, 7, /Not a GitHub login/],
      [{ users: ["a b"] }, 7, /Not a GitHub login/],
      [{ teams: ["../x"] }, 7, /Not a team slug/],
      [{ users: ["ok"] }, 0, /Not a pull request number/],
    ] as const) {
      await expect(
        access.requestReviewers("github.com/o/r", number, request),
      ).rejects.toThrow(message);
    }
    expect(gh.calls).toHaveLength(3);
  });
});
