// Integration tests: CoreManager.moveTask (stage behaviors)/toDone/refresh wired to real git
// repository/worktree access (createCore()'s actual wiring) against real
// temp git repos — same fixture pattern as tests/task-workspace-manager.test.ts
// — with a fake PullRequestAccess/VersionAccess injected via CoreOptions so
// GitHub/HTTP are never actually touched (HARD CONSTRAINT: no real gh/network
// calls). `git push` targets the fixture's own bare repo over the filesystem,
// never a real remote.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  CommitLogEntry,
  PullRequestAccess,
  PullRequestStatus,
  VersionAccess,
} from "../src/contracts/github.js";
import type { Clock, GlobalConfig } from "../src/contracts/index.js";
import { type Core, createCore, isToDoneConfirmation } from "../src/index.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout.trim();
}

async function gitCommit(cwd: string, message: string): Promise<void> {
  await git(
    [
      "-c",
      "user.name=Harbormaster Test",
      "-c",
      "user.email=harbormaster-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      message,
    ],
    cwd,
  );
}

let gitAvailable = true;
beforeAll(async () => {
  try {
    await git(["--version"]);
  } catch {
    gitAvailable = false;
  }
});

class FixedClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return this.current;
  }
}

let counter = 0;
const sequentialIds = {
  next: () => `id-${(++counter).toString().padStart(8, "0")}`,
};

/** Injectable fake: records calls, never shells out to `gh`. */
class FakePullRequestAccess implements PullRequestAccess {
  statusByBranch = new Map<string, PullRequestStatus | undefined>();
  statusErrorByBranch = new Map<string, Error>();
  ensureOpenCalls: Array<{
    repositoryId: string;
    branch: string;
    worktreePath: string;
    title: string;
    body: string;
    baseBranch: string;
  }> = [];
  ensureOpenResult: PullRequestStatus | undefined;
  ensureOpenError: Error | undefined;
  containsCommitResult: (
    ancestorOid: string,
    descendantOid: string,
  ) => boolean = () => true;

  async status(
    _repositoryId: string,
    branch: string,
  ): Promise<PullRequestStatus | undefined> {
    const error = this.statusErrorByBranch.get(branch);
    if (error) throw error;
    return this.statusByBranch.get(branch);
  }

  async ensureOpen(
    repositoryId: string,
    branch: string,
    worktreePath: string,
    title: string,
    body: string,
    baseBranch: string,
  ): Promise<PullRequestStatus> {
    this.ensureOpenCalls.push({
      repositoryId,
      branch,
      worktreePath,
      title,
      body,
      baseBranch,
    });
    if (this.ensureOpenError) throw this.ensureOpenError;
    if (!this.ensureOpenResult)
      throw new Error("ensureOpenResult not configured");
    return this.ensureOpenResult;
  }

  async containsCommit(
    _repositoryId: string,
    ancestorOid: string,
    descendantOid: string,
  ): Promise<boolean> {
    return this.containsCommitResult(ancestorOid, descendantOid);
  }

  squashMergeCalls: Array<{
    repositoryId: string;
    pullRequestNumber: number;
    branch: string;
  }> = [];
  squashMergeError: Error | undefined;

  async squashMerge(
    repositoryId: string,
    pullRequestNumber: number,
    branch: string,
  ): Promise<PullRequestStatus> {
    this.squashMergeCalls.push({ repositoryId, pullRequestNumber, branch });
    if (this.squashMergeError) throw this.squashMergeError;
    const merged = pr({
      number: pullRequestNumber,
      state: "MERGED",
      mergeCommit: {
        oid: "abcdef1234567",
        targetBranch: "main",
        url: "https://github.example/acme/harbor-repo/commit/abcdef1234567",
      },
    });
    this.statusByBranch.set(branch, merged);
    return merged;
  }

  async commitLog(): Promise<CommitLogEntry[]> {
    return [];
  }
}

class FakeVersionAccess implements VersionAccess {
  documents = new Map<string, string>();
  async fetchText(url: string): Promise<string> {
    const doc = this.documents.get(url);
    if (doc === undefined) throw new Error(`no fake document for ${url}`);
    return doc;
  }
}

