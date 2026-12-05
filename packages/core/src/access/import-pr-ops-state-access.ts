// Resource Access: read PR Ops' `state.json` once (atomic read-only verb).

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PrOpsEscalationRecord,
  PrOpsJiraTicketRecord,
  PrOpsStateReader,
  PrOpsStateSnapshot,
  PrOpsTaskRecord,
} from "../contracts/pr-ops-import.js";

export interface ImportPrOpsStateAccessOptions {
  /** Absolute path to `state.json`; overrides `PR_OPS_HOME`. */
  statePath?: string;
  env?: Record<string, string | undefined>;
}

function defaultStatePath(env: Record<string, string | undefined>): string {
  const home = (env.PR_OPS_HOME ?? join(homedir(), ".cursor", "pr-ops")).trim();
  return join(home, "state.json");
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseTask(id: string, raw: unknown): PrOpsTaskRecord | undefined {
  const row = asObject(raw);
  if (!row) return undefined;
  const title = str(row.title) ?? id;
  const status = str(row.status) ?? "backlog";
  const kind = str(row.kind) ?? "auto";
  const prompt = str(row.prompt);
  const repo = str(row.repo);
  const baseBranch = str(row.base_branch);
  const prUrl = str(row.pr_url);
  const jiraKey = str(row.jira_key);
  const worktree = str(row.worktree);
  const createdAt = str(row.created_at);
  const updatedAt = str(row.updated_at);
  const jiraKeys = Array.isArray(row.jira_keys)
    ? row.jira_keys.map((key) => str(key)).filter((key): key is string => !!key)
    : [];
  return {
    id,
    title,
    kind,
    status,
    ...(prompt ? { prompt } : {}),
    ...(row.context !== undefined ? { context: row.context } : {}),
    ...(repo ? { repo } : {}),
    ...(baseBranch ? { base_branch: baseBranch } : {}),
    ...(prUrl ? { pr_url: prUrl } : {}),
    ...(jiraKey ? { jira_key: jiraKey } : {}),
    ...(jiraKeys.length > 0 ? { jira_keys: jiraKeys } : {}),
    ...(worktree ? { worktree } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  };
}

function parseEscalation(id: string, raw: unknown): PrOpsEscalationRecord {
  const row = asObject(raw) ?? {};
  const suggested = Array.isArray(row.suggested_commands)
    ? row.suggested_commands
        .map((line) => str(line))
        .filter((line): line is string => !!line)
    : [];
  const kind = str(row.kind);
  const operation = str(row.operation);
  const prKey = str(row.pr_key);
  const prUrl = str(row.pr_url);
  const headSha = str(row.head_sha);
  const reason = str(row.reason);
  const summary = str(row.summary);
  const createdAt = str(row.created_at);
  const logPath = str(row.log_path);
  return {
    id,
    ...(kind ? { kind } : {}),
    ...(operation ? { operation } : {}),
    ...(prKey ? { pr_key: prKey } : {}),
    ...(prUrl ? { pr_url: prUrl } : {}),
    ...(headSha ? { head_sha: headSha } : {}),
    ...(reason ? { reason } : {}),
    ...(summary ? { summary } : {}),
    ...(suggested.length > 0 ? { suggested_commands: suggested } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(logPath ? { log_path: logPath } : {}),
  };
}

function parseJiraTicket(key: string, raw: unknown): PrOpsJiraTicketRecord {
  const row = asObject(raw) ?? {};
  const summary = str(row.summary);
  const status = str(row.status);
  const statusCategory = str(row.status_category);
  const statusBucket = str(row.status_bucket);
  const url = str(row.url);
  return {
    key,
    ...(summary ? { summary } : {}),
    ...(status ? { status } : {}),
    ...(statusCategory ? { status_category: statusCategory } : {}),
    ...(statusBucket ? { status_bucket: statusBucket } : {}),
    ...(url ? { url } : {}),
  };
}

/** Missing file → empty snapshot (never throws for absence). */
export class ImportPrOpsStateAccess implements PrOpsStateReader {
  private readonly statePath: string;

  constructor(options: ImportPrOpsStateAccessOptions = {}) {
    const env = options.env ?? process.env;
    this.statePath = options.statePath ?? defaultStatePath(env);
  }

  readonly path = (): string => this.statePath;

  async readState(overridePath?: string): Promise<PrOpsStateSnapshot> {
    const file = overridePath?.trim() || this.statePath;
    const readAt = new Date().toISOString();
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return {
          tasks: [],
          escalations: [],
          dismissedEscalationIds: [],
          jiraTickets: {},
          readAt,
          statePath: file,
        };
      }
      throw error;
    }
    const root = asObject(parsed) ?? {};
    const tasksMap = asObject(root.tasks) ?? {};
    const escMap = asObject(root.escalations) ?? {};
    const dismissed = asObject(root.dismissed_escalations) ?? {};
    const jiraMap = asObject(root.jira_tickets) ?? {};

    const tasks: PrOpsTaskRecord[] = [];
    for (const [id, raw] of Object.entries(tasksMap)) {
      const task = parseTask(id, raw);
      if (task) tasks.push(task);
    }
    const escalations = Object.entries(escMap).map(([id, raw]) =>
      parseEscalation(id, raw),
    );
    const jiraTickets: Record<string, PrOpsJiraTicketRecord> = {};
    for (const [key, raw] of Object.entries(jiraMap)) {
      jiraTickets[key] = parseJiraTicket(key, raw);
    }
    return {
      tasks,
      escalations,
      dismissedEscalationIds: Object.keys(dismissed),
      jiraTickets,
      readAt,
      statePath: file,
    };
  }
}
