// Engine: map PR Ops tasks/escalations → Harbormaster import plan (pure).

import type { JiraStatusCategory, TaskJiraIssue } from "../contracts/jira.js";
import type { TaskPullRequest } from "../contracts/model.js";
import {
  type ImportPrOpsEscalationPreview,
  type ImportPrOpsTaskPreview,
  PR_OPS_FINISHED_STATUSES,
  type PrOpsEscalationRecord,
  type PrOpsImportLedger,
  type PrOpsJiraTicketRecord,
  type PrOpsStateSnapshot,
  type PrOpsTaskRecord,
} from "../contracts/pr-ops-import.js";
import type { TaskTypeId } from "../contracts/stages.js";
import { detectJiraKeys } from "./jira-keys.js";
import { parsePullRequestUrl } from "./pull-request-url.js";

const FINISHED = new Set<string>(PR_OPS_FINISHED_STATUSES);

export function prOpsRepoToRepositoryId(
  repo: string | undefined,
): string | undefined {
  const trimmed = repo?.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes(".")) return trimmed.toLowerCase();
  return `github.com/${trimmed}`.toLowerCase();
}

export function prOpsEscalationDedupeKey(id: string): string {
  return `pr-ops/escalation/${id}`;
}

export function isPrOpsTaskFinished(status: string): boolean {
  return FINISHED.has(status.trim().toLowerCase());
}

export function buildPrOpsInitialPrompt(task: PrOpsTaskRecord): string {
  const parts: string[] = [];
  if (task.prompt?.trim()) parts.push(task.prompt.trim());
  if (task.context !== undefined) {
    parts.push(`\`\`\`json\n${JSON.stringify(task.context, null, 2)}\n\`\`\``);
  }
  return parts.join("\n\n");
}

export function prOpsJiraStatusCategory(
  ticket: PrOpsJiraTicketRecord | undefined,
): JiraStatusCategory {
  const bucket = ticket?.status_bucket?.toLowerCase() ?? "";
  if (bucket === "done") return "done";
  if (bucket.includes("progress")) return "in-progress";
  if (bucket === "todo" || bucket === "new") return "todo";
  const status = ticket?.status?.toLowerCase() ?? "";
  if (status.includes("done")) return "done";
  if (status.includes("progress") || status.includes("review")) {
    return "in-progress";
  }
  return "unknown";
}

export function prOpsTaskJiraIssue(
  task: PrOpsTaskRecord,
  jiraTickets: Record<string, PrOpsJiraTicketRecord>,
  jiraSiteUrl: string | undefined,
): TaskJiraIssue | undefined {
  const keys = [
    ...(task.jira_key ? [task.jira_key] : []),
    ...(task.jira_keys ?? []),
  ];
  const detected = detectJiraKeys({
    taskTitle: task.title,
    branch: undefined,
    prTitle: undefined,
  }).keys;
  for (const key of detected) {
    if (!keys.includes(key)) keys.push(key);
  }
  const primary = keys[0]?.toUpperCase();
  if (!primary) return undefined;
  const cached = jiraTickets[primary];
  const url =
    cached?.url ??
    (jiraSiteUrl ? `${jiraSiteUrl.replace(/\/+$/, "")}/browse/${primary}` : "");
  if (!url) return undefined;
  const issue: TaskJiraIssue = {
    key: primary,
    status: cached?.status ?? "Unknown",
    statusCategory: prOpsJiraStatusCategory(cached),
    url,
  };
  if (cached?.summary) issue.summary = cached.summary;
  return issue;
}

export function prOpsTaskType(
  task: PrOpsTaskRecord,
  hasPullRequest: boolean,
): TaskTypeId {
  const kind = task.kind.trim().toLowerCase();
  if (kind === "research") return "chat";
  if (kind === "code") return "development";
  if (hasPullRequest) return "development";
  return "chat";
}

export function prOpsPullRequestFromUrl(
  prUrl: string | undefined,
  role: "author" | "reviewer" = "author",
): TaskPullRequest | undefined {
  const parsed = prUrl ? parsePullRequestUrl(prUrl) : undefined;
  if (!parsed) return undefined;
  return {
    number: parsed.number,
    ...(prUrl ? { url: prUrl } : {}),
    state: "open",
    role,
  };
}

export interface WorktreeAdoptionFacts {
  path: string;
  exists: boolean;
  kind?: "worktree" | "checkout" | "folder";
  repositoryId?: string;
  branch?: string;
  alreadyBound: boolean;
  harbormasterLeftover: boolean;
}

