// Engine: the Human Sign & Push gate's rules (docs/pr-ops-port/sign-gate.md).
// Pure: which commit policy applies, what a "Ready to sign & push" inbox
// item says and carries, the shell line the user's pane runs, and whether a
// proposal was signed and pushed. No I/O; the workflow is
// manager/sign-gate-runtime.ts.

import type { InboxButton, InboxItem } from "../contracts/inbox.js";
import type {
  GlobalConfig,
  RepositoryConfig,
  Task,
} from "../contracts/model.js";
import {
  type CommitPolicy,
  DEFAULT_COMMIT_POLICY,
  SIGN_GATE_INBOX_KIND,
  type SignAndPushButtonData,
  type SignAndPushPlan,
  type StagedSummary,
} from "../contracts/sign-gate.js";

/** `repositories.<id>.commitPolicy`, else `launch.commitPolicy`, else `agent`. */
export function resolveCommitPolicy(input: {
  repository?: RepositoryConfig | undefined;
  config: GlobalConfig;
}): CommitPolicy {
  return (
    input.repository?.commitPolicy ??
    input.config.launch?.commitPolicy ??
    DEFAULT_COMMIT_POLICY
  );
}

/** Longest proposed message accepted (a commit message, not a document). */
export const MAX_COMMIT_MESSAGE_CHARS = 20_000;

/** The message as it will be committed (trailing whitespace trimmed); throws when unusable. */
export function normalizeCommitMessage(message: unknown): string {
  if (typeof message !== "string") throw new Error("message must be a string");
  const trimmed = message.replace(/\s+$/u, "").replace(/^\s*\n/u, "");
  if (!trimmed.trim()) throw new Error("message must not be empty");
  if (trimmed.length > MAX_COMMIT_MESSAGE_CHARS) {
    throw new Error(
      `message is too long (${trimmed.length} characters, max ${MAX_COMMIT_MESSAGE_CHARS})`,
    );
  }
  return trimmed;
}

/** Why a task cannot propose a commit, or `undefined` when it can. */
export function proposeCommitRefusal(input: {
  task: Task;
  policy: CommitPolicy;
  worktreePath?: string;
}): string | undefined {
  const { task } = input;
  if (task.pr?.role === "reviewer") {
    return "A reviewer task never commits: there is nothing to propose.";
  }
  if (!task.repositoryId || !task.branch) {
    return "propose_commit needs a repository task with a branch.";
  }
  if (!input.worktreePath) {
    return `No worktree is bound for task ${task.id}.`;
  }
  if (task.phase === "done") return "The task is already done.";
  if (input.policy !== "human-signs") {
    return 'This repository\'s commit policy is "agent": commit and push yourself.';
  }
  return undefined;
}

/** POSIX single-quoting for one shell word. */
export function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The line the user's pane runs: commit with the proposed message (opening
 * the editor on it first with `edit`), then push the branch. Committing in
 * the user's own shell lets git's signing program prompt (Touch ID,
 * YubiKey) as it would in any terminal.
 */
export function signAndPushCommand(input: {
  messageFile: string;
  branch: string;
  edit?: boolean;
}): string {
  const commit = input.edit
    ? `git commit -e -F ${quoteShellArg(input.messageFile)}`
    : `git commit -F ${quoteShellArg(input.messageFile)}`;
  return `${commit} && git push -u origin ${quoteShellArg(input.branch)}`;
}

/** The plan for a pressed `signAndPush` button. */
export function signAndPushPlan(data: SignAndPushButtonData): SignAndPushPlan {
  return {
    taskId: data.taskId,
    cwd: data.worktreePath,
    branch: data.branch,
    messageFile: data.messageFile,
    command: signAndPushCommand(data),
  };
}

/** A `signAndPush` button's `with`, validated; `undefined` when malformed. */
export function readSignAndPushData(
  value: Record<string, unknown> | undefined,
): SignAndPushButtonData | undefined {
  if (!value) return undefined;
  const text = (key: string): string | undefined =>
    typeof value[key] === "string" && value[key]
      ? (value[key] as string)
      : undefined;
  const taskId = text("taskId");
  const worktreePath = text("worktreePath");
  const branch = text("branch");
  const messageFile = text("messageFile");
  const headCommit = text("headCommit");
  if (!taskId || !worktreePath || !branch || !messageFile || !headCommit) {
    return undefined;
  }
  return {
    taskId,
    worktreePath,
    branch,
    messageFile,
    headCommit,
    ...(value.edit === true ? { edit: true } : {}),
  };
}

