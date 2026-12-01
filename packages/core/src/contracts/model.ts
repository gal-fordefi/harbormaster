// Domain model — phase 1 (foundation only). Ported and heavily pruned from
// pi-home's src/contracts/model.ts: no Beads issues, no PRs, no deployment
// pipelines, no terminal-multiplexer integration. Those return in later phases behind the same shapes
// where it makes sense.

import type { TaskImportInfo } from "./import.js";
import type { CommitPolicy } from "./sign-gate.js";
import type { TaskUsage } from "./usage.js";

export const STATE_VERSION = 1 as const;

/**
 * A harness-agnostic reasoning-effort level (Pi's `--thinking` values; other
 * adapters map or ignore it). See `/docs/new-task-composer.md`.
 */
export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** The harness every task ran on before tasks recorded one. */
export const DEFAULT_HARNESS_ID = "pi";

/** Permanent, repository-backed work vs. local-only scratch work. */
export type TaskKind = "task" | "temp_task";

/**
 * Legacy board column ids (before the phase rename, docs/language.md
 * "Persisted state"). Kept ONLY for the load-time migration and the legacy
 * dual-write in `access/json-task-state-access.ts`, plus the audit-log
 * readers; every other reader uses `Task.phase` / `Task.stage`.
 */
export type TaskState = "backlog" | "working" | "awaiting" | "done";

/**
 * Legacy: why a task sitting in the "awaiting" column was blocked. Replaced
 * by `Task.stage` + `stageInputs` + `environment`; kept for the migration
 * and the dual-write (older builds still read it).
 */
export type AwaitingKind =
  | { kind: "review" }
  | { kind: "slack"; permalink?: string }
  | { kind: "author-response" }
  | { kind: "deploy"; stageId: string; stageLabel: string };

/** Legacy awaiting kind id (the stage behavior ids reuse them). */
export type AwaitingKindId = AwaitingKind["kind"];

/**
 * Whose PR a task works on: `author` (the task's own PR) or `reviewer`
 * (someone else's PR the task reviews: it checks out the PR head branch and
 * never pushes or opens a PR).
 */
export type PullRequestRole = "author" | "reviewer";

/**
 * Pull-request linkage and GitHub review/merge snapshot for a task, as
 * refreshed by `CoreCommands.refresh()`. Ported and pruned from pi-home's
 * richer `PullRequestMeta` (src/contracts/model.ts): no Slack-thread or
 * multiplexer-specific fields, but the review/merge signal the rules need
 * (reviewDecision, head-tracking flags, merge commit) carries over.
 */
export interface TaskPullRequest {
  number: number;
  url?: string;
  state: "draft" | "open" | "merged" | "closed";
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";
  /** Whether an outstanding changes-requested review targets the current PR head. */
  changesRequestedOnHead?: boolean;
  /** Whether a human reviewer submitted feedback (COMMENTED or CHANGES_REQUESTED) on the current PR head. */
  humanFeedbackOnHead?: boolean;
  reviewRequested?: boolean;
  reviewSubmitted?: boolean;
  headRefOid?: string;
  /** The exact squash/merge commit that entered the destination branch, once merged. */
  mergeCommit?: { oid: string; targetBranch: string };
  /**
   * Set at task creation (reviewer tasks) or, when unset, from GitHub's
   * `viewerDidAuthor` on the first observation. Absent = author.
   */
  role?: PullRequestRole;
  /** The PR's `target-env:` tag (body line or label), normalized (`production`, `pre`, `staging`, `none`). */
  targetEnvironment?: string;
}

/**
 * One configured deploy environment of a repository (staging, production;
 * docs/language.md N3, "Environment"; formerly a deployment "stage"). An
 * environment without a hook is a manual gate: automations enter it but
 * nothing advances past it on its own. Ported from pi-home's
 * `DeploymentStageConfig`.
 */
export interface DeploymentStageConfig {
  id: string;
  label: string;
  /** Id of the event source that decides when this stage's wait is over (built-in: `version-endpoint`). */
  hook?: string;
  /** Opaque options the source reads (e.g. `{ url, hotfixScan, hotfixDepth }`). */
  options?: Record<string, unknown>;
  /** Extra names a target environment (`target-env: <name>`) matches this environment by (e.g. `["production"]` for `eu`). */
  aliases?: string[];
}

