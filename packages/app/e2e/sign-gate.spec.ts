// Sign & Push gate e2e (docs/pr-ops-port/sign-gate.md): the one seam a unit
// test cannot cover, inbox button → core's plan → the task's workspace
// opening a "Sign & push" shell pane that runs the commit + push line. A
// human-signs task is launched and its staged change proposed through an
// external core before the app starts; clicking Sign & push must commit
// with the proposed message and push to origin (a local bare repository;
// signing is off in the fixture repository), and nothing is committed
// before the click.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Core, createCore } from "@harbormaster/core";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { writeStatusPi } from "./fake-pi";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");
const REPO_ID = "github.com/test/fixture";
const MESSAGE = "Fix the flaky test\n\nRetry the socket once.";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd }).toString().trim();
}

let app: ElectronApplication;
let window: Page;
let root: string;
let external: Core;
const mainProcessErrors: string[] = [];

test.afterAll(async () => {
  await app?.close();
  external?.close();
  expect(mainProcessErrors, mainProcessErrors.join("\n---\n")).toEqual([]);
  if (root) rmSync(root, { recursive: true, force: true });
});

test("Sign & push opens a shell in the task that commits the proposed message and pushes", async () => {
  root = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-sign-gate-"));
  const stateDir = path.join(root, "state");
  const codeRoot = path.join(root, "Code");
  const checkout = path.join(codeRoot, "fixture-repo");
  const bare = path.join(root, "origin.git");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codeRoot, { recursive: true });
  git(["init", "-q", "-b", "main", checkout], root);
  // Repository-local identity and no signing: the user's global git config
  // (a signing key that prompts) must never apply to the fixture.
  git(["config", "user.name", "Harbormaster E2E"], checkout);
  git(["config", "user.email", "harbormaster-e2e@example.invalid"], checkout);
  git(["config", "commit.gpgsign", "false"], checkout);
  git(["config", "core.hooksPath", "/dev/null"], checkout);
  git(["commit", "-q", "--allow-empty", "-m", "init"], checkout);
  git(["init", "-q", "--bare", bare], root);
  git(
    ["remote", "add", "origin", "https://github.com/test/fixture.git"],
    checkout,
  );
  git(["remote", "set-url", "--push", "origin", bare], checkout);
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      automation: false,
      codeRoot,
      branchPrefix: "",
      launch: { commitPolicy: "human-signs" },
    }),
  );

  external = createCore({ stateDir });
  const task = await external.commands.launchTask({
    relation: "standalone",
    title: "Fix the flaky test",
    prompt: "Fix the flaky test",
    repository: { repositoryId: REPO_ID },
  });
  expect(task.initialPrompt).toContain("`propose_commit` tool");
  const worktree = (await external.commands.getTaskWorkspace(task.id))
    ?.worktreePath;
  if (!worktree || !task.branch) throw new Error("no worktree");
  writeFileSync(path.join(worktree, "fix.txt"), "fixed\n");
  git(["add", "fix.txt"], worktree);
  const head = git(["rev-parse", "HEAD"], worktree);
  await external.commands.proposeCommit(task.id, { message: MESSAGE });

  app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: stateDir,
      HARBORMASTER_USER_DATA_DIR: path.join(root, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
      HARBORMASTER_PI_COMMAND: writeStatusPi(root),
    },
  });
  const onChunk = (chunk: Buffer): void => {
    const text = chunk.toString();
    if (/\[main] uncaughtException/i.test(text)) mainProcessErrors.push(text);
  };
  app.process().stdout?.on("data", onChunk);
  app.process().stderr?.on("data", onChunk);
  window = await app.firstWindow();
  await window.getByTestId("sidebar").waitFor();

  await window.keyboard.press(
    `${process.platform === "darwin" ? "Meta" : "Control"}+i`,
  );
  const item = window
    .locator('[data-testid^="inbox-row-"]')
    .filter({ hasText: "Ready to sign & push: Fix the flaky test" });
  await item.click({ position: { x: 12, y: 12 } });
  await expect(window.getByTestId("inbox-detail-body").first()).toContainText(
    "Retry the socket once.",
  );
  expect(git(["rev-parse", "HEAD"], worktree)).toBe(head);

  await window.getByTestId("inbox-action-button:sign-and-push").click();
  await expect
    .poll(() => git(["log", "-1", "--format=%B"], worktree), {
      timeout: 30_000,
    })
    .toBe(MESSAGE);
  await expect
    .poll(
      () => {
        try {
          return git(["rev-parse", `refs/heads/${task.branch}`], bare);
        } catch {
          return "";
        }
      },
      { timeout: 30_000 },
    )
    .toBe(git(["rev-parse", "HEAD"], worktree));
});