function pr(overrides: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    number: 7,
    url: "https://github.example/acme/harbor-repo/pull/7",
    state: "OPEN",
    isDraft: false,
    reviewRequested: false,
    reviewSubmitted: false,
    checkedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

interface Fixture {
  stateDir: string;
  codeRoot: string;
  checkout: string;
  core: Core;
  pullRequests: FakePullRequestAccess;
  versions: FakeVersionAccess;
}

async function fixture(): Promise<Fixture> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-github-mgr-")),
  );
  roots.push(root);

  const stateDir = join(root, "state");
  const codeRoot = join(root, "Code");
  await mkdir(codeRoot, { recursive: true });

  const bare = join(root, "upstream.git");
  await git(["init", "--bare", "-b", "main", bare]);

  const checkout = join(codeRoot, "harbor-repo");
  await git(["clone", bare, checkout]);
  await writeFile(join(checkout, "README.md"), "fixture\n");
  await git(["add", "."], checkout);
  await gitCommit(checkout, "initial commit");
  await git(["push", "origin", "main"], checkout);
  // Deliberately left pointing at the local bare repo (not a GitHub URL):
  // the review kind's push verb needs a remote it can actually reach, and the
  // fake PullRequestAccess never shells out to `gh`, so no real GitHub
  // identity is needed for these tests.

  await mkdir(stateDir, { recursive: true });
  // No `movers` key: the built-in default order (an explicit [] disables).
  const config: GlobalConfig = {
    automation: true,
    codeRoot,
    branchPrefix: "",
  };
  await writeFile(join(stateDir, "config.json"), JSON.stringify(config));

  counter = 0;
  const pullRequests = new FakePullRequestAccess();
  const versions = new FakeVersionAccess();
  const core = createCore({
    stateDir,
    clock: new FixedClock(new Date("2026-01-01T00:00:00.000Z")),
    ids: sequentialIds,
    pullRequests,
    versions,
  });

  return { stateDir, codeRoot, checkout, core, pullRequests, versions };
}

async function writeConfig(
  f: Fixture,
  patch: Partial<GlobalConfig>,
): Promise<void> {
  await writeFile(
    join(f.stateDir, "config.json"),
    JSON.stringify({
      automation: true,
      codeRoot: f.codeRoot,
      branchPrefix: "",
      ...patch,
    }),
  );
}

