import { describe, expect, it } from "vitest";
import type { InboxItem } from "../src/contracts/inbox.js";
import type { GlobalConfig, Task } from "../src/contracts/model.js";
import type {
  PullRequestReviewersState,
  ReviewerAccess,
  ReviewerHistoryPullRequest,
  ReviewerRequest,
} from "../src/contracts/reviewers.js";
import { ReviewersRuntime } from "../src/manager/reviewers-runtime.js";

const provenance = { ruleId: "suggest-reviewers", eventId: "e1" };

const task = (overrides: Partial<Task> = {}): Task =>
  ({
    id: "t1",
    title: "Add ranking",
    repositoryId: "github.com/org/harbor",
    pr: { number: 12, role: "author" },
    ...overrides,
  }) as Task;

const openState = (
  overrides: Partial<PullRequestReviewersState> = {},
): PullRequestReviewersState => ({
  state: "OPEN",
  isDraft: false,
  author: "me",
  requestedUsers: [],
  requestedTeams: [],
  reviews: [],
  commenters: [],
  ...overrides,
});

class FakeAccess implements ReviewerAccess {
  state = openState();
  files = ["src/engines/rank.ts"];
  authorHistory: ReviewerHistoryPullRequest[] = [
    { number: 5, files: ["src/engines/rank.ts"], approvers: ["expert", "me"] },
    { number: 4, files: ["web/x.ts"], approvers: ["repoWide"] },
  ];
  repoHistory: ReviewerHistoryPullRequest[] = [];
  touching: ReviewerHistoryPullRequest[] = [
    {
      number: 3,
      author: "owner",
      files: ["src/engines/rank.ts"],
      approvers: [],
    },
  ];
  owners: string | undefined = "* @codeowner\n";
  fail = new Set<string>();
  calls: string[] = [];
  requests: Array<[string, number, ReviewerRequest]> = [];

  private maybeFail(name: string) {
    this.calls.push(name);
    if (this.fail.has(name)) throw new Error(`${name} failed`);
  }
  async changedFiles() {
    this.maybeFail("changedFiles");
    return this.files;
  }
  async pullRequestReviewers() {
    this.maybeFail("pullRequestReviewers");
    return this.state;
  }
  async mergedPullRequests(_repo: string, options: { author?: string }) {
    this.maybeFail(options.author ? "authorHistory" : "repoHistory");
    return options.author ? this.authorHistory : this.repoHistory;
  }
  async mergedPullRequestsTouching(_repo: string, paths: readonly string[]) {
    this.maybeFail("touching");
    this.calls.push(`touching:${paths.join(",")}`);
    return this.touching;
  }
  async codeOwners() {
    this.maybeFail("codeOwners");
    return this.owners;
  }
  async searchReviewRequests() {
    return [];
  }
  async requestReviewers(
    repo: string,
    number: number,
    request: ReviewerRequest,
  ) {
    this.requests.push([repo, number, request]);
  }
}

function setup(
  options: {
    access?: FakeAccess | null;
    settings?: Record<string, unknown>;
  } = {},
) {
  const access =
    options.access === undefined ? new FakeAccess() : options.access;
  const inbox: InboxItem[] = [];
  const runtime = new ReviewersRuntime({
    ...(access ? { access } : {}),
    config: async () =>
      ({
        sources: { github: { settings: options.settings ?? {} } },
      }) as unknown as GlobalConfig,
    listInbox: async () => inbox,
    addInboxItem: async (fields) => {
      const item = {
        ...fields,
        id: `i${inbox.length + 1}`,
        createdAt: "2026-06-01T00:00:00Z",
      } as InboxItem;
      inbox.push(item);
      return item;
    },
  });
  return { access, inbox, runtime };
}

