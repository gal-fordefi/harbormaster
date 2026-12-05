// Automations contracts (docs/automations.md, docs/language.md N6, N7):
// board automation as event → condition → action. A **source** produces
// **events** (CloudEvents 1.0 envelopes), an **automation** has an event
// filter (`on`), a **condition** (`if`, CEL or a JS escape hatch) and
// **actions** (`do`). Automations live in a type's file
// (`automations/types/<id>.yaml`) or in General (`general.yaml`). Plain types
// only; the engine lives in engines/automations/, the tick in
// manager/automations-runtime.ts, persistence in access/.
//
// This file replaces `contracts/rules.ts`, which now only re-exports it with
// the pre-rename names as deprecated aliases.

import type { ErrorSignalAccess } from "./errors.js";
import type { PullRequestCheckContext } from "./github.js";
import type { JiraIssue, JiraSite } from "./jira.js";
import type {
  PullRequestRole,
  TaskKind,
  TaskPullRequest,
  TaskState,
} from "./model.js";
import type { ReviewRequestHit } from "./reviewers.js";
import type { SlackAccess } from "./slack.js";
import type {
  TaskEnvironment,
  TaskOutcome,
  TaskPhase,
  TaskTypeDefinition,
  TaskTypeId,
} from "./stages.js";

// --- Events -------------------------------------------------------------

/**
 * A CloudEvents 1.0 JSON envelope. `source` is the producing source id
 * (`github`, `version-endpoint`, `harbormaster`, or an addon's id);
 * `source` + `id` dedupes. `subject` is `task/<id>` when the event is about
 * a task, absent (or another subject form) otherwise.
 */
export interface CloudEvent<T = unknown> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  subject?: string;
  /** ISO timestamp. */
  time: string;
  datacontenttype?: "application/json";
  data?: T;
}

/** Payload of a snapshot-diff `<source>.<entity>.<field>Changed` event. */
export interface FieldChange {
  from: unknown;
  to: unknown;
}

// --- Sources ------------------------------------------------------------

/** JSON Schema object (draft-07), kept opaque at the type level. */
export type JsonSchema = Record<string, unknown>;

/**
 * The current facts about one subject as a source sees it. Core diffs each
 * new snapshot against the persisted previous one into
 * `<source>.<entity>.<field>Changed` ({from, to}) plus
 * `<source>.<entity>.appeared` / `.disappeared` events.
 */
export interface Snapshot {
  /** `task/<id>` for task-bound facts; any stable string otherwise (e.g. `repo/<id>/stage/<stage>`). */
  subject: string;
  /** Event-type segment: `github` + `pr` → `github.pr.*`. */
  entity: string;
  /** JSON-serializable facts; one key per diffable field. */
  facts: Record<string, unknown>;
  /**
   * The source could not observe this subject this time (an API error):
   * keep the previous facts, emit nothing. `facts` is ignored.
   */
  stale?: boolean;
}

/** An event a source pushes natively (`subscribe`); core fills the envelope. */
export interface SourceEmit {
  type: string;
  /** Source-scoped id used for dedupe; generated when absent. */
  id?: string;
  subject?: string;
  time?: string;
  data?: unknown;
}

/** One configured deploy environment as automations and sources see it. */
export interface AutomationEnvironmentView {
  id: string;
  label: string;
  /** Source id that decides when this environment's wait is over (absent = manual gate). */
  hook?: string;
  options: Record<string, unknown>;
}

/** A repository as automations and sources see it (`repo` in CEL). */
export interface AutomationRepoView {
  id: string;
  /** `environments` was `stages` before the language rename (rejected with a pointer). */
  deployment: { environments: AutomationEnvironmentView[] };
}

/**
 * A task as automations and sources see it (`task` in CEL). Absent fields are
 * `null`, never missing. `state` / `awaiting` are gone (docs/automations.md
 * A8): `phase`, `type`, `stage`, `stageInputs`, `environment`, `outcome`.
 */
