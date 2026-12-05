import { describe, expect, it } from "vitest";
import type { JiraIssue } from "../src/contracts/jira.js";
import type { Task } from "../src/contracts/model.js";
import {
  filterJiraListRows,
  jiraKeysLinkedFromTasks,
  jiraLinkedKeysJql,
  mergeJiraListRows,
} from "../src/engines/jira-list.js";

const issue = (
  key: string,
  updatedAt: string,
  overrides: Partial<JiraIssue> = {},
): JiraIssue => ({
  key,
  summary: `Summary ${key}`,
  status: "In Progress",
  statusCategory: "in-progress",
  labels: [],
  url: `https://acme.atlassian.net/browse/${key}`,
  updatedAt,
  ...overrides,
});

const task = (overrides: Partial<Task> & Pick<Task, "id" | "title">): Task =>
  ({
    kind: "task",
    phase: "in-progress",
    stage: "in-progress",
    typeId: "feature",
    repositoryId: "acme/repo",
    branch: "main",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  }) as Task;

describe("jira-list engine", () => {
  it("builds linked-key JQL and merges assigned + linked rows with task links", () => {
    expect(jiraLinkedKeysJql(["hm-1", "HM-2"])).toBe(
      'key in ("HM-1", "HM-2") ORDER BY updated DESC',
    );
    const bindings = jiraKeysLinkedFromTasks([
      task({
        id: "t1",
        title: "Ship it",
        jira: {
          key: "HM-9",
          status: "Open",
          statusCategory: "todo",
          url: "https://acme.atlassian.net/browse/HM-9",
        },
        pr: {
          number: 7,
          url: "https://github.com/acme/repo/pull/7",
          state: "open",
        },
      }),
      task({ id: "t2", title: "Done task", phase: "done", stage: "done" }),
    ]);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.key).toBe("HM-9");
    const rows = mergeJiraListRows({
      assigned: [issue("HM-1", "2026-01-03T00:00:00.000Z")],
      linked: [issue("HM-9", "2026-01-02T00:00:00.000Z")],
      bindings,
    });
    expect(rows.map((row) => row.key)).toEqual(["HM-1", "HM-9"]);
    expect(rows[1]?.linkedFromTask).toBe(true);
    expect(rows[1]?.tasks[0]?.title).toBe("Ship it");
    expect(rows[1]?.pullRequests[0]?.number).toBe(7);
  });

  it("filters rows by search text", () => {
    const rows = mergeJiraListRows({
      assigned: [
        issue("HM-1", "2026-01-01T00:00:00.000Z", { summary: "Auth" }),
      ],
      linked: [],
      bindings: [],
    });
    expect(filterJiraListRows(rows, "auth")).toHaveLength(1);
    expect(filterJiraListRows(rows, "missing")).toHaveLength(0);
  });
});