describe.skipIf(!gitAvailable)(
  "CoreManager moveTask: review behavior (In review)",
  () => {
    it("pushes the branch, opens a PR, stores task.pr, and moves the task to In review", async () => {
      const f = await fixture();
      const [repo] = await f.core.commands.listRepositories();
      if (!repo) throw new Error("fixture repo not discovered");
      const task = await f.core.commands.createTask({
        title: "Add widget",
        initialPrompt: "do it",
        repositoryId: repo.id,
        start: true,
      });
      await f.core.commands.moveTask(task.id, "in-progress");

      f.pullRequests.ensureOpenResult = pr({ reviewRequested: false });

      const result = await f.core.commands.moveTask(task.id, "in-review");

      expect(result).toMatchObject({ phase: "waiting", stage: "in-review" });
      expect(result.environment).toBeUndefined();
      expect(result.pr).toMatchObject({ number: 7, state: "open" });
      expect(f.pullRequests.ensureOpenCalls).toHaveLength(1);
      expect(f.pullRequests.ensureOpenCalls[0]).toMatchObject({
        repositoryId: repo.id,
        branch: task.branch,
        title: task.title,
        baseBranch: "main",
      });
      expect(f.pullRequests.squashMergeCalls).toEqual([]);

      // The branch really was pushed to the fixture's own remote.
      const remoteBranches = await git(["branch", "-r"], f.checkout);
      expect(remoteBranches).toContain(`origin/${task.branch}`);
    });

    it("leaves the task unmoved when ensureOpen fails (the branch push already happened, but no state is corrupted)", async () => {
      const f = await fixture();
      const [repo] = await f.core.commands.listRepositories();
      if (!repo) throw new Error("fixture repo not discovered");
      const task = await f.core.commands.createTask({
        title: "Add widget",
        initialPrompt: "do it",
        repositoryId: repo.id,
        start: true,
      });
      await f.core.commands.moveTask(task.id, "in-progress");

      f.pullRequests.ensureOpenError = new Error("gh: network unreachable");

      await expect(
        f.core.commands.moveTask(task.id, "in-review"),
      ).rejects.toThrow("network unreachable");

      const reloaded = await f.core.commands.getTask(task.id);
      expect(reloaded?.phase).toBe("in-progress");
      expect(reloaded?.pr).toBeUndefined();
    });

    it("rejects a repository-backed backlog task (no branch yet) and unknown stages, leaving the task unmoved", async () => {
      const f = await fixture();
      const [repo] = await f.core.commands.listRepositories();
      if (!repo) throw new Error("fixture repo not discovered");
      const parked = await f.core.commands.createTask({
        title: "Parked",
        initialPrompt: "",
        repositoryId: repo.id,
      });
      // backlog -> waiting is not an allowed transition at all.
      await expect(
        f.core.commands.moveTask(parked.id, "in-review"),
      ).rejects.toThrow(/Cannot move a task from "backlog"/);
      const started = await f.core.commands.moveTask(parked.id, "in-progress");
      await expect(
        f.core.commands.moveTask(started.id, "carrier-pigeon"),
      ).rejects.toThrow('No stage "carrier-pigeon" in type "development"');
      expect((await f.core.commands.getTask(started.id))?.phase).toBe(
        "in-progress",
      );
    });
  },
);

describe.skipIf(!gitAvailable)(
  "CoreManager moveTask: slack behavior (Waiting on reply)",
  () => {
    it("stores the trimmed permalink without any external call; a blank permalink is omitted", async () => {
      const f = await fixture();
      const task = await f.core.commands.createTask({
        title: "Ask in Slack",
        initialPrompt: "",
        start: true,
      });
      const withLink = await f.core.commands.moveTask(
        task.id,
        "waiting-on-reply",
        {
          inputs: { permalink: "  https://acme.slack.com/archives/C1/p2  " },
        },
      );
      expect(withLink).toMatchObject({
        phase: "waiting",
        stage: "waiting-on-reply",
        stageInputs: { permalink: "https://acme.slack.com/archives/C1/p2" },
      });

      const other = await f.core.commands.createTask({
        title: "Ask again",
        initialPrompt: "",
        start: true,
      });
      const blank = await f.core.commands.moveTask(
        other.id,
        "waiting-on-reply",
        {
          inputs: { permalink: "   ", unrelated: "ignored" },
        },
      );
      expect(blank.stage).toBe("waiting-on-reply");
      expect(blank.stageInputs).toBeUndefined();
      expect(f.pullRequests.ensureOpenCalls).toEqual([]);
      expect(f.pullRequests.squashMergeCalls).toEqual([]);
    });
  },
);

