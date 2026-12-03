// Manager helper: the Human Sign & Push gate workflow
// (docs/pr-ops-port/sign-gate.md). An agent under `commitPolicy:
// "human-signs"` stages its changes and proposes a message (`proposeCommit`):
// this records the message file and posts the Priority "Ready to sign &
// push" inbox item. The item's Sign & push button only PLANS the commit
// (`plan`): the frontend runs it in a terminal pane in the task's worktree,
// where the user's signing key can prompt. The refresh sweep (`sweep`)
// notices the pushed commit, resolves the item and moves the task into its
// type's review stage, whose on-entry action opens or reuses the draft PR.
// Core never commits. Rules are the engine's (engines/sign-gate.ts); git and
// file I/O are the access layer's.

import type { InboxButton, InboxItem } from "../contracts/inbox.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task } from "../contracts/model.js";
import type {
  ConfigAccess,
  TaskStateAccess,
  WorkspaceBindingAccess,
} from "../contracts/services.js";
import type {
  CommitMessageFileAccess,
  GitStagingAccess,
  ProposeCommitInput,
  ProposeCommitResult,
  SignAndPushPlan,
} from "../contracts/sign-gate.js";
import {
  buildSignGateInboxItem,
  normalizeCommitMessage,
  proposeCommitRefusal,
  quoteShellArg,
  readSignAndPushData,
  resolveCommitPolicy,
  signAndPushPlan,
  signGateItemData,
  signGateProgress,
} from "../engines/sign-gate.js";
import { errorMessage } from "../utilities/timed.js";

const SHORT_SHA_LENGTH = 12;

export interface SignGateRuntimeDeps {
  tasks: Pick<TaskStateAccess, "getTask">;
  bindings: Pick<WorkspaceBindingAccess, "getBindingForTask">;
  config: Pick<ConfigAccess, "load">;
  staging: GitStagingAccess;
  messages: CommitMessageFileAccess;
  inbox: {
    list(): Promise<InboxItem[]>;
    add(fields: Omit<InboxItem, "id" | "createdAt">): Promise<InboxItem>;
    /** Mark resolved (`resolvedBy` when given) and tell frontends. */
    resolve(itemId: string, resolvedBy?: string): Promise<void>;
  };
  logger: CoreLogger;
  /**
   * Move the task into its type's review stage running the stage's on-entry
   * action (push + open or reuse the draft PR). Absent stage = no move.
   */
  enterReview(task: Task): Promise<void>;
}

/** `resolvedBy` of an item whose commit was seen pushed. */
export const SIGN_GATE_PUSHED = "pushed";
/** `resolvedBy` of an item a newer proposal replaced. */
export const SIGN_GATE_SUPERSEDED = "superseded";

export class SignGateRuntime {
  /** The running sweep, joined by a call made while it runs. */
  private sweeping: Promise<void> | undefined;

  constructor(private readonly deps: SignGateRuntimeDeps) {}

  async propose(
    taskId: string,
    input: ProposeCommitInput,
  ): Promise<ProposeCommitResult> {
    const message = normalizeCommitMessage(input?.message);
    const task = await this.deps.tasks.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const config = await this.deps.config.load();
    const policy = resolveCommitPolicy({
      repository: task.repositoryId
        ? config.repositories?.[task.repositoryId]
        : undefined,
      config,
    });
    const binding = await this.deps.bindings.getBindingForTask(taskId);
    const worktreePath = binding?.worktreePath;
    const refusal = proposeCommitRefusal({
      task,
      policy,
      ...(worktreePath ? { worktreePath } : {}),
    });
    if (refusal || !worktreePath || !task.branch) {
      throw new Error(refusal ?? "propose_commit is not available here.");
    }
    const branch = task.branch;
    const [staged, headCommit] = await Promise.all([
      this.deps.staging.stagedSummary(worktreePath),
      this.deps.staging.headCommit(worktreePath),
    ]);
    if (staged.files === 0) {
      throw new Error(
        "Nothing is staged: stage your changes with `git add` first, then propose the commit again.",
      );
    }
    const messageFile = await this.deps.messages.write(taskId, message);
    for (const item of await this.openItems(taskId)) {
      await this.deps.inbox.resolve(item.id, SIGN_GATE_SUPERSEDED);
    }
    const item = await this.deps.inbox.add(
      buildSignGateInboxItem({
        task,
        worktreePath,
        branch,
        message,
        messageFile,
        headCommit,
        staged,
      }),
    );
    this.deps.logger.info("git", `task ${taskId} proposed a commit to sign`, {
      branch,
      count: staged.files,
    });
    return { inboxItemId: item.id, branch, staged };
  }