/** Declarative deployment pipeline for one repository, from the global config. */
export interface DeploymentPipeline {
  /** Display template with `{major}`/`{minor}`/`{patch}` placeholders; stored but not yet interpreted in this phase. */
  releaseBranch?: string;
  /** Ordered environments; a merged PR enters the first and lands (done) after the last. Config key `deployment.environments` (A13). */
  environments: DeploymentStageConfig[];
  /**
   * Legacy name of `environments` (the same array): config files written
   * before the rename say `stages`, and the other Mac may run an older
   * build, so the loader fills both and a write keeps both for the
   * transition. New code reads `environments`.
   */
  stages: DeploymentStageConfig[];
}

/** Per-repository settings from the global config, keyed by normalized repository id. */
export interface RepositoryConfig {
  deployment?: DeploymentPipeline;
  /**
   * Explicit primary-checkout override for a repository with several
   * checkouts under `codeRoot` (e.g. `widgets`, `widgets2`, `widgets3`). Validated
   * leniently at config-load time (must be a non-empty string); whether the
   * path is actually a known, non-linked-worktree checkout of this
   * repository is checked by `GitRepositoryAccess.discoverRepositories` at
   * discovery time, not here.
   */
  preferredCheckout?: string;
  /** Agent (harness id) for new tasks in this repository; overrides `GlobalConfig.launch.defaultHarness` (decision R8). */
  defaultHarness?: string;
  /** Permission bypass for launched tasks in this repository; overrides `GlobalConfig.launch.bypassPermissions` (decision R7). */
  bypassPermissions?: boolean;
  /** Who commits this repository's task work; overrides `GlobalConfig.launch.commitPolicy` (docs/pr-ops-port/sign-gate.md). */
  commitPolicy?: CommitPolicy;
}

/**
 * A user-configured "any CLI" agent (`GlobalConfig.agents.custom[]`): run
 * `command args... [prompt]` in the task's worktree. Status comes from OSC
 * 7501 / pid liveness only; it has no inbox glue, so messages to it are
 * refused up front (decision R3), and it has no model list.
 */
export interface CustomAgentConfig {
  /** Stable harness id stored on tasks (`Task.harness`); must not shadow a built-in (`pi`, `claude-code`). */
  id: string;
  /** Display label. */
  label: string;
  /** Executable (bare name looked up on PATH, or an absolute path). */
  command: string;
  args?: string[];
  /** How the task's first prompt is passed: appended as the last argument (default) or not at all. */
  promptArg?: "positional" | "none";
  /**
   * The text that starts a Plannotator code review in this agent's session
   * (docs/plannotator.md decision 4), e.g. `"!plannotator review {target}"`.
   * `{target}` is replaced by the PR URL for a PR review and by nothing for
   * local changes (surrounding whitespace collapsed); without `{target}`
   * the PR URL is appended. Absent = this agent cannot start a review.
   */
  reviewCommand?: string;
}

/**
 * One unit of work on the board. Permanent (`"task"`) and scratch
 * (`"temp_task"`) work share a shape in phase 1; pi-home's richer
 * WorkspaceBinding/TemporaryWorkspace split (issue linkage, PR state,
 * deployment awaiting context, completion cleanup bookkeeping) returns in
 * later phases once git/GitHub access is ported.
 */
