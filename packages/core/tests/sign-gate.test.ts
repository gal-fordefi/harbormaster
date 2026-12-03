// Integration tests for the Human Sign & Push gate
// (docs/pr-ops-port/sign-gate.md): the human-signs kickoff on a real
// launch, `proposeCommit` posting the inbox item, the `signAndPush` button
// planning (never committing), and the refresh sweep resolving the item and
// entering review once the commit is pushed. Real temp git repos; origin's
// fetch URL is GitHub-shaped (the repository id) while pushes go to a local
// bare repository. GitHub access is a fake that records `ensureOpen`.

import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  PullRequestAccess,
  PullRequestStatus,
  VersionAccess,
} from "../src/contracts/github.js";
import type { Clock } from "../src/contracts/index.js";
import { type Core, createCore } from "../src/index.js";

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Harbormaster Test",
  GIT_AUTHOR_EMAIL: "harbormaster-test@example.invalid",
  GIT_COMMITTER_NAME: "Harbormaster Test",
  GIT_COMMITTER_EMAIL: "harbormaster-test@example.invalid",
};

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd, env: GIT_ENV });
  return result.stdout.trim();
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
  private ms = Date.parse("2026-12-01T00:00:00.000Z");
  now(): Date {
    const current = new Date(this.ms);
    this.ms += 1000;
    return current;
  }
}

let counter = 0;
const ids = { next: () => `id-${(++counter).toString().padStart(8, "0")}` };

const roots: string[] = [];
const cores: Core[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) core.close();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

interface Fixture {
  stateDir: string;
  codeRoot: string;
  core: Core;
  repositoryId: string;
  opened: string[];
}

async function fixture(configExtra: Record<string, unknown>): Promise<Fixture> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-sign-gate-")),
  );
  roots.push(root);
  const stateDir = join(root, "state");
  const codeRoot = join(root, "Code");
  const checkout = join(codeRoot, "harbor-repo");
  const bare = join(root, "origin.git");
  await mkdir(stateDir, { recursive: true });
  await git(["init", "-q", "-b", "main", checkout]);
  await git(["config", "commit.gpgsign", "false"], checkout);
  await git(["commit", "-q", "--allow-empty", "-m", "init"], checkout);
  await git(["init", "-q", "--bare", bare]);
  await git(
    ["remote", "add", "origin", "git@github.com:acme/harbor-repo.git"],
    checkout,
  );
  await git(["remote", "set-url", "--push", "origin", bare], checkout);
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({
      automation: false,
      codeRoot,
      branchPrefix: "",
      ...configExtra,
    }),
  );
  counter = 0;
  const opened: string[] = [];
  const github = new Proxy({} as PullRequestAccess & VersionAccess, {
    get: (_target, name) => {
      if (name === "ensureOpen") {
        return async (
          _repo: string,
          branch: string,
        ): Promise<PullRequestStatus> => {
          opened.push(branch);
          return {
            number: 41,
            url: "https://github.com/acme/harbor-repo/pull/41",
            state: "draft",
          } as PullRequestStatus;
        };
      }
      return () =>
        Promise.reject(new Error(`github.${String(name)} not faked`));
    },
  });
  const core = createCore({
    stateDir,
    clock: new FixedClock(),
    ids,
    pullRequests: github,
    versions: github,
  });
  cores.push(core);
  return {
    stateDir,
    codeRoot,
    core,
    repositoryId: "github.com/acme/harbor-repo",
    opened,
  };
}

async function launch(f: Fixture) {
  const task = await f.core.commands.launchTask({
    relation: "standalone",
    title: "Fix the flaky test",
    prompt: "Fix the flaky test",
    repository: { repositoryId: f.repositoryId },
  });
  const workspace = await f.core.commands.getTaskWorkspace(task.id);
  const worktree = workspace?.worktreePath;
  if (!worktree) throw new Error("no worktree");
  return { task, worktree };
}