export interface AutomationTaskView {
  id: string;
  title: string;
  kind: TaskKind;
  /** `backlog` | `in-progress` | `waiting` | `done`. */
  phase: TaskPhase;
  /** The task's type id (`development`, `review`, `chat`, a user type). */
  type: TaskTypeId;
  /** The task's stage id within its type (`in-review`). */
  stage: string;
  /** Inputs given on entering the stage (`{ permalink }`), `{}` when none. */
  stageInputs: Record<string, string>;
  /** The deploy environment while in a deploy stage, `null` otherwise. */
  environment: TaskEnvironment | null;
  /**
   * Where the task's deployment ends: a `repo.deployment.environments` id,
   * `"none"` (no deployment after merge), or `null` (no target, or one no
   * environment matches: the whole pipeline). The task's override wins
   * over its PR's `target-env:` tag.
   */
  targetEnvironment: string | null;
  /** `completed` | `dropped` for a Done task, `null` otherwise. */
  outcome: TaskOutcome | null;
  branch: string | null;
  /** Repository id (`github.com/org/repo`), `null` for repository-less tasks. */
  repository: string | null;
  /** The task's PR with its `role` resolved (`author` unless known otherwise), `null` without one. */
  pr: (TaskPullRequest & { role: PullRequestRole }) | null;
  parentTaskId: string | null;
  createdAt: string;
  /** ISO time the task last changed phase (was `stateChangedAt`). */
  phaseChangedAt: string;
  /** The user put the task on hold (`setTaskHold`): PR care leaves it alone. */
  hold: boolean;
}

/** I/O a built-in or addon source may use; core wires these to its access layer. */
export interface SourceServices {
  github: {
    /**
     * The PR status this refresh tick observed for a task: `undefined` when
     * it was not observed (lookup failed or not a candidate), `{ status:
     * undefined }` when it has no PR.
     */
    observed(taskId: string): { status?: SourcePullRequestFacts } | undefined;
    /** Whether `ancestorOid` is contained in `descendantOid` (memoized). */
    containsCommit(
      repositoryId: string,
      ancestorOid: string,
      descendantOid: string,
    ): Promise<boolean>;
    /** Newest-first commits reachable from `startOid` (memoized; ≤ 100). */
    commitLog(
      repositoryId: string,
      startOid: string,
      limit: number,
    ): Promise<Array<{ oid: string; subject: string }>>;
    /** Open PRs matching a GitHub search query (`review-requested:@me`, `mentions:@me`); absent when the backend cannot search. */
    searchPullRequests?(query: string): Promise<SearchedPullRequest[]>;
    /** Open PRs requesting the viewer's review, with how they asked (the `reviewRequest` filters); absent = the plain search. */
    searchReviewRequests?(): Promise<ReviewRequestHit[]>;
  };
  http: {
    /** GET a small text document (cached ~5 minutes per URL). */
    fetchText(url: string): Promise<string>;
  };
  /**
   * Live per-task observations behind the `harbormaster` source's `agent`
   * and `worktree.dirty` facts (docs/plannotator.md "Rules surface").
   * Absent in hand-built runtimes (the facts are then omitted).
   */
  tasks?: {
    /** What the task's agent is doing (`working` / `idle` / `your-move` / `error` / `stopped`); throws when presence cannot be read. */
    agent(taskId: string): Promise<string>;
    /** Uncommitted changes in the task's git worktree; `undefined` without one; throws when git cannot be read. */
    worktreeDirty(taskId: string): Promise<boolean | undefined>;
  };
  /**
   * Slack Web API reads behind the `slack` source (docs/pr-ops-port/slack.md).
   * Absent in hand-built runtimes; `hasToken()` is false until the user
   * stores a token.
   */
  slack?: Pick<SlackAccess, "hasToken" | "whoAmI" | "threadReplies">;
  /** Harbormaster's own logs behind the `errors` source; absent in hand-built runtimes (the source then reports nothing). */
  errors?: ErrorSignalAccess;
  /** Jira Cloud reads behind the `jira` source; absent in hosts without Jira access (the source then warns once). */
  jira?: {
    issue(site: JiraSite, key: string): Promise<JiraIssue | undefined>;
    /** Returns whether a `jiraApply` asked for a fresh poll since the last call, clearing the flag. */
    consumePollRequest?(): boolean;
  };
}