describe("reviewer suggestions", () => {
  it("files one inbox item ranking who knows the files, with a Request button each and Dismiss", async () => {
    const { runtime, inbox, access } = setup();
    const result = await runtime.suggest(task(), { limit: 3 }, provenance);
    expect(result).toEqual({ outcome: "applied", detail: "i1" });
    expect(inbox).toHaveLength(1);
    const item = inbox[0] as InboxItem;
    expect(item).toMatchObject({
      kind: "rule",
      title: "Request review for Add ranking?",
      taskId: "t1",
      ruleId: "suggest-reviewers",
      eventId: "e1",
    });
    expect(item.body).toBe(
      [
        "Nobody is asked to review PR #12 yet. Who knows the changed files:",
        "",
        "- @expert: approved your recent PR touching `engines/rank.ts` (#5)",
        "- @owner: recently authored changes to `engines/rank.ts` (#3)",
        "- @codeowner: code owner of `engines/rank.ts`",
      ].join("\n"),
    );
    expect(item.buttons).toEqual([
      {
        id: "r0",
        label: "Request @expert",
        action: "requestReviewers",
        with: {
          repository: "github.com/org/harbor",
          pullRequest: 12,
          reviewers: ["expert"],
        },
      },
      expect.objectContaining({ id: "r1", label: "Request @owner" }),
      expect.objectContaining({ id: "r2", label: "Request @codeowner" }),
      { id: "dismiss", label: "Dismiss", action: "dismiss" },
    ]);
    expect(access?.calls).toContain("touching:src/engines");
    // Suggesting never writes to GitHub.
    expect(access?.requests).toEqual([]);
  });

  it("one suggestion per PR, even after it was dismissed; a new PR gets its own", async () => {
    const { runtime, inbox, access } = setup();
    await runtime.suggest(task(), {}, provenance);
    (inbox[0] as InboxItem).resolvedAt = "2026-06-01T01:00:00Z";
    const calls = access?.calls.length;
    expect(await runtime.suggest(task(), {}, provenance)).toMatchObject({
      outcome: "skipped",
      reason: "already asked",
    });
    // The dedupe runs before any GitHub lookup.
    expect(access?.calls.length).toBe(calls);
    expect(
      await runtime.suggest(
        task({ pr: { number: 13, role: "author" } } as Partial<Task>),
        {},
        provenance,
      ),
    ).toMatchObject({ outcome: "applied" });
  });

  it("skips non-author tasks, tasks without a PR, and missing access", async () => {
    const { runtime } = setup();
    expect(
      await runtime.suggest(
        task({ pr: { number: 12, role: "reviewer" } } as Partial<Task>),
        {},
        provenance,
      ),
    ).toMatchObject({ outcome: "skipped", reason: "not author" });
    expect(
      await runtime.suggest(task({ pr: undefined }), {}, provenance),
    ).toMatchObject({ outcome: "skipped", reason: "no PR" });
    expect(
      await setup({ access: null }).runtime.suggest(task(), {}, provenance),
    ).toMatchObject({ outcome: "skipped", reason: "not available" });
  });

  it("re-checks GitHub: skips drafts, closed PRs, requested reviewers and human reviews", async () => {
    const cases: Array<[Partial<PullRequestReviewersState>, string]> = [
      [{ isDraft: true }, "not open"],
      [{ state: "MERGED" }, "not open"],
      [{ requestedUsers: ["bob"] }, "has reviewers"],
      [{ requestedTeams: ["web"] }, "has reviewers"],
      [{ reviews: [{ login: "peer", state: "COMMENTED" }] }, "has reviewers"],
    ];
    for (const [state, reason] of cases) {
      const { runtime, access, inbox } = setup();
      (access as FakeAccess).state = openState(state);
      expect(await runtime.suggest(task(), {}, provenance)).toMatchObject({
        outcome: "skipped",
        reason,
      });
      expect(inbox).toEqual([]);
    }
  });

  it("bot and self reviews don't count as reviewed (built-in and configured bots)", async () => {
    const { runtime, access } = setup({
      settings: { reviewerBots: "linter" },
    });
    (access as FakeAccess).state = openState({
      reviews: [
        { login: "me", state: "COMMENTED" },
        { login: "copilot", state: "COMMENTED" },
        { login: "sonar[bot]", state: "COMMENTED" },
        { login: "Linter", state: "COMMENTED" },
      ],
    });
    expect(await runtime.suggest(task(), {}, provenance)).toMatchObject({
      outcome: "applied",
    });
  });

  it("applies the exclude and fallback settings", async () => {
    const { runtime, inbox } = setup({
      settings: { reviewerExclude: "@expert, owner" },
    });
    await runtime.suggest(task(), { limit: 5 }, provenance);
    expect((inbox[0] as InboxItem).buttons.map((b) => b.label)).toEqual([
      "Request @codeowner",
      "Request @repoWide",
      "Dismiss",
    ]);

    const empty = new FakeAccess();
    empty.authorHistory = [];
    empty.touching = [];
    empty.owners = undefined;
    const fallback = setup({
      access: empty,
      settings: { reviewerFallback: "lead" },
    });
    await fallback.runtime.suggest(task(), {}, provenance);
    expect((fallback.inbox[0] as InboxItem).body).toContain(
      "- @lead: no clear file owner in recent `harbor` history (your fallback reviewer)",
    );
  });

  it("partial lookup failures still rank; all failing, or nobody to suggest, files nothing", async () => {
    const partial = new FakeAccess();
    partial.fail = new Set(["codeOwners", "touching", "repoHistory"]);
    const one = setup({ access: partial });
    expect(await one.runtime.suggest(task(), {}, provenance)).toMatchObject({
      outcome: "applied",
    });

    const broken = new FakeAccess();
    broken.fail = new Set([
      "changedFiles",
      "authorHistory",
      "repoHistory",
      "codeOwners",
    ]);
    const two = setup({ access: broken });
    expect(await two.runtime.suggest(task(), {}, provenance)).toMatchObject({
      outcome: "skipped",
      reason: "github error",
    });
    expect(two.inbox).toEqual([]);

    const detail = new FakeAccess();
    detail.fail = new Set(["pullRequestReviewers"]);
    expect(
      await setup({ access: detail }).runtime.suggest(task(), {}, provenance),
    ).toMatchObject({ outcome: "skipped", reason: "github error" });

    const nobody = new FakeAccess();
    nobody.authorHistory = [];
    nobody.touching = [];
    nobody.owners = undefined;
    expect(
      await setup({ access: nobody }).runtime.suggest(task(), {}, provenance),
    ).toMatchObject({ outcome: "skipped", reason: "no candidates" });
  });

  it("request: validates the button input and asks GitHub once; returns who was asked", async () => {
    const { runtime, access } = setup();
    expect(
      await runtime.request({
        repository: "github.com/org/harbor",
        pullRequest: 12,
        reviewers: ["expert"],
        teams: ["web"],
      }),
    ).toEqual(["expert", "web"]);
    expect(access?.requests).toEqual([
      ["github.com/org/harbor", 12, { users: ["expert"], teams: ["web"] }],
    ]);
    for (const bad of [
      undefined,
      { pullRequest: 12, reviewers: ["x"] },
      { repository: "github.com/o/r", pullRequest: "x", reviewers: ["x"] },
      { repository: "github.com/o/r", pullRequest: 12 },
      { repository: "github.com/o/r", pullRequest: 12, reviewers: [""] },
    ]) {
      await expect(runtime.request(bad)).rejects.toThrow(/requestReviewers/);
    }
    await expect(
      setup({ access: null }).runtime.request({
        repository: "github.com/o/r",
        pullRequest: 1,
        reviewers: ["x"],
      }),
    ).rejects.toThrow(/needs GitHub access/);
    expect(access?.requests).toHaveLength(1);
  });
});
