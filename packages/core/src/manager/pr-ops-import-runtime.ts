// Manager: one-time PR Ops import sequence (docs/pr-ops-port/pr-ops-import.md).

import type { PullRequestAccess } from "../contracts/github.js";
import type { InboxAccess, InboxItem } from "../contracts/inbox.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { GlobalConfig, Task } from "../contracts/model.js";
import type {
  ImportPrOpsInput,
  ImportPrOpsResult,
  PrOpsImportBatch,
  PrOpsImportLedgerAccess,
  PrOpsJiraTicketRecord,
  PrOpsStateReader,
  PrOpsTaskRecord,
} from "../contracts/pr-ops-import.js";
import type {
  Clock,
  FolderAccess,
  IdGenerator,
  TaskStateAccess,
  WorkspaceBindingAccess,
} from "../contracts/services.js";
import type {
  GitFolderInspection,
  GitRepositoryAccess,
  GitWorktreeAccess,
  RepositoryInfo,
} from "../contracts/workspace.js";
import { inboxDedupeHold } from "../engines/inbox-dedupe.js";
import { jiraSettings } from "../engines/jira-keys.js";
import {
  canAdoptPrOpsWorktree,
  formatPrOpsEscalationBody,
  planPrOpsImport,
  prOpsPullRequestFromUrl,
  prOpsRepoToRepositoryId,
  summarizePrOpsImport,
  type WorktreeAdoptionFacts,
} from "../engines/pr-ops-import.js";

export interface PrOpsImportedTaskSpec {
  record: PrOpsTaskRecord;
  batchId: string;
  at: string;
  adoptWorktree: boolean;
  worktreePath?: string;
  repository: RepositoryInfo | undefined;
  branch?: string;
  jiraSiteUrl?: string;
  jiraTickets: Record<string, PrOpsJiraTicketRecord>;
}

export interface PrOpsImportRuntimeDeps {
  prOpsState: PrOpsStateReader;
  ledger: PrOpsImportLedgerAccess;
  tasks: TaskStateAccess;
  bindings: WorkspaceBindingAccess;
  repositories: GitRepositoryAccess;
  worktrees: GitWorktreeAccess;
  folders?: FolderAccess;
  pullRequests: PullRequestAccess;
  inbox?: InboxAccess;
  clock: Clock;
  ids: IdGenerator;
  logger: CoreLogger;
  worktreesRoot?: string;
  loadConfig: () => Promise<GlobalConfig>;
  knownRepositories: () => Promise<RepositoryInfo[]>;
  registerCheckout: (
    mainCheckout: string,
  ) => Promise<RepositoryInfo | undefined>;
  createTask: (spec: PrOpsImportedTaskSpec) => Promise<Task>;
  addInboxItem: (fields: {
    kind: string;
    source: string;
    priority: boolean;
    title: string;
    body?: string;
    taskId?: string;
    dedupeKey?: string;
    buttons: Array<{
      id: string;
      label: string;
      action: string;
      with?: Record<string, unknown>;
    }>;
  }) => Promise<string>;
}

export class PrOpsImportRuntime {
  constructor(private readonly deps: PrOpsImportRuntimeDeps) {}