/** What the github source reads per observed PR (a superset of `PullRequestStatus`). */
export interface SourcePullRequestFacts {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  reviewDecision?: string;
  changesRequestedOnHead?: boolean;
  humanFeedbackOnHead?: boolean;
  reviewRequested: boolean;
  reviewSubmitted: boolean;
  /** A human other than the author submitted a review (bots excluded, unlike `reviewSubmitted`). */
  humanReviewSubmitted?: boolean;
  headRefOid?: string;
  mergeCommit?: { oid: string; targetBranch?: string };
  mergedAt?: string;
  closed?: boolean;
  author?: string;
  viewerIsAuthor?: boolean;
  checks?: string;
  unresolvedThreads?: number;
  lastAuthorActivityAt?: string;
  lastReviewerActivityAt?: string;
  /** PR description, read for its `target-env:` tag and blocker lines (never a fact itself). */
  body?: string;
  labels?: string[];
  /** The PR's title, when the lookup reported it (the `jira` source reads issue keys from it; PR care reads blocker patterns). */
  title?: string;
  mergeable?: "mergeable" | "conflicting" | "unknown";
  checkContexts?: readonly PullRequestCheckContext[];
  failingChecks?: string[];
  failingRunIds?: string[];
  unresolvedThreadsUntouched?: number;
}

/** One PR from a GitHub search (unbound github facts). */
export interface SearchedPullRequest {
  /** `github.com/org/repo` */
  repository: string;
  number: number;
  url: string;
  title: string;
  author?: string;
  updatedAt?: string;
  isDraft?: boolean;
}

/** Everything a source's `snapshot` / `subscribe` is handed. */
export interface SourceContext {
  now(): Date;
  /** Every non-archived task. */
  tasks: readonly AutomationTaskView[];
  /** Configured repositories (with their deployment pipelines). */
  repositories: readonly AutomationRepoView[];
  /** `config.sources.<id>.settings`, validated against `settingsSchema` (empty when unset). */
  settings: Readonly<Record<string, unknown>>;
  /** The previous snapshot core persisted for this source. */
  previous: readonly Snapshot[];
  /** The cursor this source persisted last time (`setCursor`), if any. */
  cursor: unknown;
  setCursor(cursor: unknown): void;
  services: SourceServices;
  /** Report a problem observing something (surfaces as a refresh warning). */
  warn(message: string): void;
  /**
   * Another source's facts for `subject` as it reported them this tick;
   * `undefined` when that source has not polled yet this tick (built-ins
   * run in `builtinSources` order), is off, or does not know the subject.
   * Absent in hand-built contexts.
   */
  factsOf?(
    sourceId: string,
    subject: string,
  ): Record<string, unknown> | undefined;
}

/**
 * An event source. Built-in sources (`harbormaster`, `github`,
 * `version-endpoint`) and addon sources share this shape.
 */
export interface Source {
  id: string;
  /** Friendly name for the Settings page (defaults to `id`). */
  title?: string;
  /** ms between snapshot polls; `0` = every refresh tick; absent = push only. */
  interval?: number;
  snapshot?(ctx: SourceContext): Promise<Snapshot[]>;
  /** Native push (webhooks, sockets); returns the unsubscribe. */
  subscribe?(emit: (event: SourceEmit) => void, ctx: SourceContext): () => void;
  /** JSON Schema for `config.sources.<id>.settings`. */
  settingsSchema?: JsonSchema;
}

// --- Automations --------------------------------------------------------