describe.skipIf(!gitAvailable)(
  "CoreManager moveTask: deploy behavior (Deploying)",
  () => {
    async function reviewedTask(f: Fixture) {
      const [repo] = await f.core.commands.listRepositories();
      if (!repo) throw new Error("fixture repo not discovered");
      const task = await f.core.commands.createTask({
        title: "Ship widget",
        initialPrompt: "do it",
        repositoryId: repo.id,
        start: true,
      });
      f.pullRequests.ensureOpenResult = pr();
      await f.core.commands.moveTask(task.id, "in-review");
      f.pullRequests.statusByBranch.set(task.branch!, pr());
      return { repo, task };
    }

    it("squash-merges a still-open PR, then waits at the stage-less production wait when the repository has no pipeline", async () => {
      const f = await fixture();
      const { repo, task } = await reviewedTask(f);

      const result = await f.core.commands.moveTask(task.id, "deploying");

      expect(f.pullRequests.squashMergeCalls).toEqual([
        { repositoryId: repo.id, pullRequestNumber: 7, branch: task.branch },
      ]);
      expect(result).toMatchObject({ phase: "waiting", stage: "deploying" });
      expect(result.environment).toEqual({
        id: "__production",
        label: "Production deploy",
      });
      expect(result.pr).toMatchObject({
        number: 7,
        state: "merged",
        mergeCommit: { oid: "abcdef1234567", targetBranch: "main" },
      });
    });

    it("enters the first configured deploy environment (read from `environments`)", async () => {
      const f = await fixture();
      const { repo, task } = await reviewedTask(f);
      await writeConfig(f, {
        repositories: {
          [repo.id]: {
            deployment: {
              environments: [
                { id: "pre", label: "Preprod deploy" },
                { id: "prod", label: "Production" },
              ],
            },
          },
        },
      });

      const result = await f.core.commands.moveTask(task.id, "deploying");

      expect(f.pullRequests.squashMergeCalls).toHaveLength(1);
      expect(result.environment).toEqual({
        id: "pre",
        label: "Preprod deploy",
      });
      // The next refresh keeps it there (the automations consume it as data).
      await f.core.commands.refresh();
      expect(
        (await f.core.commands.getTask(task.id))?.environment,
      ).toMatchObject({ id: "pre" });
    });

    it("never merges an already-merged PR; it just enters the pipeline", async () => {
      const f = await fixture();
      const { task } = await reviewedTask(f);
      f.pullRequests.statusByBranch.set(
        task.branch!,
        pr({
          state: "MERGED",
          mergeCommit: { oid: "fedcba7654321", targetBranch: "main", url: "u" },
        }),
      );

      const result = await f.core.commands.moveTask(task.id, "deploying");

      expect(f.pullRequests.squashMergeCalls).toEqual([]);
      expect(result.environment).toMatchObject({ id: "__production" });
      expect(result.pr).toMatchObject({ state: "merged" });
    });

    it("rejects without a PR, or when the merge fails, leaving the task unmoved", async () => {
      const f = await fixture();
      const [repo] = await f.core.commands.listRepositories();
      if (!repo) throw new Error("fixture repo not discovered");
      const task = await f.core.commands.createTask({
        title: "No PR",
        initialPrompt: "",
        repositoryId: repo.id,
        start: true,
      });
      await expect(
        f.core.commands.moveTask(task.id, "deploying"),
      ).rejects.toThrow("Task has no pull request to merge");
      expect((await f.core.commands.getTask(task.id))?.phase).toBe(
        "in-progress",
      );

      const reviewed = await reviewedTask(f);
      f.pullRequests.squashMergeError = new Error("gh: merge conflict");
      await expect(
        f.core.commands.moveTask(reviewed.task.id, "deploying"),
      ).rejects.toThrow("merge conflict");
      const reloaded = await f.core.commands.getTask(reviewed.task.id);
      expect(reloaded).toMatchObject({ phase: "waiting", stage: "in-review" });
      expect(reloaded?.pr?.state).toBe("open");
    });

    it("refuses to re-enter the pipeline from a deployment wait (it would reset to stage 1)", async () => {
      const f = await fixture();
      const { task } = await reviewedTask(f);
      await f.core.commands.moveTask(task.id, "deploying");
      await expect(
        f.core.commands.moveTask(task.id, "deploying"),
      ).rejects.toThrow("already deploying");
      await expect(
        f.core.commands.moveTask(task.id, "in-review"),
      ).rejects.toThrow("already merged");
    });
  },
);

