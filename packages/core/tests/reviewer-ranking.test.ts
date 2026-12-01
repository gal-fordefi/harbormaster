import { describe, expect, it } from "vitest";
import type { ReviewerHistoryPullRequest } from "../src/contracts/reviewers.js";
import { parseCodeOwners } from "../src/engines/codeowners.js";
import {
  formatFileList,
  formatPullRequestRefs,
  historyPaths,
  meaningfulDirs,
  parseLoginList,
  REVIEWER_TIER,
  rankReviewers,
} from "../src/engines/reviewer-ranking.js";

const pr = (
  number: number,
  files: string[],
  approvers: string[],
  author = "someone",
): ReviewerHistoryPullRequest => ({ number, author, files, approvers });

const base = {
  repository: "github.com/org/harbor",
  author: "me",
  files: ["src/engines/rank.ts", "src/engines/util.ts", "README.md"],
};

const logins = (list: { login: string }[]) => list.map((c) => c.login);

describe("reviewer ranking helpers", () => {
  it("meaningfulDirs: 2-level dirs for deep paths, top dirs for anything nested", () => {
    const { subDirs, topDirs } = meaningfulDirs([
      "src/engines/a.ts",
      "docs/x.md",
      "README.md",
    ]);
    expect([...subDirs]).toEqual(["src/engines"]);
    expect([...topDirs].sort()).toEqual(["docs", "src"]);
  });

  it("historyPaths: busiest sub-dirs, then top dirs, then root files, capped", () => {
    expect(
      historyPaths([
        "a/x/1.ts",
        "b/y/1.ts",
        "b/y/2.ts",
        "docs/r.md",
        "README.md",
      ]),
    ).toEqual(["b/y", "a/x", "docs", "README.md"]);
    expect(historyPaths(["a/x/1.ts", "b/y/1.ts", "c/z/1.ts"], 2)).toEqual([
      "a/x",
      "b/y",
    ]);
  });

  it("formats file lists and PR refs like PR Ops", () => {
    expect(formatFileList(["src/a/b.ts"])).toBe("`a/b.ts`");
    expect(formatFileList(["x/a.ts", "y/b.ts"])).toBe("`x/a.ts` and `y/b.ts`");
    expect(formatFileList(["x/a.ts", "y/b.ts", "z/c.ts", "x/a.ts"])).toBe(
      "`x/a.ts`, `y/b.ts`, +1 more",
    );
    expect(formatFileList([])).toBe("");
    expect(formatPullRequestRefs([3, 12, 9, 12, 0])).toBe(" (#12, #9)");
    expect(formatPullRequestRefs([])).toBe("");
  });

  it("parseLoginList splits on commas and spaces and strips @", () => {
    expect(parseLoginList(" @a, b  c,,")).toEqual(["a", "b", "c"]);
    expect(parseLoginList(undefined)).toEqual([]);
  });
});