/** One `do` entry as written in YAML. */
export interface AutomationActionSpec {
  /** `move` | `inbox` | `createTask` | `message`, or `js:./file.mjs#fn`. */
  action: string;
  with?: Record<string, unknown>;
  /** 1-based line in the automations file. */
  line?: number;
}

/** How an automation's `if` reads, computed at parse time. */
export type AutomationConditionView =
  /** No `if`. */
  | { kind: "always" }
  /** Parsed OK. */
  | { kind: "cel"; source: string; outline: CelOutline }
  | { kind: "cel-invalid"; source: string; error: string }
  /** `js:./file.mjs#fn`. */
  | { kind: "js"; ref: string };

/**
 * Structure-only outline of a CEL expression: top-level `&&` chains become
 * `all`, `||` chains become `any` (same-operator chains flattened, parens
 * respected); everything else is a `leaf` whose `text` is a verbatim slice
 * of `source` (whitespace collapsed). Never paraphrases.
 */
export type CelOutline =
  | { kind: "all" | "any"; items: CelOutline[] }
  | { kind: "leaf"; text: string };

/** What an automation last did, within `AutomationsListing.activityWindowDays`. */
export interface AutomationActivity {
  /** ISO time of the latest audited action. */
  lastAt: string;
  lastOutcome: AutomationActionOutcome;
  lastDetail?: string;
  lastTaskId?: string;
  /** Actions audited for this automation in the window. */
  count: number;
}

/** One automation as loaded (validated) from an automations file. */
export interface Automation {
  id: string;
  /** Short human tag ("Needs changes") for the Automations page and the audit log; required by the schema. */
  label: string;
  /** Exact event type or glob (`github.pr.*`, `*` = one segment, `**` = any). */
  on: string[];
  /** CEL expression, or `js:./file.mjs#fn`; absent = always. */
  if?: string;
  do: AutomationActionSpec[];
  /** Automations-dir-relative file it came from (`general.yaml`, `types/development.yaml`). */
  file: string;
  /** 1-based line of the automation in that file. */
  line: number;
  /** How the `if` reads (structure-only CEL outline, raw `js:` ref, or the parse error). */
  condition: AutomationConditionView;
  /** Absent when the automation did nothing in the window. Filled by `listAutomations`. */
  activity?: AutomationActivity;
  /** The type whose file holds it; absent = General. */
  typeId?: TaskTypeId;
}

/** Where an automations file sits in `<stateDir>/automations/`. */
export type AutomationFileScope =
  /** `general.yaml`: automations not tied to a type (C6, N7). */
  | { kind: "general" }
  /** `types/<id>.yaml`: a type's definition (stages, defaults) + its automations. */
  | { kind: "type"; typeId: TaskTypeId }
  /**
   * `legacy-repos/<repo>.yaml`: a pre-rework per-repository override moved
   * aside by the migration (C6). Listed, never loaded.
   */
  | { kind: "legacy-repo"; repositoryId: string }
  /**
   * `untranslated.yaml`: rules the one-time migration could not translate,
   * moved aside so the rest of General loads. Listed, never loaded.
   */
  | { kind: "untranslated" };

/** One parsed automations file. */
export interface AutomationFile {
  /** Automations-dir-relative path (`general.yaml`, `types/development.yaml`). */
  file: string;
  /** Absolute path, for "Open in editor". */
  path: string;
  scope: AutomationFileScope;
  automations: Automation[];
  /** Load/validation problems; a file with problems contributes nothing (a broken type file falls back to its built-in definition when it is a built-in type). */
  problems: string[];
}

/** One type as the Automations page shows it: its definition and its file. */
export interface AutomationTypeEntry {
  type: TaskTypeDefinition;
  file: AutomationFile;
  /** Tasks of this type on the board (not archived), for the tile. */
  taskCount: number;
}

