// Client-side Jira page filters (mirrors core's engines/jira-list.ts).

import type { JiraListRow } from "../../../preload/api";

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