export function canAdoptPrOpsWorktree(facts: WorktreeAdoptionFacts): boolean {
  return (
    facts.exists &&
    facts.kind === "worktree" &&
    !facts.alreadyBound &&
    !facts.harbormasterLeftover &&
    !!facts.repositoryId
  );
}

export interface PrOpsImportPlanInput {
  snapshot: PrOpsStateSnapshot;
  ledger: PrOpsImportLedger;
  existingPrOpsTaskIds: ReadonlySet<string>;
  taskByPrUrl: ReadonlyMap<string, string>;
  worktreeFacts: (path: string) => WorktreeAdoptionFacts | undefined;
}

export function planPrOpsImport(input: PrOpsImportPlanInput): {
  skippedFinished: number;
  tasks: ImportPrOpsTaskPreview[];
  escalations: ImportPrOpsEscalationPreview[];
} {
  let skippedFinished = 0;
  const tasks: ImportPrOpsTaskPreview[] = [];
  const importedIds = new Set([
    ...Object.keys(input.ledger.importedTaskIds),
    ...input.existingPrOpsTaskIds,
  ]);

  for (const task of input.snapshot.tasks) {
    if (isPrOpsTaskFinished(task.status)) {
      skippedFinished++;
      tasks.push({
        prOpsTaskId: task.id,
        title: task.title,
        status: task.status,
        action: "skip",
        reason: "finished",
      });
      continue;
    }
    if (importedIds.has(task.id)) {
      tasks.push({
        prOpsTaskId: task.id,
        title: task.title,
        status: task.status,
        action: "skip",
        reason: "already imported",
      });
      continue;
    }
    const repositoryId = prOpsRepoToRepositoryId(task.repo);
    const wt = task.worktree?.trim();
    const facts = wt ? input.worktreeFacts(wt) : undefined;
    const adopt = facts ? canAdoptPrOpsWorktree(facts) : false;
    tasks.push({
      prOpsTaskId: task.id,
      title: task.title,
      status: task.status,
      action: "import",
      ...(repositoryId ? { repositoryId } : {}),
      ...(adopt ? { adoptWorktree: true } : {}),
    });
  }

  const importedEsc = new Set(Object.keys(input.ledger.importedEscalationIds));
  const dismissed = new Set(input.snapshot.dismissedEscalationIds);
  const escalations: ImportPrOpsEscalationPreview[] = [];

  for (const esc of input.snapshot.escalations) {
    const dedupeKey = prOpsEscalationDedupeKey(esc.id);
    const title =
      esc.summary?.trim() ||
      esc.reason?.trim()?.slice(0, 120) ||
      `PR Ops escalation ${esc.id}`;
    if (dismissed.has(esc.id) || importedEsc.has(esc.id)) {
      escalations.push({
        prOpsEscalationId: esc.id,
        title,
        action: "skip",
        reason: dismissed.has(esc.id) ? "dismissed" : "already imported",
        dedupeKey,
      });
      continue;
    }
    const taskId =
      (esc.pr_url ? input.taskByPrUrl.get(esc.pr_url.trim()) : undefined) ??
      (esc.pr_key ? input.taskByPrUrl.get(esc.pr_key) : undefined);
    escalations.push({
      prOpsEscalationId: esc.id,
      title,
      action: "import",
      ...(taskId ? { taskId } : {}),
      dedupeKey,
    });
  }

  return { skippedFinished, tasks, escalations };
}

export function formatPrOpsEscalationBody(esc: PrOpsEscalationRecord): string {
  const parts: string[] = [];
  if (esc.summary?.trim()) parts.push(esc.summary.trim());
  if (esc.reason?.trim()) {
    parts.push(esc.summary?.trim() ? "" : "", esc.reason.trim());
  }
  if (esc.suggested_commands?.length) {
    parts.push(
      "",
      "Suggested commands:",
      ...esc.suggested_commands.map((line) => `- ${line}`),
    );
  }
  return parts.join("\n").trim();
}

export function summarizePrOpsImport(
  importedTasks: number,
  importedEscalations: number,
  skippedFinished: number,
): { title: string; body?: string } {
  const bits = [`Imported ${importedTasks} task(s) from PR Ops`];
  if (importedEscalations > 0) {
    bits.push(`${importedEscalations} escalation(s)`);
  }
  const title = bits.join(" · ");
  const body =
    skippedFinished > 0
      ? `Skipped ${skippedFinished} finished PR Ops task(s).`
      : undefined;
  return { ...(body ? { body } : {}), title };
}
