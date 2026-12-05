// Engine: merge assigned + task-linked Jira issues into Jira page rows (pure).

import type {
  JiraIssue,
  JiraListPullRequestLink,
  JiraListRow,
  JiraListTaskLink,
} from "../contracts/jira.js";
import type { Task } from "../contracts/model.js";
export interface JiraTaskKeyBinding {
  taskId: string;
  title: string;
  key: string;
  pullRequest?: JiraListPullRequestLink;
}

/** Every Jira key tied to a non-done task (`Task.jira` and optional extra keys). */
export function jiraKeysLinkedFromTasks(
  tasks: readonly Task[],
  extraKeysByTaskId: Readonly<Record<string, readonly string[]>> = {},
): JiraTaskKeyBinding[] {
  const out: JiraTaskKeyBinding[] = [];
  for (const task of tasks) {
    if (task.phase === "done") continue;
    const keys = new Set<string>();
    const fromChip = task.jira?.key;
    if (fromChip) keys.add(fromChip.toUpperCase());
    for (const raw of extraKeysByTaskId[task.id] ?? []) {
      if (raw) keys.add(raw.toUpperCase());
    }
    const pr =
      task.pr && task.pr.state !== "closed"
        ? {
            number: task.pr.number,
            ...(task.pr.url ? { url: task.pr.url } : {}),
          }
        : undefined;
    for (const key of keys) {
      out.push({
        taskId: task.id,
        title: task.title,
        key,
        ...(pr ? { pullRequest: pr } : {}),
      });
    }
  }
  return out;
}

/** `key in (A, B, …)` bounded by Jira's practical limits; empty keys → no query. */
export function jiraLinkedKeysJql(keys: readonly string[]): string | undefined {
  const ordered = [
    ...new Set(keys.map((key) => key.toUpperCase()).filter(Boolean)),
  ];
  if (ordered.length === 0) return undefined;
  const quoted = ordered
    .map((key) => `"${key.replaceAll('"', '\\"')}"`)
    .join(", ");
  return `key in (${quoted}) ORDER BY updated DESC`;
}

export function mergeJiraListRows(input: {
  assigned: readonly JiraIssue[];
  linked: readonly JiraIssue[];
  bindings: readonly JiraTaskKeyBinding[];
}): JiraListRow[] {
  const byKey = new Map<string, JiraIssue>();
  for (const issue of input.assigned) byKey.set(issue.key.toUpperCase(), issue);
  for (const issue of input.linked) {
    const key = issue.key.toUpperCase();
    if (!byKey.has(key)) byKey.set(key, issue);
  }
  const tasksByKey = new Map<string, JiraListTaskLink[]>();
  const prsByKey = new Map<string, JiraListPullRequestLink[]>();
  const assignedKeys = new Set(
    input.assigned.map((issue) => issue.key.toUpperCase()),
  );
  const linkedKeys = new Set(
    input.bindings.map((binding) => binding.key.toUpperCase()),
  );
  for (const binding of input.bindings) {
    const key = binding.key.toUpperCase();
    const tasks = tasksByKey.get(key) ?? [];
    if (!tasks.some((link) => link.taskId === binding.taskId)) {
      tasks.push({ taskId: binding.taskId, title: binding.title });
      tasksByKey.set(key, tasks);
    }
    if (binding.pullRequest) {
      const prs = prsByKey.get(key) ?? [];
      if (
        !prs.some(
          (pr) =>
            pr.number === binding.pullRequest?.number &&
            pr.url === binding.pullRequest?.url,
        )
      ) {
        prs.push(binding.pullRequest);
        prsByKey.set(key, prs);
      }
    }
  }

  const rows: JiraListRow[] = [];
  for (const [key, issue] of byKey) {
    const updatedAt = issue.updatedAt ?? "";
    rows.push({
      key: issue.key,
      summary: issue.summary,
      status: issue.status,
      statusCategory: issue.statusCategory,
      url: issue.url,
      updatedAt,
      ...(issue.priority ? { priority: issue.priority } : {}),
      ...(issue.assignee ? { assignee: issue.assignee } : {}),
      ...(issue.issueType ? { issueType: issue.issueType } : {}),
      ...(issue.parent ? { parent: issue.parent } : {}),
      assignedToMe: assignedKeys.has(key),
      linkedFromTask: linkedKeys.has(key),
      tasks: tasksByKey.get(key) ?? [],
      pullRequests: prsByKey.get(key) ?? [],
    });
  }
  rows.sort((left, right) => {
    const byUpdated = right.updatedAt.localeCompare(left.updatedAt);
    return byUpdated !== 0 ? byUpdated : left.key.localeCompare(right.key);
  });
  return rows;
}

/** Client-side filter for the Jira page search box (case-insensitive substring). */
export function filterJiraListRows(
  rows: readonly JiraListRow[],
  query: string,
): JiraListRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...rows];
  return rows.filter((row) => jiraRowHaystack(row).includes(needle));
}

function jiraRowHaystack(row: JiraListRow): string {
  const parts = [
    row.key,
    row.summary,
    row.status,
    row.priority ?? "",
    row.assignee ?? "",
    row.issueType ?? "",
    row.parent?.key ?? "",
    row.parent?.summary ?? "",
    ...row.tasks.map((task) => task.title),
    ...row.pullRequests.map((pr) => String(pr.number)),
  ];
  return parts.join(" ").toLowerCase();
}