/** One staged file count line: "3 files changed, +10 −2". */
export function stagedSummaryLine(staged: StagedSummary): string {
  return `${staged.files} file${staged.files === 1 ? "" : "s"} changed, +${staged.insertions} −${staged.deletions}`;
}

/** Input of {@link buildSignGateInboxItem}. */
export interface SignGateItemInput {
  task: Pick<Task, "id" | "title" | "repositoryId" | "branch" | "pr">;
  worktreePath: string;
  branch: string;
  message: string;
  messageFile: string;
  headCommit: string;
  staged: StagedSummary;
}

/**
 * The "Ready to sign & push" inbox item (Priority): repository, branch, PR,
 * staged diffstat and the proposed message, with Sign & push, Edit message
 * & sign, Open task and Dismiss. The two sign buttons carry everything the
 * plan and the completion check need.
 */
export function buildSignGateInboxItem(
  input: SignGateItemInput,
): Omit<InboxItem, "id" | "createdAt"> {
  const data: SignAndPushButtonData = {
    taskId: input.task.id,
    worktreePath: input.worktreePath,
    branch: input.branch,
    messageFile: input.messageFile,
    headCommit: input.headCommit,
  };
  const pr = input.task.pr;
  const lines = [
    `**Repository:** ${input.task.repositoryId ?? "—"}`,
    `**Branch:** \`${input.branch}\``,
    `**Pull request:** ${pr ? `#${pr.number}${pr.url ? ` (${pr.url})` : ""}` : "none yet (a draft opens after the push)"}`,
    `**Staged:** ${stagedSummaryLine(input.staged)}`,
    "",
    "```",
    input.staged.stat || "(no diffstat)",
    "```",
    "",
    "**Proposed commit message:**",
    "",
    "```",
    input.message,
    "```",
    "",
    "Sign & push runs `git commit` and `git push` in a terminal in the task's worktree, so your signing key can prompt. Edit message & sign opens your git editor on the message first.",
  ];
  const buttons: InboxButton[] = [
    {
      id: "sign-and-push",
      label: "Sign & push",
      action: "signAndPush",
      with: { ...data },
    },
    {
      id: "edit-and-sign",
      label: "Edit message & sign",
      action: "signAndPush",
      with: { ...data, edit: true },
    },
    {
      id: "open",
      label: "Open task",
      action: "openTask",
      with: { taskId: input.task.id },
    },
    { id: "dismiss", label: "Dismiss", action: "dismiss" },
  ];
  return {
    kind: SIGN_GATE_INBOX_KIND,
    source: "harbormaster",
    priority: true,
    title: `Ready to sign & push: ${input.task.title}`,
    body: lines.join("\n"),
    buttons,
    taskId: input.task.id,
  };
}

/** The proposal data of an open "Ready to sign & push" item, from its first sign button. */
export function signGateItemData(
  item: InboxItem,
): SignAndPushButtonData | undefined {
  if (item.kind !== SIGN_GATE_INBOX_KIND || item.resolvedAt) return undefined;
  const button = item.buttons.find((b) => b.action === "signAndPush");
  return readSignAndPushData(button?.with);
}

/** What the worktree says about a proposal. */
export interface SignGateObservation {
  headCommit: string;
  /** `origin/<branch>` as the worktree's remote-tracking ref knows it. */
  remoteCommit?: string;
}

/**
 * `pushed`: a new HEAD that origin has (the user signed and pushed);
 * `committed`: a new HEAD not pushed yet (still waiting); `pending`: HEAD
 * unchanged.
 */
export type SignGateProgress = "pending" | "committed" | "pushed";

export function signGateProgress(
  data: Pick<SignAndPushButtonData, "headCommit">,
  observed: SignGateObservation,
): SignGateProgress {
  if (observed.headCommit === data.headCommit) return "pending";
  return observed.remoteCommit === observed.headCommit ? "pushed" : "committed";
}
