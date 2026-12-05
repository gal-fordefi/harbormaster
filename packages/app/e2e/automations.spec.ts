// Automations page e2e (docs/automations.md "UI"): the wiring seam, one
// launch. The state dir gets the shipped default automations (core's
// `ensureDefaultAutomations`), one repository-less task, a legacy
// per-repository file and a seeded audit log (the event that fired an
// automation plus its action on that task). Covers: "+ New task ▾" (click =
// the default type, menu = every type then Import…); the sidebar Automations
// row and Cmd/Ctrl+Shift+R open the page; one tile per type with its stage
// chips by phase and counts; General and Not loaded; a tile drills into its
// type (how it starts, the stage flow with phase labels, its automations);
// clicking an automation opens the sheet with On / If / Do, and a click
// outside it closes it; the Activity tab lists the seeded action, which
// expands to its event's data; its automation name returns to the type with
// the sheet open; its task link opens the task's workspace; the off banner's
// Turn on; the Edit split button's "Edit in chat" opens the New task composer
// as a Chat, prefilled for the automations folder.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCore } from "@harbormaster/core";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { writeStatusPi } from "./fake-pi";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");
const MOD = process.platform === "darwin" ? "Meta" : "Control";

let app: ElectronApplication;
let window: Page;
let root: string;
let stateDir: string;
let taskId: string;
/** The Development type's "PR merged" automation, found in core's listing (ids are core's to choose). */
let merged: { file: string; id: string };
const mainProcessErrors: string[] = [];