describe.skipIf(!gitAvailable)("Sign & Push gate", () => {
  it("launch: human-signs (global) swaps commit/push/PR for staging + propose_commit; a repository override wins", async () => {
    const f = await fixture({ launch: { commitPolicy: "human-signs" } });
    const { task } = await launch(f);
    expect(task.initialPrompt).toContain("`propose_commit` tool");
    expect(task.initialPrompt).toContain(
      "never run `git commit` or `git push`",
    );
    expect(task.initialPrompt).not.toContain("gh pr create");

    const g = await fixture({
      launch: { commitPolicy: "human-signs" },
      repositories: {
        "github.com/acme/harbor-repo": { commitPolicy: "agent" },
      },
    });
    const agentTask = (await launch(g)).task;
    expect(agentTask.initialPrompt).toContain("gh pr create --draft");
    expect(agentTask.initialPrompt).not.toContain("propose_commit");
  });

  it("proposeCommit refuses under the agent policy and with nothing staged", async () => {
    const agent = await fixture({});
    const a = await launch(agent);
    await expect(
      agent.core.commands.proposeCommit(a.task.id, { message: "x" }),
    ).rejects.toThrow(/policy is "agent"/);

    const f = await fixture({
      repositories: {
        "github.com/acme/harbor-repo": { commitPolicy: "human-signs" },
      },
    });
    const { task } = await launch(f);
    await expect(
      f.core.commands.proposeCommit(task.id, { message: "Fix it" }),
    ).rejects.toThrow(/Nothing is staged/);
  });

  it("propose → inbox item; Sign & push plans without committing; running the plan and a refresh resolve it and open the draft PR", async () => {
    const f = await fixture({ launch: { commitPolicy: "human-signs" } });
    const { task, worktree } = await launch(f);
    await writeFile(join(worktree, "fix.txt"), "fixed\n");
    await git(["add", "fix.txt"], worktree);
    const head = await git(["rev-parse", "HEAD"], worktree);

    const proposed = await f.core.commands.proposeCommit(task.id, {
      message: "Fix the flaky test\n\nRetry once.\n",
    });
    expect(proposed.staged).toMatchObject({
      files: 1,
      insertions: 1,
      deletions: 0,
    });
    // A second proposal replaces the first.
    const again = await f.core.commands.proposeCommit(task.id, {
      message: "Fix the flaky test\n\nRetry the socket once.",
    });
    const open = await f.core.commands.listInbox();
    expect(open.map((item) => item.id)).toEqual([again.inboxItemId]);
    const item = open[0];
    expect(item?.title).toBe("Ready to sign & push: Fix the flaky test");
    expect(item?.priority).toBe(true);
    expect(item?.body).toContain("Retry the socket once.");
    expect(item?.body).toContain("1 file changed, +1 −0");

    const pressed = await f.core.commands.resolveInboxItem(again.inboxItemId, {
      buttonId: "sign-and-push",
    });
    const plan = pressed.signAndPush;
    expect(plan).toBeDefined();
    if (!plan) return;
    expect(plan.cwd).toBe(worktree);
    expect(plan.command).toBe(
      `git commit -F ${plan.messageFile} && git push -u origin ${task.branch}`,
    );
    expect(await readFile(plan.messageFile, "utf8")).toBe(
      "Fix the flaky test\n\nRetry the socket once.\n",
    );
    // Never committed, item still open.
    expect(await git(["rev-parse", "HEAD"], worktree)).toBe(head);
    expect(pressed.item.resolvedAt).toBeUndefined();
    expect((await f.core.commands.listInbox()).length).toBe(1);

    // A refresh before the user acts changes nothing.
    await f.core.commands.refresh();
    expect((await f.core.commands.listInbox()).length).toBe(1);

    // The user's pane runs the line (signing is off in this repository).
    await execFileAsync("sh", ["-c", plan.command], {
      cwd: worktree,
      env: GIT_ENV,
    });
    expect(await git(["log", "-1", "--format=%B"], worktree)).toBe(
      "Fix the flaky test\n\nRetry the socket once.",
    );

    await f.core.commands.refresh();
    expect(await f.core.commands.listInbox()).toEqual([]);
    const resolved = (
      await f.core.commands.listInbox({ includeResolved: true })
    ).find((entry) => entry.id === again.inboxItemId);
    expect(resolved?.resolvedBy).toBe("pushed");
    expect(f.opened).toEqual([task.branch]);
    const after = (await f.core.commands.listBoard())
      .flatMap((column) => column.groups.flatMap((group) => group.tasks))
      .find((entry) => entry.id === task.id);
    expect(after?.stage).toBe("in-review");
    expect(after?.pr?.number).toBe(41);
    await expect(readFile(plan.messageFile)).rejects.toThrow();
  });

  it("Sign & push after a commit whose push failed plans the push alone; with nothing staged and no commit it refuses", async () => {
    const f = await fixture({ launch: { commitPolicy: "human-signs" } });
    const { task, worktree } = await launch(f);
    await writeFile(join(worktree, "fix.txt"), "fixed\n");
    await git(["add", "fix.txt"], worktree);
    const { inboxItemId } = await f.core.commands.proposeCommit(task.id, {
      message: "Fix",
    });

    await git(["reset", "-q"], worktree);
    await expect(
      f.core.commands.resolveInboxItem(inboxItemId, {
        buttonId: "sign-and-push",
      }),
    ).rejects.toThrow(/Nothing is staged/);

    await git(["add", "fix.txt"], worktree);
    await git(["commit", "-q", "-m", "Fix"], worktree);
    const pressed = await f.core.commands.resolveInboxItem(inboxItemId, {
      buttonId: "edit-and-sign",
    });
    expect(pressed.signAndPush?.command).toBe(
      `git push -u origin ${task.branch}`,
    );
  });

  it("Sign & push rejects proposals whose persisted worktree or messageFile no longer match the task", async () => {
    const f = await fixture({ launch: { commitPolicy: "human-signs" } });
    const { task, worktree } = await launch(f);
    await writeFile(join(worktree, "fix.txt"), "fixed\n");
    await git(["add", "fix.txt"], worktree);
    const { inboxItemId } = await f.core.commands.proposeCommit(task.id, {
      message: "Fix",
    });

    // Tamper with the persisted inbox item's messageFile / worktreePath.
    const inboxPath = join(f.stateDir, "inbox", "items.json");
    const raw = JSON.parse(await readFile(inboxPath, "utf8")) as {
      items: Array<{
        id: string;
        buttons: Array<{ with?: Record<string, unknown> }>;
      }>;
    };
    const item = raw.items.find((entry) => entry.id === inboxItemId);
    if (item?.buttons[0]?.with) {
      item.buttons[0].with.messageFile = "/tmp/other.txt";
    }
    await writeFile(inboxPath, JSON.stringify(raw, null, 2));

    await expect(
      f.core.commands.resolveInboxItem(inboxItemId, {
        buttonId: "sign-and-push",
      }),
    ).rejects.toThrow(/stale or invalid/i);
  });
});