  async importPrOps(input: ImportPrOpsInput = {}): Promise<ImportPrOpsResult> {
    const [snapshot, ledger, hmTasks, bindings, config] = await Promise.all([
      this.deps.prOpsState.readState(input.statePath),
      this.deps.ledger.read(),
      this.deps.tasks.listTasks(),
      this.deps.bindings.listBindings(),
      this.deps.loadConfig(),
    ]);

    const existingPrOps = new Set<string>(
      hmTasks.flatMap((task: Task) =>
        task.imported?.prOpsTaskId ? [task.imported.prOpsTaskId] : [],
      ),
    );
    const taskByPr = new Map<string, string>();
    for (const task of hmTasks) {
      if (task.pr?.url) taskByPr.set(task.pr.url, task.id);
      if (task.repositoryId && task.pr?.number) {
        const slug = task.pr.url?.match(/github\.com\/([^/]+\/[^/]+)/i)?.[1];
        if (slug) taskByPr.set(`${slug}#${task.pr.number}`, task.id);
      }
    }

    const canonical = new Map<string, string>();
    const paths = new Set<string>();
    for (const task of snapshot.tasks) {
      if (task.worktree?.trim()) paths.add(task.worktree.trim());
    }
    for (const binding of bindings) {
      if (binding.worktreePath) paths.add(binding.worktreePath);
    }
    await Promise.all(
      [...paths].map(async (path) => {
        canonical.set(path, await this.deps.worktrees.canonicalPath(path));
      }),
    );
    const boundFolders = new Set<string>();
    for (const binding of bindings) {
      if (binding.worktreePath) {
        boundFolders.add(
          canonical.get(binding.worktreePath) ??
            (await this.deps.worktrees.canonicalPath(binding.worktreePath)),
        );
      }
    }

    const inspections = new Map<string, GitFolderInspection | undefined>();
    const folderExists = new Map<string, boolean>();

    for (const task of snapshot.tasks) {
      const wt = task.worktree?.trim();
      if (!wt || inspections.has(wt)) continue;
      const exists = this.deps.folders
        ? await this.deps.folders.isDirectory(wt)
        : true;
      folderExists.set(wt, exists);
      if (!exists) {
        inspections.set(wt, undefined);
        continue;
      }
      canonical.set(wt, await this.deps.worktrees.canonicalPath(wt));
      inspections.set(
        wt,
        (await this.deps.repositories.inspectFolder?.(wt)) ?? undefined,
      );
    }

    const worktreeFacts = (path: string): WorktreeAdoptionFacts | undefined => {
      const exists = folderExists.get(path);
      const inspection = inspections.get(path);
      if (exists === false) {
        return {
          path,
          exists: false,
          alreadyBound: false,
          harbormasterLeftover: false,
        };
      }
      const folder = canonical.get(path) ?? path;
      const kind = inspection?.kind;
      const root = this.deps.worktreesRoot?.replace(/\/+$/, "");
      return {
        path: folder,
        exists: true,
        ...(kind ? { kind } : {}),
        ...(inspection?.repositoryId
          ? { repositoryId: inspection.repositoryId }
          : {}),
        ...(inspection?.branch ? { branch: inspection.branch } : {}),
        alreadyBound: boundFolders.has(folder),
        harbormasterLeftover: !!(
          root &&
          folder.startsWith(`${root}/`) &&
          !boundFolders.has(folder)
        ),
      };
    };

    const plan = planPrOpsImport({
      snapshot,
      ledger,
      existingPrOpsTaskIds: existingPrOps,
      taskByPrUrl: taskByPr,
      worktreeFacts,
    });

    if (input.dryRun) {
      return {
        dryRun: true,
        skippedFinished: plan.skippedFinished,
        tasks: plan.tasks,
        escalations: plan.escalations,
        importedTaskIds: [],
        importedEscalationItemIds: [],
      };
    }

    const batchId = this.deps.ids.next();
    const at = this.deps.clock.now().toISOString();
    const jiraSite = jiraSettings(
      (config.sources?.jira?.settings as Record<string, unknown>) ?? {},
    ).siteUrl;

    const importedTaskIds: string[] = [];
    const importedEscalationItemIds: string[] = [];
    const prOpsTaskIds: string[] = [];
    const prOpsEscalationIds: string[] = [];
    const createdByPrUrl = new Map<string, string>();

    for (const preview of plan.tasks) {
      if (preview.action !== "import") continue;
      const record = snapshot.tasks.find(
        (t: PrOpsTaskRecord) => t.id === preview.prOpsTaskId,
      );
      if (!record) continue;
      const wt = record.worktree?.trim();
      const facts = wt ? worktreeFacts(wt) : undefined;
      const adopt = !!(facts && canAdoptPrOpsWorktree(facts));
      let repository: RepositoryInfo | undefined;
      const repositoryId = prOpsRepoToRepositoryId(record.repo);
      if (repositoryId) {
        const repos = await this.deps.knownRepositories();
        repository = repos.find((repo) => repo.id === repositoryId);
        if (!repository && adopt && wt) {
          const inspection = inspections.get(wt);
          if (inspection?.mainCheckout) {
            repository = await this.deps.registerCheckout(
              inspection.mainCheckout,
            );
          }
        }
      }
      let branch: string | undefined = facts?.branch;
      const prRef = prOpsPullRequestFromUrl(record.pr_url);
      if (repository && prRef && this.deps.pullRequests.view) {
        try {
          const status = await this.deps.pullRequests.view(
            repository.id,
            prRef.number,
          );
          branch = status.headRefName;
        } catch {
          // No gh / network: keep worktree branch or leave unset.
        }
      }
      const task = await this.deps.createTask({
        record,
        batchId,
        at,
        adoptWorktree: adopt,
        ...(adopt && facts ? { worktreePath: facts.path } : {}),
        repository,
        ...(branch ? { branch } : {}),
        ...(jiraSite ? { jiraSiteUrl: jiraSite } : {}),
        jiraTickets: snapshot.jiraTickets,
      });
      importedTaskIds.push(task.id);
      prOpsTaskIds.push(record.id);
      if (task.pr?.url) createdByPrUrl.set(task.pr.url, task.id);
    }

    for (const preview of plan.escalations) {
      if (preview.action !== "import" || !this.deps.inbox) continue;
      const esc = snapshot.escalations.find(
        (e: (typeof snapshot.escalations)[number]) =>
          e.id === preview.prOpsEscalationId,
      );
      if (!esc) continue;
      const held = inboxDedupeHold(
        await this.deps.inbox.list(),
        preview.dedupeKey,
      );
      if (held) continue;
      const linkedTask =
        preview.taskId ??
        (esc.pr_url ? createdByPrUrl.get(esc.pr_url.trim()) : undefined);
      const itemId = await this.deps.addInboxItem({
        kind: "pr-ops-escalation",
        source: "pr-ops",
        priority: true,
        title: preview.title,
        body: formatPrOpsEscalationBody(esc),
        dedupeKey: preview.dedupeKey,
        ...(linkedTask ? { taskId: linkedTask } : {}),
        buttons: linkedTask
          ? [
              {
                id: "open",
                label: "Open task",
                action: "openTask",
                with: { taskId: linkedTask },
              },
            ]
          : [],
      });
      importedEscalationItemIds.push(itemId);
      prOpsEscalationIds.push(esc.id);
    }

    let inboxItemId: string | undefined;
    if (importedTaskIds.length > 0 || importedEscalationItemIds.length > 0) {
      const summary = summarizePrOpsImport(
        importedTaskIds.length,
        importedEscalationItemIds.length,
        plan.skippedFinished,
      );
      inboxItemId = await this.deps.addInboxItem({
        kind: "import",
        source: "pr-ops",
        priority: false,
        title: summary.title,
        ...(summary.body ? { body: summary.body } : {}),
        buttons: [
          ...(importedTaskIds.length > 0
            ? [
                {
                  id: "show",
                  label: "Show on board",
                  action: "showBoard",
                  with: { taskIds: importedTaskIds },
                },
              ]
            : []),
          {
            id: "undo",
            label: "Undo import",
            action: "undoImport",
            with: { batchId },
          },
        ],
      });
    }

    if (importedTaskIds.length > 0 || importedEscalationItemIds.length > 0) {
      const batch: PrOpsImportBatch = {
        batchId,
        at,
        taskIds: importedTaskIds,
        escalationItemIds: importedEscalationItemIds,
        prOpsTaskIds,
        prOpsEscalationIds,
      };
      await this.deps.ledger.recordBatch(batch);
    }

    this.deps.logger.info(
      "import",
      `imported ${importedTaskIds.length} task(s), ${importedEscalationItemIds.length} escalation(s)`,
      { outcome: "ok" },
    );

    const result: ImportPrOpsResult = {
      dryRun: false,
      skippedFinished: plan.skippedFinished,
      tasks: plan.tasks,
      escalations: plan.escalations,
      importedTaskIds,
      importedEscalationItemIds,
      ...(inboxItemId ? { inboxItemId } : {}),
    };
    if (importedTaskIds.length > 0 || importedEscalationItemIds.length > 0) {
      result.batchId = batchId;
    }
    return result;
  }

  async removeBatchEscalations(batchId: string): Promise<void> {
    const batch = await this.deps.ledger.batch(batchId);
    if (!batch?.escalationItemIds.length || !this.deps.inbox) return;
    const now = this.deps.clock.now().toISOString();
    for (const id of batch.escalationItemIds) {
      await this.deps.inbox
        .update(id, (item: InboxItem) => ({
          ...item,
          resolvedAt: now,
          resolvedBy: "undo",
        }))
        .catch(() => {});
    }
  }
}