describe.skipIf(!gitAvailable)("CoreManager listStageOptions", () => {
  it("lists a Development task's stages in order, with the next available stage suggested and its own stage marked current", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Ship",
      initialPrompt: "",
      repositoryId: repo.id,
      start: true,
    });
    const options = await f.core.commands.listStageOptions(task.id);
    expect(options.map((option) => option.stageId)).toEqual([
      "backlog",
      "in-progress",
      "in-review",
      "waiting-on-reply",
      "approved",
      "deploying",
      "done",
    ]);
    expect(options.find((option) => option.suggested)?.stageId).toBe(
      "in-review",
    );
    expect(options.find((option) => option.current)?.stageId).toBe(
      "in-progress",
    );
    expect(
      options.find((option) => option.stageId === "waiting-on-reply")?.fields,
    ).toEqual([expect.objectContaining({ id: "permalink", optional: true })]);
    // Done is its own verb (`toDone`), never a `moveTask` target.
    expect(options.find((option) => option.stageId === "done")).toMatchObject({
      available: false,
    });
    expect(
      options.find((option) => option.stageId === "backlog"),
    ).toMatchObject({ available: true });
  });

  it("resolves availability and the side-effect notice for a task", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const scratch = await f.core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
      start: true,
    });
    // A scratch task is a Chat: no review or deploy stage to offer.
    const scratchOptions = await f.core.commands.listStageOptions(scratch.id);
    expect(scratchOptions.map((option) => option.stageId)).toEqual([
      "backlog",
      "in-progress",
      "waiting-on-reply",
      "done",
    ]);

    const task = await f.core.commands.createTask({
      title: "Ship",
      initialPrompt: "",
      repositoryId: repo.id,
      start: true,
    });
    f.pullRequests.ensureOpenResult = pr({ number: 12 });
    await f.core.commands.moveTask(task.id, "in-review");
    await writeConfig(f, {
      repositories: {
        [repo.id]: {
          deployment: { stages: [{ id: "pre", label: "Preprod deploy" }] },
        },
      },
    });
    const options = await f.core.commands.listStageOptions(task.id);
    const byId = Object.fromEntries(
      options.map((option) => [option.stageId, option]),
    );
    expect(byId["in-review"]).toMatchObject({ current: true, available: true });
    expect(byId["in-review"]?.notice).toContain(`Pushes ${task.branch}`);
    // Config read through the legacy `stages` key still names the environment.
    expect(byId.deploying).toMatchObject({
      available: true,
      notice:
        "Squash-merges PR #12 and enters the deployment pipeline (first environment: Preprod deploy)",
    });
    // The task waits in review: In progress is the way back.
    expect(byId["in-progress"]).toMatchObject({ available: true });
  });

  it("marks stages unreachable from the backlog (Start goes to In progress) and offers Start as the suggestion", async () => {
    const f = await fixture();
    const parked = await f.core.commands.createTask({
      title: "Later",
      initialPrompt: "",
    });
    const options = await f.core.commands.listStageOptions(parked.id);
    expect(options.find((option) => option.suggested)?.stageId).toBe(
      "in-progress",
    );
    expect(
      options.find((option) => option.stageId === "waiting-on-reply"),
    ).toMatchObject({ available: false });
  });
});

