// Human Sign & Push gate contracts (docs/pr-ops-port/sign-gate.md). Under
// `commitPolicy: "human-signs"` an author task stages its changes and
// proposes a commit message instead of committing; the user signs and
// pushes from a terminal pane in the task's worktree (where a 1Password /
// YubiKey signing prompt can appear). Plain types; git I/O in
// access/git-staging-access.ts, message files in
// access/commit-message-file-access.ts.

/**
 * Who commits a repository task's work: `agent` (the agent commits, pushes
 * and opens the draft PR) or `human-signs` (the agent only stages and
 * proposes a message; the user signs and pushes from the inbox).
 */
export type CommitPolicy = "agent" | "human-signs";

export const COMMIT_POLICIES: readonly CommitPolicy[] = [
  "agent",
  "human-signs",
];

/** `launch.commitPolicy` default when unset: today's behavior. */
export const DEFAULT_COMMIT_POLICY: CommitPolicy = "agent";

/** Inbox item `kind` of a "Ready to sign & push" item. */
export const SIGN_GATE_INBOX_KIND = "sign-and-push";

/** `CoreCommands.proposeCommit` input. */
export interface ProposeCommitInput {
  /** The proposed commit message (subject line, blank line, body). */
  message: string;
}

/** What the staged index holds (`git diff --cached --numstat` / `--stat`). */
export interface StagedSummary {
  files: number;
  insertions: number;
  deletions: number;
  /** `git diff --cached --stat` text, for display. */
  stat: string;
}

/** `CoreCommands.proposeCommit` result. */
export interface ProposeCommitResult {
  /** The "Ready to sign & push" inbox item. */
  inboxItemId: string;
  branch: string;
  staged: StagedSummary;
}

/**
 * What the `signAndPush` inbox button carries in `with` (set by core when
 * the item is made): enough to plan the pane and to notice the push.
 */
export interface SignAndPushButtonData {
  taskId: string;
  worktreePath: string;
  branch: string;
  messageFile: string;
  /** HEAD when the commit was proposed: a different HEAD that origin has means it was pushed. */
  headCommit: string;
  /** Open the editor on the message before committing (`git commit -e`). */
  edit?: boolean;
}

/**
 * `ResolveInboxItemResult.signAndPush`: what the frontend runs in a terminal
 * pane in the task's worktree. Core never commits; the item stays open until
 * core sees the pushed commit.
 */
export interface SignAndPushPlan {
  taskId: string;
  /** The task's worktree (the pane's cwd). */
  cwd: string;
  branch: string;
  messageFile: string;
  /** One shell line: `git commit -F <file> && git push -u origin <branch>`. */
  command: string;
}

/** Resource Access: git reads of a worktree's staged state (never writes). */
export interface GitStagingAccess {
  stagedSummary(worktreePath: string): Promise<StagedSummary>;
  /** HEAD's commit id. */
  headCommit(worktreePath: string): Promise<string>;
  /** The local remote-tracking `origin/<branch>` commit id; `undefined` when there is none. */
  remoteBranchCommit(
    worktreePath: string,
    branch: string,
  ): Promise<string | undefined>;
}

/** Resource Access: one proposed commit message file per task, outside the worktree. */
export interface CommitMessageFileAccess {
  /** Absolute path of the task's message file (deterministic per task id). */
  path(taskId: string): string;
  /** Write (replace) the task's message file; returns its absolute path. */
  write(taskId: string, message: string): Promise<string>;
  remove(taskId: string): Promise<void>;
}