export interface Task {
  id: string;
  kind: TaskKind;
  /**
   * Legacy column (docs/language.md "Rename impact"). Never set on a task
   * handed out by core: the access layer's load-time migration consumes it
   * and its dual-write regenerates it (with `awaiting`) from `phase` /
   * `stage` on every save, so a previous release still reads the file.
   */
  state?: TaskState;
  /** The phase of `stage` (docs/language.md N4). */
  phase: import("./stages.js").TaskPhase;
  /** The task's type (docs/language.md C2). */
  type: import("./stages.js").TaskTypeId;
  /** Id of the task's stage within its type. */
  stage: string;
  /** Inputs given on entering the current stage (e.g. `permalink`); cleared on leaving it. */
  stageInputs?: Record<string, string>;
  /** Deploy environment while in a `deploy`-behavior stage; cleared on leaving it. */
  environment?: import("./stages.js").TaskEnvironment;
  /** How a Done task ended; set on entering Done, cleared on leaving it. */
  outcome?: import("./stages.js").TaskOutcome;
  title: string;
  initialPrompt: string;
  /**
   * When `initialPrompt` was handed to the task's first harness session
   * (see `CoreCommands.claimInitialPrompt`); unset until then, so the prompt
   * kicks off exactly one session, never every re-opened pane.
   */
  initialPromptDeliveredAt?: string;
  /** Opaque repository identity; resolved against git access in a later phase. Normalized like "github.com/org/repo". */
  repositoryId?: string;
  /**
   * A non-git folder the task runs in place (no worktree, no branch); set
   * instead of `repositoryId`. See `/docs/new-task-composer.md` "Where".
   */
  folderPath?: string;
  /**
   * Ref the task's worktree branches off when it is started (any branch,
   * e.g. the parent's branch for stacked work); absent = the repository's
   * default branch.
   */
  baseRef?: string;
  /**
   * Agent harness this task runs on (e.g. `"pi"`); fixed for the task's
   * lifetime. Absent = `DEFAULT_HARNESS_ID` (tasks created before this
   * field existed).
   */
  harness?: string;
  /** Model for the task's first session; falls back to `GlobalConfig.launch.defaultModel`, then the harness default. */
  model?: string;
  /** Thinking level for the task's first session; absent = the harness default. */
  thinking?: ThinkingLevel;
  /**
   * The model the task's first session started with when the task chose
   * none (`model` unset): the configured default, else the harness's own
   * default at that moment. Recorded by `claimSessionLaunch`, for display.
   */
  sessionModel?: string;
  /** Working branch for this task's worktree, once bound. */
  branch?: string;
  /** Branch this task's work will land on (e.g. "main"). */
  targetBranch?: string;
  /**
   * The user's target deploy environment override (an environment id or
   * `production` / `pre` / `staging` / `none`; `CoreCommands.setTaskTargetEnvironment`).
   * Wins over the PR's `target-env:` tag; absent = the PR's tag, if any.
   */
  targetEnvironment?: string;
  /** Pull-request linkage, once opened; kept current by `CoreCommands.refresh()`. */
  pr?: TaskPullRequest;
  /** The task's Jira issue (key detected from branch / PR title / title), synced from the `jira` source by `refresh()`. */
  jira?: import("./jira.js").TaskJiraIssue;
  /** Opaque reference to a tracked issue, resolved in a later phase. */
  issueRef?: string;
  /**
   * Legacy: the pi-home id of a task imported by the (since removed)
   * pi-home migration tool. Kept so existing state files round-trip; nothing
   * sets it anymore.
   */
  pihomeIssueId?: string;
  /** Legacy (see `state`): derived from `stage` on save, consumed on load. */
  awaiting?: AwaitingKind;
  createdAt: string;
  updatedAt: string;
  stateChangedAt: string;
  /**
   * When the task first entered `working` (created started, started from
   * the backlog, launched, or a parked idea's reopen from Done); kept
   * through later moves and reopens. Absent on a task that never started
   * (parked, or Done straight from the backlog), and on tasks from before
   * this field existed.
   */
  startedAt?: string;
  completedAt?: string;
  /**
   * Off the board: a Done task the user archived (`CoreCommands.archiveTask`)
   * or one the refresh sweep archived after 7 days in Done. Only Done tasks
   * carry it; leaving Done (reopen, a move) clears it.
   */
  archivedAt?: string;
  lastError?: string;
  /**
   * Set for a `child`-launched task (see `CoreCommands.launchTask`): the
   * launching task's id; `createTask`'s `parentTaskId` and
   * `CoreCommands.setTaskParent` set (or clear) it too. Nested under the parent on the board; the parent
   * can poll it (`listChildren`) and a Done parent with active tasks below
   * it asks for confirmation (`toDone`'s `activeChildren` case). Trees nest
   * up to `GlobalConfig.launch.maxNestingDepth` levels (default 3; see
   * `/docs/task-trees.md`): `launchTask` refuses a `child` relation from a
   * task already at the max depth, `setTaskParent` moves a task with its
   * whole subtree and refuses a result deeper than the max or a cycle.
   */
  parentTaskId?: string;
  /**
   * Display-only provenance for a `standalone`-launched task: the task (if
   * any) whose session called `launchTask`. Unlike `parentTaskId` this
   * creates no lineage — no nesting, no Done confirmation, no polling.
   */
  launchedFromTaskId?: string;
  /**
   * Set by `continueAsType` (docs/language.md C8): the task whose
   * conversation this one continues. `sessionPath` is the source's latest
   * session file, forked into this task's first session launch and then
   * dropped (the fork happens once).
   */
  continuedFrom?: { taskId: string; sessionPath?: string };
  /** Present only for a task created by `launchTask`: its background-launch queue/run state. */
  launch?: TaskLaunch;
  /**
   * App-owned worktree housekeeping after a confirmed manual Done (see
   * `CoreCommands.toDone`): set when the user confirmed, kept current by
   * the refresh sweep's forced retries, cleared when the task leaves Done.
   */
  cleanup?: TaskCleanup;
  /**
   * Token usage summed over the task's harness sessions (docs/costs.md),
   * kept current by core on session-recorded / agent-finished / Done and a
   * one-shot backfill. Absent until first computed.
   */
  usage?: TaskUsage;
  /**
   * Set on a task brought in by `importItems` (docs/import.md): its import
   * batch (for `undoImport`) and sources. Optional, so older state files
   * load unchanged.
   */
  imported?: TaskImportInfo;
  /**
   * On hold (PR Ops' "Hold", `CoreCommands.setTaskHold`): the PR care
   * automations leave the task alone (no nudges, no moves). Absent = off.
   */
  hold?: boolean;
}

