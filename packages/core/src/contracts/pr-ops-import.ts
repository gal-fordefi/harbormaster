// One-time PR Ops → Harbormaster import (docs/pr-ops-port/pr-ops-import.md):
// transportable command types; file parsing stays in access + engines.

/** PR Ops task statuses treated as finished (skipped on import). */
export const PR_OPS_FINISHED_STATUSES = [
  "completed",
  "pr_opened",
  "archived",
  "failed",
] as const;

export type PrOpsFinishedStatus = (typeof PR_OPS_FINISHED_STATUSES)[number];

/** One PR Ops task after access normalization (extra fields tolerated at read). */
export interface PrOpsTaskRecord {
  id: string;
  title: string;
  kind: string;
  status: string;
  prompt?: string;
  context?: unknown;
  repo?: string;
  base_branch?: string;
  pr_url?: string;
  jira_key?: string;
  jira_keys?: string[];
  worktree?: string;
  created_at?: string;
  updated_at?: string;
}

/** One open escalation from PR Ops state. */
export interface PrOpsEscalationRecord {
  id: string;
  kind?: string;
  operation?: string;
  pr_key?: string;
  pr_url?: string;
  head_sha?: string;
  reason?: string;
  summary?: string;
  suggested_commands?: string[];
  created_at?: string;
  log_path?: string;
}

/** Cached Jira ticket row from PR Ops `jira_tickets`. */
export interface PrOpsJiraTicketRecord {
  key: string;
  summary?: string;
  status?: string;
  status_category?: string;
  status_bucket?: string;
  url?: string;
}

/** Raw PR Ops state after a read (tasks + escalations only for import). */
export interface PrOpsStateSnapshot {
  tasks: PrOpsTaskRecord[];
  escalations: PrOpsEscalationRecord[];
  dismissedEscalationIds: string[];
  jiraTickets: Record<string, PrOpsJiraTicketRecord>;
  readAt: string;
  statePath: string;
}

export interface ImportPrOpsInput {
  /** Override `PR_OPS_HOME/state.json` (absolute path to the state file). */
  statePath?: string;
  dryRun?: boolean;
}

export type ImportPrOpsTaskAction = "import" | "skip";

export interface ImportPrOpsTaskPreview {
  prOpsTaskId: string;
  title: string;
  status: string;
  action: ImportPrOpsTaskAction;
  reason?: string;
  repositoryId?: string;
  adoptWorktree?: boolean;
}

export interface ImportPrOpsEscalationPreview {
  prOpsEscalationId: string;
  title: string;
  action: "import" | "skip";
  reason?: string;
  taskId?: string;
  dedupeKey: string;
}

export interface ImportPrOpsResult {
  batchId?: string;
  dryRun: boolean;
  skippedFinished: number;
  tasks: ImportPrOpsTaskPreview[];
  escalations: ImportPrOpsEscalationPreview[];
  importedTaskIds: string[];
  importedEscalationItemIds: string[];
  inboxItemId?: string;
}

/** Ledger entry for undo (escalation inbox rows are not on tasks). */
export interface PrOpsImportBatch {
  batchId: string;
  at: string;
  taskIds: string[];
  escalationItemIds: string[];
  prOpsTaskIds: string[];
  prOpsEscalationIds: string[];
}

export interface PrOpsImportLedger {
  batches: Record<string, PrOpsImportBatch>;
  /** PR Ops task id → batch id (idempotency). */
  importedTaskIds: Record<string, string>;
  /** PR Ops escalation id → batch id. */
  importedEscalationIds: Record<string, string>;
}

/** Resource access: read PR Ops `state.json` (manager deps). */
export interface PrOpsStateReader {
  readState(overridePath?: string): Promise<PrOpsStateSnapshot>;
}

/** Resource access: Harbormaster PR Ops import ledger (manager deps). */
export interface PrOpsImportLedgerAccess {
  read(): Promise<PrOpsImportLedger>;
  recordBatch(batch: PrOpsImportBatch): Promise<void>;
  batch(batchId: string): Promise<PrOpsImportBatch | undefined>;
}