/** `listAutomations` result (replaces `RulesListing`). */
export interface AutomationsListing {
  /** Built-in types first (Development, Review, Chat), then user types by label. */
  types: AutomationTypeEntry[];
  general: AutomationFile;
  /** Moved-aside per-repository overrides; empty when there were none. */
  legacy: AutomationFile[];
  /**
   * User type files that did not load (no definition, so no tile): shown as
   * "Not loaded" with their problems. Empty normally.
   */
  broken?: AutomationFile[];
  /** `config.automation`: whether automations run at all. */
  enabled: boolean;
  /** Days of audit log folded into each automation's `activity` (30). */
  activityWindowDays: number;
  /** Absolute path of `<stateDir>/automations/` (Edit in chat, Open folder). */
  dir: string;
}

/**
 * `move` action input after the rework (docs/automations.md "Automation
 * language"). `to` is a stage id of the task's own type, or a phase id
 * meaning "the type's first stage in that phase" (stage ids win when both
 * match; in the built-in types they coincide). Replaces
 * `{ to: working | awaiting | done, kind }`.
 */
export interface StageMoveActionInput {
  to: string;
  /** Stage inputs (e.g. `permalink`). */
  input?: Record<string, string>;
  /** For a deploy stage: the environment id to enter (default: the first). */
  environment?: string;
  /** Run the stage behavior's on-entry action. Default false: automations only move. */
  enter?: boolean;
  /** Ending when `to` is the done stage/phase (default `completed`). */
  outcome?: "completed" | "dropped";
}

/** Built-in automation action names (canonical single source for schema, engine, and runtime). */
export const BUILTIN_AUTOMATION_ACTIONS = [
  "move",
  "inbox",
  "createTask",
  "message",
  "suggestReviewers",
] as const;

export type BuiltinAutomationAction =
  (typeof BUILTIN_AUTOMATION_ACTIONS)[number];

/** Inbox button actions allowed inside YAML `inbox` automation actions. */
export const AUTOMATION_INBOX_BUTTON_ACTIONS = [
  "openTask",
  "createTask",
  "dismiss",
  "snooze",
  "jiraApply",
  "requestReviewers",
] as const;

export type AutomationInboxButtonAction =
  (typeof AUTOMATION_INBOX_BUTTON_ACTIONS)[number];

/** `inbox` action input. */
export interface InboxActionInput {
  title: string;
  body?: string;
  /** `false` files the item under Other instead of Priority (default true). */
  priority?: boolean;
  /**
   * Stable identity of what the item is about: not filed again while an item
   * with the same key is open or snoozed, or was dismissed (engines/inbox-dedupe.ts).
   */
  dedupeKey?: string;
  buttons?: Array<{
    label: string;
    action: AutomationInboxButtonAction;
    with?: Record<string, unknown>;
  }>;
}

/** `createTask` action input. */
export interface CreateTaskActionInput {
  title: string;
  prompt?: string;
  /** The new task's type (`review` for a reviewer task); default derived from the input. */
  type?: TaskTypeId;
  /** Repository id; derived from `pr` when it is a URL. */
  repository?: string;
  /** PR number or URL. */
  pr?: number | string;
  role?: PullRequestRole;
  start?: boolean;
  /** Stage or phase id for the new task (`in-review`, `waiting`, …); default backlog or in-progress from `start`. */
  stage?: string;
}

/** `message` action input: a message to the event's task (or `to`). */
export interface MessageActionInput {
  text: string;
  mode?: "steer" | "followUp";
  /** Target task id; default the event's task. */
  to?: string;
}

/** The variables a condition / template sees. */
export interface AutomationVariables {
  event: CloudEvent;
  task: AutomationTaskView | null;
  /** `facts.<source>`: that source's current facts for the event's subject task (or subject); `{}` when none. */
  facts: Record<string, Record<string, unknown>>;
  repo: AutomationRepoView | null;
}

// --- Audit log ----------------------------------------------------------

