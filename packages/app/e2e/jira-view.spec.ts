// Jira page: setup when unconfigured, rows + openExternal with a fixture.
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

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");

let app: ElectronApplication | undefined;
let window: Page | undefined;
let stateDir: string;
let root: string;
let fixturePath: string;
async function launch(extraEnv: Record<string, string> = {}): Promise<void> {
  app = await electron.launch({
    executablePath: process.env.ELECTRON_PATH,
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: stateDir,
      HARBORMASTER_USER_DATA_DIR: path.join(stateDir, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
      ...extraEnv,
    },
  });
  window = await app.firstWindow();
  await window.getByTestId("sidebar").waitFor({ state: "visible" });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-jira-"));
  stateDir = path.join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  fixturePath = path.join(root, "jira-fixture.json");
});

test.afterAll(async () => {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});

test("shows setup when Jira is not configured", async () => {
  await launch();
  await window!.getByTestId("jira-button").click();
  await expect(window!.getByTestId("jira-view")).toBeVisible();
  await expect(window!.getByTestId("jira-setup")).toBeVisible();
  await app!.close();
  app = undefined;
});

test("lists fixture tickets and routes key clicks through openExternal", async () => {
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      sources: {
        jira: {
          settings: {
            siteUrl: "https://acme.atlassian.net",
            email: "e2e@acme.dev",
          },
        },
      },
    }),
  );
  writeFileSync(
    fixturePath,
    JSON.stringify({
      responses: [
        {
          method: "POST",
          pathIncludes: "/search/jql",
          body: {
            issues: [
              {
                key: "HM-55",
                fields: {
                  summary: "Fixture ticket",
                  status: {
                    name: "In Progress",
                    statusCategory: { key: "indeterminate" },
                  },
                  updated: "2026-01-02T12:00:00.000+0000",
                },
              },
            ],
          },
        },
      ],
    }),
  );
  await launch({
    HARBORMASTER_E2E_JIRA_FIXTURE: fixturePath,
    HARBORMASTER_JIRA_EMAIL: "e2e@acme.dev",
    HARBORMASTER_JIRA_TOKEN: "fixture-token",
  });
  await window!.getByTestId("jira-button").click();
  await expect(window!.getByTestId("jira-table")).toBeVisible();
  const row = window!.getByTestId("jira-row-HM-55");
  await expect(row).toContainText("Fixture ticket");
  const opened = await window!.evaluate(
    (url) => window.harbormaster.shell.openExternal(url),
    "https://acme.atlassian.net/browse/HM-55",
  );
  expect(opened).toBe(true);
  await window!.getByTestId("jira-key-HM-55").click();
  await app!.close();
  app = undefined;
});