/**
 * Worktree cleanup the app owns for a Done task (`/docs/design-decisions.md`
 * "Blessed divergences", manual Done). `forced`: the user confirmed Done,
 * so the cleanup removes the worktree with force (dirty allowed) and deletes
 * the local branch; the refresh sweep retries it with backoff until it
 * succeeds (`completedAt`). `abandoned`: the user dismissed the "couldn't
 * clean up" inbox item; the sweep stops.
 */
export interface TaskCleanup {
  mode: "forced" | "abandoned";
  /** When the user confirmed Done. */
  requestedAt: string;
  /** Delete the task's local branch (merged, or the user confirmed the unmerged line). */
  deleteBranch?: boolean;
  /** Cleanup attempts that ran (the first one is `toDone`'s own). */
  attempts: number;
  lastAttemptAt?: string;
  /** The sweep's next forced retry is due at or after this time (backoff). */
  nextAttemptAt?: string;
  /** Why the last attempt failed; cleared on success. */
  lastError?: string;
  /** Everything is cleaned up (worktree removed, binding parked, branch deleted). */
  completedAt?: string;
  /** The worktree path being cleaned up (for "Open folder" after the binding parks). */
  worktreePath?: string;
}

/**
 * A `launchTask`-created task's background-launch state (see
 * `/docs/design-decisions.md "Launching tasks from an agent"`): queued until the app's launcher claims it
 * (`CoreCommands.claimPendingLaunches`), then started once its session pty
 * is actually running. `interrupted` means the app quit mid-turn; it clears
 * back to `started` on the task's next session launch
 * (`CoreCommands.claimSessionLaunch`), never auto-resuming on its own.
 */
export interface TaskLaunch {
  status: "queued" | "started" | "interrupted";
  requestedAt: string;
  startedAt?: string;
  interruptedAt?: string;
  /** Legacy: launched tasks recorded their model here before `Task.model` existed; still honored as a fallback. */
  model?: string;
  /**
   * Whether the launched session skips the agent's permission prompts
   * (decision R7), resolved when the launch was requested: the launch's own
   * choice, else `RepositoryConfig.bypassPermissions`, else
   * `GlobalConfig.launch.bypassPermissions` (default `true`). Applied only
   * when the app starts the task in the background; a pane the user opens
   * later on a cold task keeps the user's own permission settings.
   */
  bypassPermissions?: boolean;
}

/**
 * One cluster of tasks within a board column, grouped by the rules in
 * `engines/board-grouping.ts`. Manager-composed, never persisted.
 */
export interface BoardGroup {
  id: string;
  /** All tasks view: the stage the group's tasks sit in (with its type). */
  stageId?: string;
  typeId?: string;
  /** Short type label for the group's tag ("Dev", "Review", "Chat"). */
  typeLabel?: string;
  /** Heading of the group: the stage label (All tasks), or the deploy environment label (a type's deploy stage); unset when the column needs none. */
  primaryLabel?: string;
  /** Short repository name (last path segment), or "scratch" for repository-less tasks. */
  repoLabel?: string;
  tasks: Task[];
}

/** Manager-composed, never persisted: one board column and its grouped tasks in order. */
export interface BoardColumn {
  /** Column id: the phase (All tasks view) or the stage id (a type's view). */
  id: string;
  /** The phase (All tasks view) or the phase of the column's stage. */
  phase: import("./stages.js").TaskPhase;
  /** Set in a type's view: the stage this column shows. */
  stageId?: string;
  title: string;
  groups: BoardGroup[];
}