export type AutomationActionOutcome =
  /** The action ran. */
  | "applied"
  /** A move whose execution was refused (e.g. auto-landing a dirty worktree); retried next tick. */
  | "stayed"
  /** A move that lost arbitration to an earlier automation this tick. */
  | "superseded"
  /** Not executed (illegal or no-op move, no task). */
  | "skipped"
  /** Threw; no-op. */
  | "failed";

interface AuditBase {
  /** ISO time the entry was recorded. */
  at: string;
  taskId?: string;
}

export interface AuditEventEntry extends AuditBase {
  kind: "event";
  event: CloudEvent;
}

/**
 * One automation action. The stored field names stay `ruleId` / `ruleLabel`:
 * the audit log is never rewritten (docs/language.md "Migration rules").
 */
export interface AuditActionEntry extends AuditBase {
  kind: "action";
  /** The automation's id (stored as `ruleId`, as before the rename). */
  ruleId: string;
  file: string;
  line: number;
  eventId: string;
  eventType: string;
  /** The automation's `label` when it fired (absent in older entries or unlabeled automations). */
  ruleLabel?: string;
  /** `move` / `inbox` / `createTask` / `message` / `js:…`. */
  action: string;
  /** Rendered (templated) input. */
  with?: Record<string, unknown>;
  /**
   * Where a `move` started. New entries carry `phase` and `stage`, and also
   * the legacy `state` / `awaitingKind` (derived) so a previous release
   * reading the same log still labels them; old entries only have the
   * legacy pair (readers label "Working", "Awaiting").
   */
  from?: {
    state?: TaskState;
    awaitingKind?: string;
    phase?: TaskPhase;
    stage?: string;
  };
  outcome: AutomationActionOutcome;
  /** The long explanation: free-form, may hold a path or a raw git error. */
  detail?: string;
  /**
   * A few plain words naming why the outcome was not `applied` ("worktree in
   * use", "uncommitted changes", "git error"), for one-line surfaces. Absent
   * on applied entries and on entries recorded before this field existed.
   */
  reason?: string;
}

export interface AuditWarningEntry extends AuditBase {
  kind: "warning";
  message: string;
  ruleId?: string;
  file?: string;
  line?: number;
  eventId?: string;
}

/** One line of `<stateDir>/events/YYYY-MM-DD.jsonl`. */
export type AuditEntry = AuditEventEntry | AuditActionEntry | AuditWarningEntry;

// --- Commands -----------------------------------------------------------

export interface ListEventsFilter {
  /** Keep entries about this task (events with subject `task/<id>`, actions/warnings on it). */
  taskId?: string;
  /** Keep this automation's actions and warnings (events are dropped). Matches the stored `ruleId`. */
  automationId?: string;
  /** Keep actions/warnings from this automations-dir-relative file; with `automationId` it disambiguates equal ids. */
  file?: string;
  /** ISO time (or `YYYY-MM-DD`); entries at or after it. */
  since?: string;
  /** Newest N entries (default 500), returned oldest first. */
  limit?: number;
}

export interface AutomationsCheckInput {
  taskId?: string;
  /** ISO time (or `YYYY-MM-DD`) to replay recorded events from; default: everything retained. */
  replayFrom?: string;
}

/** What `automationsCheck` says one automation action would do for one recorded event. */
export interface AutomationsCheckPlan {
  eventId: string;
  eventType: string;
  eventTime: string;
  taskId?: string;
  /** The automation's id (kept as `ruleId`: it matches the audit log's field). */
  ruleId: string;
  file: string;
  line: number;
  action: string;
  with?: Record<string, unknown>;
  /** `would-run` (non-move), `would-move`, `superseded` (lost arbitration), `skipped` (illegal/no-op move). */
  outcome: "would-run" | "would-move" | "superseded" | "skipped";
  detail?: string;
}

export interface AutomationsCheckResult {
  /** Recorded events replayed. */
  events: number;
  plans: AutomationsCheckPlan[];
  /** Condition errors, invalid files, unknown tasks. */
  warnings: string[];
}