test.beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-automations-"));
  stateDir = path.join(root, "state");
  const codeRoot = path.join(root, "Code");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codeRoot, { recursive: true });
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({ automation: false, codeRoot, branchPrefix: "" }),
  );
  const external = createCore({ stateDir });
  await external.commands.ensureDefaultAutomations();
  const task = await external.commands.createTask({
    title: "Seeded task",
    initialPrompt: "",
  });
  taskId = task.id;
  const dir = path.join(stateDir, "automations");
  // A moved-aside per-repository override (docs/language.md C6): listed, never loaded.
  mkdirSync(path.join(dir, "legacy-repos"), { recursive: true });
  writeFileSync(
    path.join(dir, "legacy-repos", "acme-web.yaml"),
    "- id: old-rule\n  label: Old rule\n  on: github.pr.*\n  do: [{ action: inbox, with: { title: x } }]\n",
  );
  const listing = await external.commands.listAutomations();
  const found = listing.types
    .find((entry) => entry.type.id === "development")
    ?.file.automations.find((entry) => entry.label === "PR merged");
  if (!found) throw new Error("the Development type has no PR merged default");
  merged = { file: found.file, id: found.id };
  // The managed agent guide is the app's to write on start.
  for (const managed of ["AGENTS.md", "CLAUDE.md"]) {
    rmSync(path.join(dir, managed), { force: true });
  }

  // The audit log as the automations tick writes it (one UTC-day file;
  // entries keep their stored `ruleId` field).
  const at = new Date(Date.now() - 60_000).toISOString();
  const eventId = "seed-event-1";
  mkdirSync(path.join(stateDir, "events"), { recursive: true });
  writeFileSync(
    path.join(stateDir, "events", `${at.slice(0, 10)}.jsonl`),
    `${[
      {
        kind: "event",
        at,
        taskId,
        event: {
          specversion: "1.0",
          id: eventId,
          source: "github",
          type: "github.pr.stateChanged",
          subject: `task/${taskId}`,
          time: at,
          data: { from: "OPEN", to: "MERGED-SEEDED" },
        },
      },
      {
        kind: "action",
        at,
        taskId,
        ruleId: merged.id,
        ruleLabel: "PR merged",
        file: merged.file,
        line: 38,
        eventId,
        eventType: "github.pr.stateChanged",
        action: "move",
        with: { to: "done" },
        from: { state: "working" },
        outcome: "applied",
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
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

test("+ New task ▾: click opens the default type, the menu lists every type then Import… and Resume…", async () => {
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
  const composer = window.getByTestId("new-task-composer");

  // The main part: the composer on the default type (Development).
  await window.getByTestId("board-new-task-button").click();
  await expect(composer).toHaveAttribute("data-type", "development");
  await window.getByTestId("sidebar-draft-close").click();
  await expect(composer).toHaveCount(0);

  // The menu: every type with its description, a separator, Import…, Resume….
  await window.getByTestId("board-button").click();
  await window.getByTestId("board-new-menu-trigger").click();
  const menu = window.getByTestId("board-new-menu");
  await expect(menu.locator('[data-testid^="board-new-type-"]')).toHaveCount(3);
  expect(
    await menu.evaluate((el) =>
      Array.from(el.children).map(
        (child) =>
          child.getAttribute("data-testid") ?? child.getAttribute("role"),
      ),
    ),
  ).toEqual([
    "board-new-type-development",
    "board-new-type-review",
    "board-new-type-chat",
    "separator",
    "board-new-import",
    "board-new-resume",
  ]);
  await expect(menu.getByTestId("board-new-type-development")).toContainText(
    "Development",
  );
  // Picking a type opens the composer on it (Review starts at its PR field).
  await menu.getByTestId("board-new-type-review").click();
  await expect(composer).toHaveAttribute("data-type", "review");
  await expect(window.getByTestId("new-task-pr-url-input")).toBeFocused();
  // An empty draft switches to the next type picked; the switch shows it.
  await window.getByTestId("board-button").click();
  await window.getByTestId("board-new-menu-trigger").click();
  await window.getByTestId("board-new-type-chat").click();
  await expect(composer).toHaveAttribute("data-type", "chat");
  await expect(window.getByTestId("new-task-type")).toHaveAttribute(
    "data-value",
    "chat",
  );
  await window.getByTestId("sidebar-draft-close").click();
  await expect(composer).toHaveCount(0);
});

test("sidebar + shortcut open Automations; tiles, drill-in, sheet, Activity and cross-links", async () => {
  const view = window.getByTestId("automations-view");

  // The sidebar row opens the page (sidebar stays); Esc goes back.
  await window.getByTestId("automations-button").click();
  await expect(view).toBeVisible();
  await expect(window.getByTestId("sidebar")).toBeVisible();
  await expect(window.getByTestId("automations-button")).toHaveAttribute(
    "data-active",
    "true",
  );
  await window.keyboard.press("Escape");
  await expect(view).toHaveCount(0);

  // Cmd/Ctrl+Shift+R opens it too.
  await window.keyboard.press(`${MOD}+Shift+R`);
  await expect(view).toBeVisible();

  // `config.automation` is false here: the banner offers Turn on (below).
  await expect(window.getByTestId("automations-off-banner")).toBeVisible();

  // Top level: one tile per type, with its folder, phase-colored stage
  // chips and counts.
  const dev = window.getByTestId("automations-tile-development");
  await expect(dev.getByTestId("automations-tile-label")).toHaveText(
    "Development",
  );
  await expect(dev.getByTestId("automations-tile-folder")).toHaveText(
    "Own worktree",
  );
  // The seeded task has no repository, so it is a Chat; Development has none.
  await expect(dev.getByTestId("automations-tile-tasks")).toHaveText("0 tasks");
  await expect(
    window
      .getByTestId("automations-tile-chat")
      .getByTestId("automations-tile-tasks"),
  ).toHaveText("1 task");
  await expect(
    dev.getByTestId("automations-stage-chip").filter({ hasText: "In review" }),
  ).toHaveAttribute("data-phase", "waiting");
  await expect(
    dev.getByTestId("automations-stage-chip").filter({ hasText: "Done" }),
  ).toHaveAttribute("data-phase", "done");
  await expect(window.getByTestId("automations-tile-review")).toBeVisible();
  await expect(window.getByTestId("automations-tile-chat")).toBeVisible();
  await expect(
    window
      .getByTestId("automations-tile-chat")
      .getByTestId("automations-tile-folder"),
  ).toHaveText("In place");

  // General: automations not tied to a type (the review request intake default).
  const general = window.getByTestId("automations-file-general.yaml");
  await expect(general.getByTestId("automations-file-header")).toContainText(
    "not tied to one type",
  );
  await expect(
    general
      .getByTestId("automation-label")
      .filter({ hasText: /^Review request intake$/ }),
  ).toHaveCount(1);

  // Not loaded: the legacy per-repository file, with its reason.
  const legacy = window.getByTestId("automations-not-loaded");
  await expect(legacy).toContainText("acme-web.yaml");
  await expect(
    legacy.getByTestId("automations-legacy-reason").first(),
  ).not.toHaveText("");

  // A tile drills into its type: starts with, the stage flow, its automations.
  await dev.click();
  await expect(view).toHaveAttribute("data-drill", "development");
  await expect(window.getByTestId("automations-tiles")).toHaveCount(0);
  const starts = window
    .getByTestId("automations-starts-with")
    .getByTestId("automations-starts-with-chip");
  await expect(starts.first()).toHaveText("Folder: Own worktree");
  await expect(starts.nth(1)).toHaveText("Needs: a git branch");
  const inReview = window.getByTestId("automations-flow-stage-in-review");
  await expect(inReview.getByTestId("automations-flow-phase")).toHaveText(
    "Waiting",
  );
  await expect(inReview.getByTestId("automations-flow-note")).toContainText(
    "opens or reuses the PR",
  );
  // The Review type starts on a PR checkout and needs a pull request.
  await window.getByTestId("automations-back").click();
  await window.getByTestId("automations-tile-review").click();
  await expect(
    window
      .getByTestId("automations-starts-with")
      .getByTestId("automations-starts-with-chip")
      .first(),
  ).toHaveText("Folder: PR checkout");
  await window.getByTestId("automations-back").click();
  await dev.click();

  // The type's own automations, by label.
  const row = window.getByTestId(`automation-row-${merged.file}#${merged.id}`);
  await expect(row.getByTestId("automation-label")).toHaveText("PR merged");
  // The activity fold marks the seeded applied action.
  await expect(row.getByTestId("automation-dot")).toHaveAttribute(
    "data-dot",
    "ok",
  );

  // Click → the sheet shows On / If / Do.
  await row.click();
  const sheet = window.getByTestId("automation-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("automation-sheet-label")).toHaveText(
    "PR merged",
  );
  await expect(sheet.getByTestId("automation-sheet-on")).toContainText(
    "github.pr.*",
  );
  await expect(sheet.getByTestId("automation-sheet-if")).toBeVisible();
  await expect(sheet.getByTestId("automation-sheet-do")).toContainText(
    "move → deploying",
  );
  // `If` is core's ALL/ANY outline of the automation's CEL, leaves verbatim.
  await expect(sheet.getByTestId("automation-if-all").first()).toBeVisible();
  expect(await sheet.getByTestId("automation-if-leaf").count()).toBeGreaterThan(
    1,
  );
  // ↓ swaps the sheet in place; ↑ goes back.
  await window.keyboard.press("ArrowDown");
  await expect(sheet.getByTestId("automation-sheet-label")).not.toHaveText(
    "PR merged",
  );
  await window.keyboard.press("ArrowUp");
  await expect(sheet.getByTestId("automation-sheet-label")).toHaveText(
    "PR merged",
  );
  // A click outside the sheet (here the page title) closes it; a row reopens it.
  await window.getByTestId("automations-title").click();
  await expect(sheet).toHaveCount(0);
  await row.click();
  await expect(sheet.getByTestId("automation-sheet-label")).toHaveText(
    "PR merged",
  );

  // "View all activity for this automation" → Activity, filtered to it.
  await sheet.getByTestId("automation-sheet-view-all").click();
  await expect(view).toHaveAttribute("data-tab", "activity");
  await expect(
    window.getByTestId("automations-activity-filter-automation"),
  ).toContainText("PR merged");
  const action = window
    .getByTestId("automations-activity-row")
    .and(window.locator('[data-kind="action"]'));
  await expect(action).toHaveCount(1);
  await expect(action.getByTestId("automations-activity-verb")).toContainText(
    "Done",
  );
  // Expands to the triggering event's data.
  await action.getByTestId("automations-activity-verb").click();
  await expect(
    window.getByTestId("automations-activity-trigger"),
  ).toContainText("MERGED-SEEDED");
  // The filter chip is removable.
  await window
    .getByTestId("automations-activity-filter-automation-remove")
    .click();
  await expect(
    window.getByTestId("automations-activity-filter-automation"),
  ).toHaveCount(0);

  // Automation name → Automations tab, in its type, with that sheet open.
  await action.getByTestId("automations-activity-automation-link").click();
  await expect(view).toHaveAttribute("data-tab", "automations");
  await expect(view).toHaveAttribute("data-drill", "development");
  await expect(sheet.getByTestId("automation-sheet-label")).toHaveText(
    "PR merged",
  );

  // Leaving and reopening keeps the drill-in and the selection.
  await window.keyboard.press(`${MOD}+Shift+R`);
  await expect(view).toHaveCount(0);
  await window.getByTestId("automations-button").click();
  await expect(view).toHaveAttribute("data-drill", "development");
  await expect(sheet.getByTestId("automation-sheet-label")).toHaveText(
    "PR merged",
  );
  // Esc closes the sheet, then the type, then the page.
  await window.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(view).toHaveAttribute("data-drill", "development");
  await window.keyboard.press("Escape");
  await expect(view).not.toHaveAttribute("data-drill", /.+/);
  await expect(window.getByTestId("automations-tiles")).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(view).toHaveCount(0);
  await window.keyboard.press(`${MOD}+Shift+R`);

  // Activity → task link opens the task's workspace.
  await window.getByTestId("automations-tab-activity").click();
  await action.getByTestId("automations-task-link").click();
  await expect(view).toHaveCount(0);
  await expect(window.getByTestId(`task-workspace-${taskId}`)).toBeVisible();

  // The off banner's Turn on flips `config.automation`.
  await window.keyboard.press(`${MOD}+Shift+R`);
  await window.getByTestId("automations-tab-automations").click();
  await window.getByTestId("automations-turn-on").click();
  await expect(window.getByTestId("automations-off-banner")).toHaveCount(0);
  await expect(
    window.getByTestId("automations-enabled-switch"),
  ).toHaveAttribute("aria-checked", "true");
  await window.getByTestId("automations-enabled-switch").click();
  await expect(window.getByTestId("automations-off-banner")).toBeVisible();

  // Edit ▾ → "Edit in chat": the New task composer as a Chat, prefilled to
  // work in the automations folder (whose managed AGENTS.md documents the
  // language). It is not launched: the composer just waits for the user.
  const automationsDir = path.join(stateDir, "automations");
  await expect
    .poll(() => existsSync(path.join(automationsDir, "AGENTS.md")))
    .toBe(true);
  expect(
    readFileSync(path.join(automationsDir, "AGENTS.md"), "utf8"),
  ).toContain("**`label` is required**");
  expect(readFileSync(path.join(automationsDir, "CLAUDE.md"), "utf8")).toBe(
    "@AGENTS.md\n",
  );
  await expect(window.getByTestId("automations-open-folder")).toHaveAttribute(
    "data-choice",
    "chat",
  );
  await window.getByTestId("automations-edit-menu-trigger").click();
  await expect(window.getByTestId("automations-edit-copy-path")).toBeVisible();
  await window.getByTestId("automations-edit-chat").click();
  await expect(view).toHaveCount(0);
  await expect(window.getByTestId("new-task-composer")).toHaveAttribute(
    "data-type",
    "chat",
  );
  await expect(window.getByTestId("new-task-title-input")).toHaveValue(
    "Edit automations",
  );
  await expect(window.getByTestId("new-task-prompt-input")).toHaveValue(
    `Edit my Harbormaster automations in ${automationsDir} (general.yaml and types/*.yaml). Read AGENTS.md in this folder first; it documents the automations language. After editing, validate with \`harbormaster automations list\` and \`harbormaster automations check\`.`,
  );
  await expect(window.getByTestId("new-task-where")).toHaveAttribute(
    "data-where",
    `folder:${automationsDir}`,
  );
});