/**
 * Seam for the workspace a task runs in (worktree/branch/session). Phase 1
 * stores and round-trips these records but nothing yet populates them —
 * git-worktree and Pi-session access are phase 2.
 */
export interface WorkspaceBinding {
  id: string;
  taskId: string;
  /**
   * The task's live worktree. Cleared (binding kept) when `toDone` removes
   * the worktree, so the session identity below survives for a reopen —
   * pi-home parks its binding the same way instead of deleting it.
   */
  worktreePath?: string;
  branch?: string;
  /**
   * Harness session identity assigned by core before the task's first pane
   * launch (`claimSessionLaunch`), so every later pane reopens the same
   * conversation. pi-home's equivalent is the session file it creates up
   * front (`PiSessionAccess.create`) and stores as `sessionPath`.
   */
  sessionId?: string;
  /**
   * The persisted session file for `sessionId`, once the harness reported it
   * (`recordTaskSession`, called by the extension on session start).
   */
  sessionPath?: string;
  /** The previous cycle's session file, kept when a Done task is reopened (pi-home parity). */
  previousSessionPath?: string;
  /**
   * Set by `reopenTask`: the next pane launch forks this session file into
   * the new cycle's session instead of starting blank. Consumed (cleared) by
   * the first `claimSessionLaunch` that hands it out.
   */
  forkFromSessionPath?: string;
  detached: boolean;
  /**
   * A non-git scratch workspace (a `launchTask` task with `repository: {
   * none: true }`): `worktreePath` points at a plain directory under
   * `<stateDir>/scratch/<taskId>`, never a git worktree. `toDone` and the
   * done-cleanup retry sweep must never run worktree/branch git verbs
   * against it — they park the binding (clear `worktreePath`) and leave the
   * directory on disk, exactly like a git worktree binding minus the git
   * removal.
   */
  scratch?: boolean;
  /**
   * A user folder the task runs in place (a `folderPath` task):
   * `worktreePath` is that folder itself. Like `scratch`, never touched by
   * git verbs, and never deleted: Done/delete only park the binding.
   */
  inPlace?: boolean;
  /**
   * An imported worktree Harbormaster did not create (docs/import.md
   * decision I9): Done, Archive, the 7-day sweep, rules and undo never
   * remove the folder or delete its branch; they only release the task's
   * hold on the session. Removing it is the explicit
   * `removeExternalWorktree`. Enforced in core's cleanup, not the UI.
   */
  external?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** How an agent process is attached to a task's session. */
export type PresenceMode = "interactive" | "headless";

/** Terminal outcome of one headless run, self-reported or implicit. */
export interface PresenceOutcome {
  status: "done" | "blocked" | "unreported";
  note?: string;
  at: string;
  /** One-shot toast already delivered for this outcome. */
  notified?: boolean;
}

/**
 * Liveness record for one agent process attached to a task session. Ported
 * from pi-home's presence registry with the Pi-specific multiplexer
 * location field dropped (the app owns pane focus directly).
 */
export interface PresenceRecord {
  taskId: string;
  sessionPath: string;
  pid: number;
  mode: PresenceMode;
  startedAt: string;
  heartbeatAt: string;
  /** Runner log file for headless runs. */
  logPath?: string;
  /** Whether an agent turn is running right now. */
  runningTurn?: boolean;
  /**
   * Self-reported done/blocked verdict from `report_status`
   * while the process is STILL LIVE (see `PresenceAccess.reportOutcome`):
   * recorded without ending the attachment, so the task stays live ("your
   * move" for a finished/blocked child) and the card can show the note as
   * a secondary line. Cleared when the next turn starts (`setTurnActive`
   * with `running: true`) — a stale verdict from before the user's reply
   * must never linger. Unrelated to `ended`, which keeps its original
   * meaning: the process is gone.
   */
  outcome?: { status: "done" | "blocked"; note?: string; at: string };
  /** Present once the attachment ended; absence + fresh heartbeat = live. */
  ended?: PresenceOutcome;
  /**
   * The program's last OSC 7501 report (decision #18), as recorded by
   * `CoreCommands.reportPresence`. `runningTurn` is derived from it
   * (`working`); `blocked` is "your move", `error` carries a warning.
   * These are the protocol's own state names: its `working` is what
   * Harbormaster calls a *running* agent (decision #19), unrelated to the
   * In progress column.
   */
  status?: {
    state: "idle" | "working" | "blocked" | "done" | "error";
    message?: string;
    at: string;
  };
}

/** Per-source settings (`config.sources.<id>`). */
export interface SourceConfig {
  /** `false` turns the source off (no polling, no events). */
  enabled?: boolean;
  /** Validated against the source's `settingsSchema`. */
  settings?: Record<string, unknown>;
}

/**
 * Global per-user configuration. Board automation itself is the rules
 * engine (`<stateDir>/rules/`); this file only holds the kill switch and
 * source settings.
 */
export interface GlobalConfig {
  /** Global kill switch for rule-driven board automation. */
  automation: boolean;
  /** Event-source settings keyed by source id (see `contracts/rules.ts`). */
  sources?: Record<string, SourceConfig>;
  /** Folder containing all repository checkouts (absolute; "~" expanded on load). */
  codeRoot?: string;
  /** Git namespace for new task branches (e.g. "alice/"); may be empty. */
  branchPrefix?: string;
  /** Per-repository settings (deployment pipelines today), keyed by normalized repository id. */
  repositories?: Record<string, RepositoryConfig>;
  /** Background-task-launch settings (see `/docs/design-decisions.md "Launching tasks from an agent"`). */
  launch?: {
    maxConcurrent?: number;
    /** Deepest task tree a launch or re-parent may build, 1 to 4 (a top-level task is depth 1; 1 = no children); absent = `DEFAULT_LAUNCH_MAX_NESTING_DEPTH`. */
    maxNestingDepth?: number;
    /** Applies only to tasks on the default agent (`defaultHarness`); other agents start on their own default. */
    defaultModel?: string;
    /** Agent (harness id) for new tasks (decision R8); absent = `DEFAULT_HARNESS_ID`. */
    defaultHarness?: string;
    /** Type of the task "+ New task" opens the composer on (docs/language.md N9); absent = `DEFAULT_TASK_TYPE_ID` (`development`). */
    defaultType?: string;
    /** Launched (background) tasks skip permission prompts (decision R7); absent = `DEFAULT_LAUNCH_BYPASS_PERMISSIONS`. */
    bypassPermissions?: boolean;
    /** Who commits repository task work (docs/pr-ops-port/sign-gate.md); absent = `DEFAULT_COMMIT_POLICY` (`agent`). */
    commitPolicy?: CommitPolicy;
    /** Reviewer launches get the multi-lens review instructions (docs/pr-ops-port/reviewers.md); absent = `DEFAULT_LAUNCH_MULTI_LENS_REVIEW`. */
    multiLensReview?: boolean;
  };
  /** Agents beyond the built-in Pi and Claude Code. */
  agents?: { custom?: CustomAgentConfig[] };
  /** Task-messaging settings (see `/docs/task-messaging.md`); defaults apply at read time. */
  messaging?: {
    parentReplyTimeoutMinutes?: number;
    loopCap?: number;
    /** Which task → task sends skip approval (see `MessageDirectRoutes`); absent = `DEFAULT_MESSAGE_DIRECT_ROUTES`. */
    directRoutes?: MessageDirectRoutes;
  };
  /**
   * Inbox settings (docs/release-plan.md "Inbox"). `priorityFilter` is an
   * optional CEL expression over `item` (`kind`, `source`, `taskId`,
   * `repo`, `priority`) that decides the Priority / Other tab; absent =
   * each producer's default.
   */
  inbox?: { priorityFilter?: string };
  /** ISO time the first-run wizard was finished (`CoreCommands.completeOnboarding`); absent = show it. */
  onboardingCompletedAt?: string;
  /**
   * Agent sessions also get the host's open-url handler as `BROWSER`, so
   * every browser open (dev servers, `gh pr view --web`, ...) lands in the
   * app (docs/plannotator.md decision 6). Plannotator itself is wired
   * through `PLANNOTATOR_BROWSER` regardless. Default `false`.
   */
  captureAgentBrowser: boolean;
  /** Terminal pane settings (docs/settings.md S11); `fontSize` absent = `DEFAULT_TERMINAL_FONT_SIZE`. */
  terminal?: { fontSize?: number; screenReader?: boolean };
  /** Desktop notifications (S11); `enabled` absent = on. `HARBORMASTER_NOTIFICATIONS=off` still wins. */
  notifications?: { enabled?: boolean };
}

/** `launch.maxConcurrent` default when unset: launched tasks whose agent is *running* (see `GlobalConfig.launch`). */
export const DEFAULT_LAUNCH_MAX_CONCURRENT = 6;

/** `launch.maxNestingDepth` default when unset (docs/task-trees.md decision 7): children and grandchildren. */
export const DEFAULT_LAUNCH_MAX_NESTING_DEPTH = 3;

/** `launch.maxNestingDepth` bounds (inclusive). */
export const MIN_LAUNCH_MAX_NESTING_DEPTH = 1;
export const MAX_LAUNCH_MAX_NESTING_DEPTH = 4;

/** `launch.bypassPermissions` default (decision R7): launched tasks skip permission prompts. */
export const DEFAULT_LAUNCH_BYPASS_PERMISSIONS = true;

/** `messaging.parentReplyTimeoutMinutes` default: how long a child's question may wait on its parent (counted from delivery) before the child shows amber. */
export const DEFAULT_PARENT_REPLY_TIMEOUT_MINUTES = 30;

/** `messaging.loopCap` default: directly delivered task → task messages per pair (both directions) since the user last typed into either task. */
export const DEFAULT_MESSAGE_LOOP_CAP = 8;

/**
 * `messaging.directRoutes` (docs/task-trees.md decision 1): which task → task
 * sends skip the user's approval. A task and its own parent are always
 * direct; `parent-and-child` allows nothing more, `same-task-tree` any two
 * tasks under the same top-level task, `any-task` any two tasks.
 */
export type MessageDirectRoutes =
  | "parent-and-child"
  | "same-task-tree"
  | "any-task";

/** Every `messaging.directRoutes` value, narrowest first. */
export const MESSAGE_DIRECT_ROUTES: readonly MessageDirectRoutes[] = [
  "parent-and-child",
  "same-task-tree",
  "any-task",
];

/** `messaging.directRoutes` default. */
export const DEFAULT_MESSAGE_DIRECT_ROUTES: MessageDirectRoutes =
  "same-task-tree";

/** Written to a fresh config file. Automation rules live in `<stateDir>/rules/rules.yaml`. */
export const defaultGlobalConfig = (): GlobalConfig => ({
  automation: true,
  captureAgentBrowser: false,
});

/** One piece of a harness's Plannotator setup (docs/plannotator.md "Minimum versions"). */
export interface ReviewSupportPiece {
  id:
    | "binary"
    | "pi-extension"
    | "claude-plugin"
    | "claude-skill"
    | "claude-code"
    | "codex-skill";
  label: string;
  /** semver when found (versioned pieces only) */
  installed?: string;
  /** Absent for a presence-only piece (`claude-skill`, `codex-skill`): found = ready. */
  minimum?: string;
  state: "ready" | "missing" | "outdated";
  /** the exact shell command */
  fix: string;
}

/** One harness's Plannotator status: the worst of its pieces; `unsupported` without any. */
export interface ReviewSupportHarness {
  /** adapter id */
  harness: string;
  /** The adapter's display label (e.g. "Claude Code", a custom agent's label). */
  label?: string;
  state: "ready" | "missing" | "outdated" | "unsupported";
  pieces: ReviewSupportPiece[];
  /** For `unsupported`: the harness's own reason, when it states one (`HarnessDescriptor.reviewUnavailableReason`). */
  reason?: string;
}

/** Per-harness Plannotator status (`CoreCommands.reviewSupport`). */
export interface ReviewSupport {
  harnesses: ReviewSupportHarness[];
  checkedAt: string;
}

/**
 * One In progress task's worktree state from the last refresh pass
 * (`CoreCommands.listWorktreeStatus`). `checkedAt` is when git last
 * answered: a `git status` that timed out keeps the previous entry.
 */
export interface WorktreeStatus {
  /** Uncommitted changes (`git status --porcelain`: staged, unstaged or untracked). */
  dirty: boolean;
  /** ISO time of the `git status` this value came from. */
  checkedAt: string;
}

/** A task's workspace binding as `getTaskWorkspace` returns it. */
export interface TaskWorkspace extends WorkspaceBinding {
  /**
   * Whether the worktree has uncommitted changes (`git status
   * --porcelain`), for the "ready to review" hint. Absent for a scratch or
   * parked workspace, or when git could not be read.
   */
  dirty?: boolean;
}
