// Reviewer suggestions end to end through createCore: a real temp repo and
// worktree, a fake PullRequestAccess reporting an open PR nobody is asked to
// review, and a fake ReviewerAccess. The shipped `suggest-reviewers`
// automation files one inbox item; only clicking "Request @x" writes.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CommitLogEntry,
  PullRequestAccess,
  PullRequestStatus,
  VersionAccess,
} from "../src/contracts/github.js";
import type {
  PullRequestReviewersState,
  ReviewerAccess,
  ReviewerRequest,
} from "../src/contracts/reviewers.js";
import { createCore } from "../src/index.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout.trim();
}

class OpenPullRequest implements PullRequestAccess {
  status: PullRequestStatus = {
    number: 42,
    url: "https://github.com/acme/api/pull/42",
    state: "OPEN",
    isDraft: false,
    reviewRequested: false,
    reviewSubmitted: false,
    humanReviewSubmitted: false,
    headRefOid: "head1",
    author: "me",
    viewerIsAuthor: true,
  };
  async statusFor() {
    return this.status;
  }
  async ensureOpen(): Promise<PullRequestStatus> {
    throw new Error("not used here");
  }
  async squashMerge(): Promise<PullRequestStatus> {
    throw new Error("not used here");
  }
  async containsCommit(): Promise<boolean> {
    return true;
  }
  async commitLog(): Promise<CommitLogEntry[]> {
    return [];
  }
}

class FakeReviewers implements ReviewerAccess {
  state: PullRequestReviewersState = {
    state: "OPEN",
    isDraft: false,
    author: "me",
    requestedUsers: [],
    requestedTeams: [],
    reviews: [],
    commenters: [],
  };
  requests: Array<[string, number, ReviewerRequest]> = [];
  async changedFiles() {
    return ["src/api/handler.ts"];
  }
  async pullRequestReviewers() {
    return this.state;
  }
  async mergedPullRequests(_repo: string, options: { author?: string }) {
    return options.author
      ? [{ number: 7, files: ["src/api/handler.ts"], approvers: ["expert"] }]
      : [];
  }
  async mergedPullRequestsTouching() {
    return [];
  }
  async codeOwners() {
    return "* @owner\n";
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

class NoVersions implements VersionAccess {
  async fetchText(url: string): Promise<string> {
    throw new Error(`no fake document for ${url}`);
  }
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-reviewers-")),
  );
  roots.push(root);
  const stateDir = join(root, "state");
  const codeRoot = join(root, "Code");
  await mkdir(stateDir, { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  const bare = join(root, "upstream.git");
  await git(["init", "-q", "--bare", "-b", "main", bare]);
  const checkout = join(codeRoot, "repo");
  await git(["clone", "-q", bare, checkout]);
  await git(
    [
      "-c",
      "user.name=Harbormaster Test",
      "-c",
      "user.email=harbormaster-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "init",
    ],
    checkout,
  );
  await git(["push", "-q", "origin", "main"], checkout);
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({ automation: true, codeRoot, branchPrefix: "" }),
  );
  const pullRequests = new OpenPullRequest();
  const reviewers = new FakeReviewers();
  const core = createCore({
    stateDir,
    pullRequests: {
      status: () => pullRequests.statusFor(),
      ensureOpen: () => pullRequests.ensureOpen(),
      squashMerge: () => pullRequests.squashMerge(),
      containsCommit: () => pullRequests.containsCommit(),
      commitLog: () => pullRequests.commitLog(),
    },
    reviewers,
    versions: new NoVersions(),
  });
  const [repo] = await core.commands.listRepositories();
  if (!repo) throw new Error("fixture repo not discovered");
  const task = await core.commands.createTask({
    title: "Handler fix",
    initialPrompt: "do it",
    repositoryId: repo.id,
    start: true,
  });
  return { core, task, repo, reviewers };
}

describe("reviewer suggestions through createCore", () => {
  it("files one suggestion for an open author PR; clicking Request asks GitHub once", async () => {
    const { core, task, repo, reviewers } = await fixture();

    await core.commands.refresh();
    const items = (await core.commands.listInbox()).filter((item) =>
      item.buttons.some((button) => button.action === "requestReviewers"),
    );
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item).toMatchObject({
      taskId: task.id,
      ruleId: "suggest-reviewers",
      title: "Request review for Handler fix?",
    });
    expect(item?.buttons.map((button) => button.label)).toEqual([
      "Request @expert",
      "Request @owner",
      "Dismiss",
    ]);
    expect(reviewers.requests).toEqual([]);

    const result = await core.commands.resolveInboxItem(item?.id as string, {
      buttonId: "r0",
    });
    expect(result.requestedReviewers).toEqual(["expert"]);
    expect(result.item.resolvedAt).toBeDefined();
    expect(reviewers.requests).toEqual([[repo.id, 42, { users: ["expert"] }]]);

    // Later refreshes never suggest again for this PR.
    await core.commands.refresh();
    expect(
      (await core.commands.listInbox({ includeResolved: true })).filter(
        (entry) => entry.ruleId === "suggest-reviewers",
      ),
    ).toHaveLength(1);
  });
});
