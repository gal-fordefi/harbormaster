// Component test for the Jira chip (components/JiraChip.tsx) on board cards
// and the workspace header: "KEY · Status", styled by status category,
// nothing without `task.jira`. Rendered to static markup (no DOM needed).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Task } from "../src/preload/api";
import {
  JiraChip,
  jiraChipLabel,
} from "../src/renderer/src/components/JiraChip";

function task(jira?: Task["jira"]): Task {
  return {
    id: "t1",
    kind: "task",
    phase: "in-progress",
    type: "development",
    stage: "in-progress",
    title: "Fix login",
    initialPrompt: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...(jira ? { jira } : {}),
  } as Task;
}

describe("JiraChip", () => {
  it("shows the key and status, linking to the issue", () => {
    const html = renderToStaticMarkup(
      createElement(JiraChip, {
        task: task({
          key: "HM-12",
          summary: "Fix login",
          status: "In Review",
          statusCategory: "in-progress",
          url: "https://acme.atlassian.net/browse/HM-12",
        }),
      }),
    );
    expect(html).toContain('data-testid="jira-chip"');
    expect(html).toContain('data-jira-key="HM-12"');
    expect(html).toContain("HM-12 · In Review");
    expect(html).toContain('title="HM-12: Fix login — open in Jira"');
    expect(html).toContain("text-status-running");
  });

  it("renders nothing without an issue; a status-less issue shows its key", () => {
    expect(
      renderToStaticMarkup(createElement(JiraChip, { task: task() })),
    ).toBe("");
    expect(
      jiraChipLabel({
        key: "HM-1",
        status: "",
        statusCategory: "unknown",
        url: "https://acme.atlassian.net/browse/HM-1",
      }),
    ).toBe("HM-1");
  });
});