/**
 * Automation commands. `CoreCommands` gets these, replacing `listRules` /
 * `setRulesEnabled` / `rulesCheck` / `ensureDefaultRules`.
 */
export interface AutomationCommandsContract {
  listAutomations(): Promise<AutomationsListing>;
  /** Flip `config.automation`; the next refresh honours it. */
  setAutomationsEnabled(enabled: boolean): Promise<void>;
  automationsCheck(
    input?: AutomationsCheckInput,
  ): Promise<AutomationsCheckResult>;
  /** Write the shipped `general.yaml` and built-in type files that are missing (never overwrites). */
  ensureDefaultAutomations(): Promise<{ created: string[] }>;
}

// --- Addons -------------------------------------------------------------

/**
 * A stage behavior an addon declares (data only; see `listAddons`). Declared
 * under `provides.stages` (was `provides.awaitingKinds`, still read for one
 * release with a deprecation warning).
 */
export interface AddonStage {
  /** The behavior id a stage's `behavior:` may name. */
  id: string;
  label: string;
  description?: string;
}

/** `<stateDir>/addons/<name>/addon.json`. */
export interface AddonManifest {
  name: string;
  version: string;
  description?: string;
  provides: {
    /** Source ids `source.mjs` exports. */
    sources?: string[];
    /** Stage behaviors (waiting stages). */
    stages?: AddonStage[];
    /** @deprecated read as `stages`, with a warning. */
    awaitingKinds?: AddonStage[];
    /** Addon-dir-relative YAML file of suggested automations (never active by themselves). */
    rules?: string;
  };
}

/** One addon (built-in or user) as `listAddons` reports it. */
export interface AddonInfo {
  name: string;
  version: string;
  description?: string;
  /** Shipped inside core; listed as a read-only reference. */
  builtin: boolean;
  readOnly: boolean;
  sources: Array<{
    id: string;
    title?: string;
    interval?: number;
    settingsSchema?: JsonSchema;
  }>;
  /** Stage behaviors it provides (`provides.stages`). */
  stages: AddonStage[];
  /** Suggested automations YAML, offered for copy into `automations/`; never active by itself. */
  suggestedRules?: string;
  /** False when the addon was skipped (broken manifest/module, shadowed id). */
  loaded: boolean;
  problems: string[];
  /** Non-fatal notes (e.g. the deprecated `provides.awaitingKinds` key). */
  warnings?: string[];
}

// --- Access boundaries --------------------------------------------------

/** Persisted per-source state: last snapshot, cursor, dedupe window. */
export interface SourceState {
  subjects: Record<string, { entity: string; facts: Record<string, unknown> }>;
  cursor?: unknown;
  /** ISO time of the last successful poll. */
  polledAt?: string;
  /** Recently seen pushed event ids (dedupe window). */
  seen?: string[];
}

/**
 * A move that did not apply yet (superseded/stayed/failed): re-evaluated next
 * tick. Persisted, so the field keeps its pre-rename name (`ruleId`).
 */
export interface PendingAutomationMove {
  ruleId: string;
  file: string;
  event: CloudEvent;
  taskId: string;
  /** Last audited outcome + detail, so a retry is audited only when it changes. */
  lastOutcome?: AutomationActionOutcome;
  lastDetail?: string;
}

/** Resource Access: `<stateDir>/sources/` (JSON per source + the pending-move queue). */
export interface SourceStateAccess {
  read(sourceId: string): Promise<SourceState>;
  write(sourceId: string, state: SourceState): Promise<void>;
  readPending(): Promise<PendingAutomationMove[]>;
  writePending(pending: PendingAutomationMove[]): Promise<void>;
}

/** Resource Access: `<stateDir>/events/YYYY-MM-DD.jsonl` (append-only, rotated by day). */
export interface AuditLogAccess {
  append(entries: readonly AuditEntry[]): Promise<void>;
  /** Entries at or after `since` (ISO), oldest first. */
  read(since?: string): Promise<AuditEntry[]>;
}