describe.skipIf(!gitAvailable)("CoreManager toDone", () => {
  it("asks once with the lines computed up front; cancel leaves everything, confirming removes the worktree and -D's the unmerged branch", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    const worktree = (await f.core.commands.getTaskWorkspace(task.id))!
      .worktreePath!;
    // A commit only on the task branch: `git branch -d` would refuse it.
    await writeFile(join(worktree, "feature.txt"), "feature\n");
    await git(["add", "."], worktree);
    await gitCommit(worktree, "feature work");

    const question = await f.core.commands.toDone(task.id);

    expect(question).toEqual({
      requiresConfirmation: "done",
      detail: "Add widget",
      lines: [
        `The worktree ${worktree} will be removed.`,
        `Branch ${task.branch} is not merged; the local branch will be deleted.`,
      ],
    });
    // Not moved, nothing removed (a cancelled dialog = this state).
    expect((await f.core.commands.getTask(task.id))?.phase).toBe("in-progress");
    expect(
      (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
    ).toBe(worktree);
    expect(await git(["branch", "--list", task.branch!], f.checkout)).toContain(
      task.branch!,
    );

    const result = await f.core.commands.toDone(task.id, {
      force: { confirmed: true },
    });

    expect(isToDoneConfirmation(result)).toBe(false);
    expect(result).toMatchObject({
      task: {
        phase: "done",
        stage: "done",
        outcome: "completed",
        cleanup: { mode: "forced", attempts: 1, deleteBranch: true },
      },
    });
    expect(result).not.toHaveProperty("warning");
    if (isToDoneConfirmation(result)) throw new Error("unreachable");
    expect(result.task.cleanup?.completedAt).toBeDefined();
    expect(result.task.cleanup?.lastError).toBeUndefined();
    // The binding is parked (worktree cleared), not deleted: its session
    // identity survives for a later reopen.
    const parked = await f.core.commands.getTaskWorkspace(task.id);
    expect(parked).toBeDefined();
    expect(parked?.worktreePath).toBeUndefined();
    expect(
      await git(["worktree", "list", "--porcelain"], f.checkout),
    ).not.toContain(task.branch!);
    expect(await git(["branch", "--list", task.branch!], f.checkout)).toBe("");
  });

  it("lists uncommitted changes in the one question and force-removes a dirty worktree once confirmed", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    const worktree = (await f.core.commands.getTaskWorkspace(task.id))!
      .worktreePath!;
    await writeFile(join(worktree, "scratch.txt"), "dirty\n");
    await writeFile(join(worktree, "other.txt"), "dirty\n");

    expect(await f.core.commands.toDone(task.id)).toMatchObject({
      requiresConfirmation: "done",
      lines: [
        `The worktree ${worktree} will be removed.`,
        "2 uncommitted changes will be discarded.",
        `Branch ${task.branch} is not merged; the local branch will be deleted.`,
      ],
    });
    // Untouched after the question.
    expect((await f.core.commands.getTask(task.id))?.phase).toBe("in-progress");
    expect(await git(["status", "--porcelain"], worktree)).toContain(
      "scratch.txt",
    );

    const result = await f.core.commands.toDone(task.id, {
      force: { confirmed: true },
    });

    expect(result).toMatchObject({ task: { phase: "done" } });
    expect(result).not.toHaveProperty("warning");
    expect(
      (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
    ).toBeUndefined();
    expect(
      await git(["worktree", "list", "--porcelain"], f.checkout),
    ).not.toContain(task.branch!);
  });

  it("says the live pane will be closed; once confirmed (the app closed the pane) it removes the worktree, never warning", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    const worktree = (await f.core.commands.getTaskWorkspace(task.id))!
      .worktreePath!;

    const question = await f.core.commands.toDone(task.id, {
      protectedPaths: [worktree],
    });
    expect(question).toMatchObject({
      requiresConfirmation: "done",
      closesPane: true,
    });
    expect(isToDoneConfirmation(question) && question.lines).toContain(
      "Its terminal pane will be closed.",
    );

    const result = await f.core.commands.toDone(task.id, {
      force: { confirmed: true },
      protectedPaths: [],
    });
    expect(result).toMatchObject({ task: { phase: "done" } });
    expect(result).not.toHaveProperty("warning");
    expect(
      (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
    ).toBeUndefined();
  });

  it("a worktree still live after the confirm lands Done without a warning and is cleaned by the sweep once the pane is gone", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    const worktree = (await f.core.commands.getTaskWorkspace(task.id))!
      .worktreePath!;
    await writeFile(join(worktree, "scratch.txt"), "dirty\n");

    const result = await f.core.commands.toDone(task.id, {
      force: { confirmed: true },
      protectedPaths: [worktree],
    });
    expect(result).toMatchObject({
      task: { phase: "done", cleanup: { mode: "forced", attempts: 0 } },
    });
    expect(result).not.toHaveProperty("warning");
    expect(
      (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
    ).toBe(worktree);

    // Still live: skipped silently, nothing counted.
    expect(
      (await f.core.commands.refresh({ protectedPaths: [worktree] })).warnings,
    ).toEqual([]);
    expect((await f.core.commands.getTask(task.id))?.cleanup?.attempts).toBe(0);

    // Pane gone: the sweep force-removes the dirty worktree, silently.
    expect((await f.core.commands.refresh()).warnings).toEqual([]);
    expect(
      (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
    ).toBeUndefined();
    expect(
      (await f.core.commands.getTask(task.id))?.cleanup?.completedAt,
    ).toBeDefined();
  });

  it("force-deletes (-D) a merged branch even though a squash merge left it unmerged locally (no unmerged line)", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    await f.core.commands.moveTask(task.id, "in-progress");
    const binding = await f.core.commands.getTaskWorkspace(task.id);
    // A commit unique to the task branch, never merged into local main —
    // GitHub says merged (remotely), but the safe local delete must refuse.
    await writeFile(join(binding!.worktreePath!, "feature.txt"), "feature\n");
    await git(["add", "."], binding!.worktreePath);
    await gitCommit(binding!.worktreePath!, "feature work");

    f.pullRequests.statusByBranch.set(task.branch!, pr({ state: "MERGED" }));
    await f.core.commands.refresh();

    expect(await f.core.commands.toDone(task.id)).toMatchObject({
      requiresConfirmation: "done",
      lines: [`The worktree ${binding!.worktreePath} will be removed.`],
    });
    const result = await f.core.commands.toDone(task.id, {
      force: { confirmed: true },
    });

    if (isToDoneConfirmation(result)) throw new Error("unexpected question");
    expect(result.task.phase).toBe("done");
    expect(result.warning).toBeUndefined();
    // The worktree itself was removed cleanly (it had no uncommitted changes).
    expect(
      (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
    ).toBeUndefined();
    // `git branch -d` would refuse (the commit never reached local main);
    // a merged PR is proof enough, so the branch is gone.
    expect(await git(["branch", "--list", task.branch!], f.checkout)).toBe("");
  });
});

describe.skipIf(!gitAvailable)("CoreManager refresh", () => {
  it("updates task.pr and moves In progress tasks into In review on a requested review", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    await f.core.commands.moveTask(task.id, "in-progress");
    f.pullRequests.statusByBranch.set(
      task.branch!,
      pr({ reviewRequested: true }),
    );

    const { warnings } = await f.core.commands.refresh();

    expect(warnings).toEqual([]);
    const reloaded = await f.core.commands.getTask(task.id);
    expect(reloaded).toMatchObject({ phase: "waiting", stage: "in-review" });
    expect(reloaded?.pr).toMatchObject({ number: 7, reviewRequested: true });
  });

  it("updates task.pr but never moves anything when automation is off", async () => {
    const f = await fixture();
    await writeConfig(f, { automation: false });
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    await f.core.commands.moveTask(task.id, "in-progress");
    f.pullRequests.statusByBranch.set(
      task.branch!,
      pr({ reviewRequested: true }),
    );

    await f.core.commands.refresh();

    const reloaded = await f.core.commands.getTask(task.id);
    expect(reloaded?.phase).toBe("in-progress");
    expect(reloaded?.pr).toMatchObject({ reviewRequested: true });
  });

  it("isolates a per-task error: one task's PR-status failure never blocks another task's move", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const broken = await f.core.commands.createTask({
      title: "Broken",
      initialPrompt: "x",
      repositoryId: repo.id,
      start: true,
    });
    await f.core.commands.moveTask(broken.id, "in-progress");
    const healthy = await f.core.commands.createTask({
      title: "Healthy",
      initialPrompt: "y",
      repositoryId: repo.id,
      start: true,
      branch: "healthy-branch",
    });
    await f.core.commands.moveTask(healthy.id, "in-progress");

    f.pullRequests.statusErrorByBranch.set(
      broken.branch!,
      new Error("gh: rate limited"),
    );
    f.pullRequests.statusByBranch.set(
      healthy.branch!,
      pr({ reviewRequested: true }),
    );

    const { warnings } = await f.core.commands.refresh();

    expect(warnings).toEqual([expect.stringContaining("rate limited")]);
    const reloadedBroken = await f.core.commands.getTask(broken.id);
    expect(reloadedBroken?.phase).toBe("in-progress");
    expect(reloadedBroken?.pr).toBeUndefined();
    const reloadedHealthy = await f.core.commands.getTask(healthy.id);
    expect(reloadedHealthy?.phase).toBe("waiting");
  });

  it("keeps the PR's target-env tag on task.pr; the task's override wins until cleared, then target none lands it", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    const task = await f.core.commands.createTask({
      title: "Docs tweak",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    await f.core.commands.moveTask(task.id, "in-progress");
    const body = "Typo fix\n\ntarget-env: none";
    f.pullRequests.statusByBranch.set(task.branch!, pr({ body }));
    await f.core.commands.refresh();
    expect((await f.core.commands.getTask(task.id))?.pr).toMatchObject({
      targetEnvironment: "none",
    });

    const overridden = await f.core.commands.setTaskTargetEnvironment(
      task.id,
      "prod",
    );
    expect(overridden.targetEnvironment).toBe("production");
    f.pullRequests.statusByBranch.set(
      task.branch!,
      pr({
        body,
        state: "MERGED",
        mergeCommit: { oid: "abc1234", targetBranch: "main", url: "u" },
      }),
    );
    await f.core.commands.refresh();
    // No pipeline: the production target is the environment-less wait.
    expect(await f.core.commands.getTask(task.id)).toMatchObject({
      stage: "deploying",
      environment: { id: "__production" },
    });

    await f.core.commands.setTaskTargetEnvironment(task.id, null);
    await f.core.commands.refresh();
    expect(await f.core.commands.getTask(task.id)).toMatchObject({
      phase: "done",
      outcome: "completed",
    });
  });

  it("advances a deployment pipeline exactly one stage per refresh() call", async () => {
    const f = await fixture();
    const [repo] = await f.core.commands.listRepositories();
    if (!repo) throw new Error("fixture repo not discovered");
    await writeConfig(f, {
      repositories: {
        [repo.id]: {
          deployment: {
            stages: [
              {
                id: "pre",
                label: "Preprod",
                hook: "version-endpoint",
                options: { url: "https://pre.example/version" },
              },
              {
                id: "prod",
                label: "Production",
                hook: "version-endpoint",
                options: { url: "https://prod.example/version" },
              },
            ],
          },
        },
      },
    });
    const task = await f.core.commands.createTask({
      title: "Add widget",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    await f.core.commands.moveTask(task.id, "in-progress");

    const mergeCommit = { oid: "abcdef0123456", targetBranch: "main" };
    f.pullRequests.statusByBranch.set(
      task.branch!,
      pr({
        state: "MERGED",
        mergeCommit: { ...mergeCommit, url: "https://x/commit/abcdef0123456" },
      }),
    );
    f.versions.documents.set(
      "https://pre.example/version",
      "v1.0.0+cccccc1234567",
    );
    f.versions.documents.set(
      "https://prod.example/version",
      "v1.0.0+dddddd1234567",
    );
    // Only the "pre" deployed commit matches the task's merge commit so far.
    f.pullRequests.containsCommitResult = (_ancestor, descendant) =>
      descendant === "cccccc1234567";

    await f.core.commands.refresh();
    let reloaded = await f.core.commands.getTask(task.id);
    expect(reloaded).toMatchObject({ phase: "waiting", stage: "deploying" });
    expect(reloaded?.environment).toEqual({ id: "pre", label: "Preprod" });

    await f.core.commands.refresh();
    reloaded = await f.core.commands.getTask(task.id);
    expect(reloaded?.environment).toEqual({
      id: "prod",
      label: "Production",
    });

    // Still stuck at "prod" until the prod deploy actually happens.
    await f.core.commands.refresh();
    reloaded = await f.core.commands.getTask(task.id);
    expect(reloaded?.environment).toEqual({
      id: "prod",
      label: "Production",
    });

    f.pullRequests.containsCommitResult = () => true;
    await f.core.commands.refresh();
    reloaded = await f.core.commands.getTask(task.id);
    expect(reloaded?.phase).toBe("done");
  });
});