  /**
   * A pressed `signAndPush` button: what the user's pane runs. Re-validates
   * the live task binding and message-file path before planning. Refuses when
   * the commit was already pushed or nothing is staged any more; a commit
   * made but not pushed (a failed push) plans the push alone.
   */
  async plan(item: InboxItem, button: InboxButton): Promise<SignAndPushPlan> {
    const data = readSignAndPushData(button.with);
    if (!data || (item.taskId && item.taskId !== data.taskId)) {
      throw new Error(`Inbox item ${item.id}: signAndPush needs its proposal`);
    }
    const [task, binding] = await Promise.all([
      this.deps.tasks.getTask(data.taskId),
      this.deps.bindings.getBindingForTask(data.taskId),
    ]);
    const expectedMessageFile = this.deps.messages.path(data.taskId);
    if (
      !task ||
      task.phase === "done" ||
      task.branch !== data.branch ||
      binding?.worktreePath !== data.worktreePath ||
      data.messageFile !== expectedMessageFile
    ) {
      throw new Error(
        `Proposal for ${data.branch} is stale or invalid: the task's worktree, branch, or message file no longer matches.`,
      );
    }
    const [headCommit, remoteCommit, staged] = await Promise.all([
      this.deps.staging.headCommit(data.worktreePath),
      this.deps.staging.remoteBranchCommit(data.worktreePath, data.branch),
      this.deps.staging.stagedSummary(data.worktreePath),
    ]);
    const progress = signGateProgress(data, {
      headCommit,
      ...(remoteCommit ? { remoteCommit } : {}),
    });
    if (progress === "pushed") {
      throw new Error(`${data.branch} is already pushed.`);
    }
    const plan = signAndPushPlan(data);
    if (progress === "committed") {
      return {
        ...plan,
        command: `git push -u origin ${quoteShellArg(data.branch)}`,
      };
    }
    if (staged.files === 0) {
      throw new Error(
        `Nothing is staged in ${data.worktreePath} any more: ask the agent to stage and propose again, or dismiss this item.`,
      );
    }
    return plan;
  }

  /** Resolve every open item whose commit was pushed and enter review. */
  sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    this.sweeping = this.runSweep().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    const items = await this.deps.inbox.list();
    for (const item of items) {
      const data = signGateItemData(item);
      if (!data) continue;
      try {
        const [headCommit, remoteCommit] = await Promise.all([
          this.deps.staging.headCommit(data.worktreePath),
          this.deps.staging.remoteBranchCommit(data.worktreePath, data.branch),
        ]);
        const progress = signGateProgress(data, {
          headCommit,
          ...(remoteCommit ? { remoteCommit } : {}),
        });
        if (progress !== "pushed") continue;
        await this.deps.inbox.resolve(item.id, SIGN_GATE_PUSHED);
        await this.deps.messages.remove(data.taskId);
        this.deps.logger.info(
          "git",
          `task ${data.taskId}: signed commit ${headCommit.slice(0, SHORT_SHA_LENGTH)} pushed`,
          { taskId: data.taskId, branch: data.branch },
        );
        const task = await this.deps.tasks.getTask(data.taskId);
        if (task && task.phase !== "done") await this.deps.enterReview(task);
      } catch (error) {
        this.deps.logger.warn(
          "git",
          `sign & push check failed for task ${data.taskId}`,
          { error: errorMessage(error) },
        );
      }
    }
  }

  private async openItems(taskId: string): Promise<InboxItem[]> {
    return (await this.deps.inbox.list()).filter(
      (item) => item.taskId === taskId && signGateItemData(item) !== undefined,
    );
  }
}