/** One raw automations file. */
export interface AutomationFileText {
  /** Automations-dir-relative path. */
  file: string;
  /** Absolute path of the file on disk. */
  path: string;
  /** Where it sits (decided by the access layer from the folder layout). */
  scope: AutomationFileScope;
  text: string;
}

/**
 * The pre-rework `rules/` folder as the one-time migration reads it
 * (docs/automations.md A10): `rules.yaml`, every `repos/**\/*.yaml`.
 */
export interface LegacyRulesFolder {
  /** Absolute path of the old folder. */
  dir: string;
  /** `rules.yaml` text, when present. */
  rulesYaml?: string;
  /** `repos/<repository id>.yaml` files (rules-dir-relative path, repository id, text). */
  repos: Array<{ file: string; repositoryId: string; text: string }>;
}

/** What the migration writes into the new folder (decided by the pure planner). */
export interface AutomationsMigrationPlan {
  /** `YYYYMMDD` of the migration, for the backup folder name (`rules.bak-<date>`). */
  date: string;
  /** New-folder-relative path → text (`general.yaml`, `types/*.yaml`). */
  files: Record<string, string>;
  /** `legacy-repos/…` relative path → original text. */
  legacyRepos: Record<string, string>;
}

/** Outcome of `migrateLegacyFolder`. */
export interface AutomationsMigrationResult {
  /** Dated backup folder name (`rules.bak-20261130`), absent when nothing was migrated. */
  backup?: string;
  /** `legacy-repos/` files written (new-folder-relative). */
  legacyRepos: string[];
}

/** Resource Access: `<stateDir>/automations/` (YAML files + JS escape-hatch modules). */
export interface AutomationsFileAccess {
  /** Absolute path of the automations dir. */
  readonly dir: string;
  /** Files (automations-dir-relative path) among `files` that already exist. */
  existing(files: readonly string[]): Promise<string[]>;
  /**
   * Write files (automations-dir-relative path → text) that do not exist
   * yet; resolves the paths actually created.
   */
  writeDefaults(files: Readonly<Record<string, string>>): Promise<string[]>;
  /** Write Harbormaster-managed files (always overwritten; written only when the content differs). */
  writeManaged(files: Readonly<Record<string, string>>): Promise<void>;
  /** `general.yaml`, every `types/*.yaml` and every `legacy-repos/**\/*.yaml`. */
  readFiles(): Promise<AutomationFileText[]>;
  /** Import a JS module from inside the automations dir (fresh after edits). */
  importModule(relativePath: string): Promise<Record<string, unknown>>;
  /**
   * The old `rules/` folder when `automations/` does not exist yet and
   * `rules/` does; `undefined` otherwise (nothing to migrate).
   */
  readLegacyFolder(): Promise<LegacyRulesFolder | undefined>;
  /**
   * The one-time folder migration: copy `rules/` to `rules.bak-<YYYYMMDD>`
   * (kept forever), then write the new folder from `plan` (and copy the JS
   * modules as they are). Atomic (written aside, then renamed) and
   * idempotent: does nothing once `automations/` exists. The old folder is
   * never deleted.
   */
  migrateLegacyFolder(
    plan: AutomationsMigrationPlan,
  ): Promise<AutomationsMigrationResult | undefined>;
}

/** One addon directory as found on disk. */
export interface DiscoveredAddon {
  /** Directory name under `<stateDir>/addons/`. */
  dirName: string;
  /** Parsed `addon.json` (unvalidated), when readable. */
  manifest?: unknown;
  /** `source.mjs`'s module namespace, when present and importable. */
  module?: Record<string, unknown>;
  /** The suggested-rules file text, when the manifest names one. */
  suggestedRules?: string;
  /** Read/import errors. */
  problems: string[];
}

/** Resource Access: `<stateDir>/addons/<name>/`. */
export interface AddonAccess {
  discover(): Promise<DiscoveredAddon[]>;
}