describe("rankReviewers", () => {
  it("someone already engaged on the PR ranks first, newest review first", () => {
    const ranked = rankReviewers({
      ...base,
      reviews: [
        { login: "older", state: "COMMENTED" },
        { login: "newer", state: "CHANGES_REQUESTED" },
        { login: "approver", state: "APPROVED" },
      ],
      commenters: ["chatty"],
      authorHistory: [pr(5, ["src/engines/rank.ts"], ["fileExpert"])],
      limit: 5,
    });
    expect(logins(ranked)).toEqual(["newer", "older", "chatty", "fileExpert"]);
    expect(ranked[0]).toMatchObject({
      tier: REVIEWER_TIER.engaged,
      reason: "already requested changes on this PR",
    });
    expect(ranked[2]?.reason).toBe("already commented on this PR");
  });

  it("author-history tiers: same files beat same sub-dirs beat same top dirs beat anywhere", () => {
    const ranked = rankReviewers({
      ...base,
      authorHistory: [
        pr(10, ["src/engines/rank.ts"], ["files"]),
        pr(11, ["src/engines/other.ts"], ["subs"]),
        pr(12, ["src/main/x.ts"], ["tops"]),
        pr(13, ["web/app.tsx"], ["anywhere"]),
      ],
      limit: 5,
    });
    expect(ranked.map((c) => [c.login, c.tier])).toEqual([
      ["files", REVIEWER_TIER.authorFiles],
      ["subs", REVIEWER_TIER.authorSubdirs],
      ["tops", REVIEWER_TIER.authorDirs],
      ["anywhere", REVIEWER_TIER.authorRepo],
    ]);
    expect(ranked[0]?.reason).toBe(
      "approved your recent PR touching `engines/rank.ts` (#10)",
    );
    expect(ranked[1]?.reason).toBe(
      "approved your recent PR in `src/engines/` (#11)",
    );
    expect(ranked[3]?.reason).toBe(
      "approved your recent PR in `harbor` (#13)",
    );
  });

  it("within a tier, more approvals rank higher, and each login appears once at its best tier", () => {
    const ranked = rankReviewers({
      ...base,
      authorHistory: [
        pr(20, ["src/engines/rank.ts"], ["two", "one"]),
        pr(21, ["src/engines/util.ts"], ["two"]),
        pr(22, ["web/x.ts"], ["one"]),
      ],
    });
    expect(logins(ranked)).toEqual(["two", "one"]);
    expect(ranked[0]).toMatchObject({
      tier: REVIEWER_TIER.authorFiles,
      score: 2,
      reason:
        "approved 2 of your recent PRs touching `engines/rank.ts` and `engines/util.ts` (#21, #20)",
    });
    expect(ranked[1]?.tier).toBe(REVIEWER_TIER.authorFiles);
  });

  it("repository owners: authorship weighs double, exact files outweigh directories", () => {
    const ranked = rankReviewers({
      ...base,
      repoHistory: [
        pr(30, ["src/engines/rank.ts"], ["reviewerA"], "authorA"),
        pr(31, ["src/engines/elsewhere.ts"], ["dirReviewer"], "dirAuthor"),
        pr(31, ["src/engines/elsewhere.ts"], ["dirReviewer"], "dirAuthor"),
        pr(32, ["unrelated/x.ts"], ["nobody"], "nobodyAuthor"),
      ],
      limit: 5,
    });
    expect(ranked.map((c) => [c.login, c.score])).toEqual([
      ["authorA", 8],
      // The duplicate #31 counts once; equal scores sort by login.
      ["dirAuthor", 4],
      ["reviewerA", 4],
      ["dirReviewer", 2],
    ]);
    expect(ranked.every((c) => c.tier === REVIEWER_TIER.owners)).toBe(true);
    expect(ranked[0]?.reason).toBe(
      "recently authored changes to `engines/rank.ts` (#30)",
    );
    expect(ranked[1]?.reason).toBe(
      "recently authored changes in `src/engines/` (#31)",
    );
    expect(ranked[2]?.reason).toBe(
      "recently reviewed changes to `engines/rank.ts` (#30)",
    );
  });

  it("someone who both authored and reviewed the files says so", () => {
    const [top] = rankReviewers({
      ...base,
      repoHistory: [
        pr(40, ["src/engines/rank.ts"], [], "both"),
        pr(41, ["src/engines/util.ts"], ["both"], "x"),
      ],
    });
    expect(top?.reason).toBe(
      "recently authored and reviewed changes to `engines/rank.ts` and `engines/util.ts` (#41, #40)",
    );
  });

  it("CODEOWNERS ranks below history but above the author's repo-wide approvers", () => {
    const ranked = rankReviewers({
      ...base,
      codeOwners: parseCodeOwners("src/engines/ @owner @org/team\n"),
      authorHistory: [pr(50, ["web/x.ts"], ["repoWide"])],
      limit: 5,
    });
    expect(ranked.map((c) => [c.login, c.tier])).toEqual([
      ["owner", REVIEWER_TIER.codeOwners],
      ["repoWide", REVIEWER_TIER.authorRepo],
    ]);
    expect(ranked[0]?.reason).toBe(
      "code owner of `engines/rank.ts` and `engines/util.ts`",
    );
  });

  it("never suggests the author, bots or excluded logins (case-insensitive)", () => {
    const ranked = rankReviewers({
      ...base,
      author: "Me",
      reviews: [
        { login: "me", state: "COMMENTED" },
        { login: "Dependabot", state: "COMMENTED" },
        { login: "ci-helper[bot]", state: "COMMENTED" },
      ],
      commenters: ["Claude", "LinterBot", "Boss"],
      authorHistory: [pr(60, ["src/engines/rank.ts"], ["boss", "fine"])],
      bots: ["linterbot"],
      exclude: ["BOSS"],
      limit: 5,
    });
    expect(logins(ranked)).toEqual(["fine"]);
  });

  it("the fallback is used only when nothing ranks, and is filtered too", () => {
    expect(
      rankReviewers({ ...base, fallback: ["me", "lead", "lead", "backup"] }),
    ).toEqual([
      {
        login: "lead",
        tier: REVIEWER_TIER.fallback,
        score: -0,
        reason:
          "no clear file owner in recent `harbor` history (your fallback reviewer)",
      },
      expect.objectContaining({ login: "backup", score: -1 }),
    ]);
    expect(
      logins(
        rankReviewers({
          ...base,
          authorHistory: [pr(70, ["x/y.ts"], ["someone"])],
          fallback: ["lead"],
        }),
      ),
    ).toEqual(["someone"]);
  });

  it("limit defaults to 3 and is clamped to 1..5", () => {
    const authorHistory = ["a", "b", "c", "d", "e", "f"].map((login, i) =>
      pr(100 + i, ["src/engines/rank.ts"], [login]),
    );
    expect(rankReviewers({ ...base, authorHistory })).toHaveLength(3);
    expect(rankReviewers({ ...base, authorHistory, limit: 99 })).toHaveLength(
      5,
    );
    expect(rankReviewers({ ...base, authorHistory, limit: 0 })).toHaveLength(
      1,
    );
    expect(logins(rankReviewers({ ...base, authorHistory, limit: 2 }))).toEqual(
      ["a", "b"],
    );
  });

  it("no files, no history: nothing to suggest", () => {
    expect(rankReviewers({ ...base, files: [] })).toEqual([]);
  });
});
