// PR care's Hold toggle (docs/pr-ops-port/pr-care.md): the workspace
// header's Hold button on a started task with its own PR goes through IPC
// to core's setTaskHold, and the header re-renders from the board push.
// A task without a PR shows no Hold button. One launch; the seeded tasks
// have no repository, so nothing reaches GitHub.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { writeStatusPi } from "./fake-pi";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");

let app: ElectronApplication;
let window: Page;
let root: string;
const mainProcessErrors: string[] = [];

test.beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-pr-care-"));
  const stateDir = path.join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const now = new Date().toISOString();
  const task = (id: string, title: string, extra: Record<string, unknown>) => ({
    id,
    kind: "temp_task",
    state: "awaiting",
    awaiting: { kind: "review" },
    title,
    initialPrompt: "",
    createdAt: now,
    updatedAt: now,
    stateChangedAt: now,
    startedAt: now,
    ...extra,
  });
  writeFileSync(
    path.join(stateDir, "tasks.json"),
    JSON.stringify({
      version: 1,
      tasks: [
        task("pr-task", "Widget PR", {
          pr: {
            number: 7,
            url: "https://github.com/acme/widgets/pull/7",
            state: "open",
            role: "author",
          },
        }),
        task("plain-task", "No PR here", {}),
      ],
    }),
  );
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
});

test.afterAll(async () => {
  await app?.close();
  expect(mainProcessErrors, mainProcessErrors.join("\n---\n")).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});

test("Hold in the workspace header puts a PR task on hold and releases it; a task without a PR has no Hold", async () => {
  await window.getByTestId("board-button").click();
  await window
    .locator('[data-testid^="card-"]')
    .filter({ hasText: "Widget PR" })
    .click();
  await expect(window.getByTestId("task-workspace-pr-task")).toBeVisible();
  const hold = window
    .getByTestId("task-workspace-pr-task")
    .getByTestId("hold-task-button-pr-task");
  await expect(hold).toHaveText("Hold");
  await expect(hold).toHaveAttribute("aria-pressed", "false");

  await hold.click();
  await expect(hold).toHaveText("On hold");
  await expect(hold).toHaveAttribute("aria-pressed", "true");
  expect(
    await window.evaluate(
      async (id) => (await window.harbormaster.core.getTask(id))?.hold,
      "pr-task",
    ),
  ).toBe(true);

  await hold.click();
  await expect(hold).toHaveText("Hold");
  expect(
    await window.evaluate(
      async (id) => (await window.harbormaster.core.getTask(id))?.hold,
      "pr-task",
    ),
  ).toBeUndefined();

  await window.getByTestId("board-button").click();
  await window
    .locator('[data-testid^="card-"]')
    .filter({ hasText: "No PR here" })
    .click();
  const plain = window.getByTestId("task-workspace-plain-task");
  await expect(plain.getByTestId("task-actions-plain-task")).toBeVisible();
  await expect(plain.getByTestId("hold-task-button-plain-task")).toHaveCount(0);
});
