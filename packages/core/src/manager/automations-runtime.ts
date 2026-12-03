// Manager-side workflow of the automations engine: one refresh tick = poll
// the due sources → diff snapshots into events (plus natively pushed events)
// → audit → match automations → arbitrate → execute through core commands →
// audit outcomes. Owned by CoreManager (which supplies the action executor,
// i.e. its own moveTask/toDone/createTask/sendTaskMessage), so this is not a
// second client-facing Manager. Runs only from `refresh()`, which only the
// app calls: the single automation host. It also owns the automations folder
// (docs/automations.md A1): the one-time rules → automations migration, the
// shipped defaults, the managed guide, and the task types the type files
// define, which it hands to the manager (`onTaskTypes`).
//
// Moves that did not apply (superseded by an earlier automation, refused, or
// failed) are kept in a persisted pending queue and re-evaluated against
// fresh state on the next tick — the level-triggered behavior the retired
// movers had ("deployed and ready to land" retries until it lands).

import type {
  AddonAccess,
  AddonInfo,
  AuditActionEntry,
  AuditEntry,
  AuditLogAccess,
  Automation,
  AutomationFile,
  AutomationFileText,
  AutomationRepoView,
  AutomationsCheckInput,
  AutomationsCheckPlan,
  AutomationsCheckResult,
  AutomationsFileAccess,
  AutomationsListing,
  AutomationTaskView,
  AutomationVariables,
  BuiltinAutomationAction,
  CloudEvent,
  CreateTaskActionInput,
  InboxActionInput,
  ListEventsFilter,
  MessageActionInput,
  PendingAutomationMove,
  Snapshot,
  Source,
  SourceContext,
  SourceEmit,
  SourcePullRequestFacts,
  SourceServices,
  SourceState,
  SourceStateAccess,
} from "../contracts/automations.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { GlobalConfig, Task } from "../contracts/model.js";
import type { SuggestReviewersActionInput } from "../contracts/reviewers.js";
import type { ConfigAccess } from "../contracts/services.js";
import type { TaskTypeDefinition } from "../contracts/stages.js";
import {
  AUTOMATION_ACTIVITY_WINDOW_DAYS,
  automationActivityKey,
  automationActivitySince,
  foldAutomationActivity,
} from "../engines/automations/activity.js";
import { validateAddons } from "../engines/automations/addons.js";
import {
  BUILTIN_STAGE_BEHAVIORS,
  type ParsedAutomationFile,
  parseAutomationFile,
} from "../engines/automations/automation-files.js";
import { AUTOMATIONS_MANAGED_FILES } from "../engines/automations/automations-guide.js";
import {
  DEFAULT_AUTOMATION_FILES,
  defaultAutomationFiles,
} from "../engines/automations/default-files.js";
import {
  type AutomationWarning,
  type EvaluationContext,
  matchAutomations,
  moveRefusal,
  type PlannedAutomationAction,
  planActions,
  type ResolvedMove,
} from "../engines/automations/evaluation.js";
import {
  legacyReposInboxText,
  planRulesMigration,
  untranslatedInboxText,
} from "../engines/automations/migration.js";
import {
  diffSnapshots,
  taskIdOfSubject,
} from "../engines/automations/snapshot-diff.js";
import { sourceSettingsProblems } from "../engines/automations/source-settings.js";
import {
  buildAutomationsListing,
  resolveTaskTypes,
} from "../engines/automations/type-registry.js";
import {
  automationConfigProblems,
  pipelineEnvironments,
  repositoryViews,
  taskPhaseOf,
  taskStageOf,
  toAutomationRepoView,
  toAutomationTaskViewIn,
} from "../engines/automations/views.js";
import {
  BUILTIN_ADDON_NAME,
  builtinSources,
} from "../engines/sources/index.js";
import { UuidGenerator } from "../utilities/defaults.js";
import { legacyFieldsFor } from "../utilities/legacy-task-state.js";
import { firstErrorLine } from "../utilities/timed.js";

/** What executing one action did. */
export interface ActionResult {
  outcome: "applied" | "stayed" | "skipped";
  detail?: string;
  /** Short plain-words cause when not applied (AuditActionEntry.reason). */
  reason?: string;
}

/** Provenance handed to every executed action. */
export interface ActionProvenance {
  /** The automation's id (named `ruleId` as stored on inbox items and messages). */
  ruleId: string;
  eventId: string;
  /** The event's source (`github`, an addon id). */
  source?: string;
  taskId?: string;
}

/** Core commands the automations call; implemented by CoreManager. */
export interface AutomationActionExecutor {
  move(
    task: Task,
    move: ResolvedMove,
    protectedPaths: readonly string[],
    warnings: string[],
  ): Promise<ActionResult>;
  inbox(
    input: InboxActionInput,
    provenance: ActionProvenance,
  ): Promise<ActionResult>;
  createTask(
    input: CreateTaskActionInput,
    provenance: ActionProvenance,
  ): Promise<ActionResult>;
  message(
    input: MessageActionInput,
    provenance: ActionProvenance,
  ): Promise<ActionResult>;
  /** Absent: the action is skipped (no GitHub reviewer access). */
  suggestReviewers?(
    task: Task,
    input: SuggestReviewersActionInput,
    provenance: ActionProvenance,
  ): Promise<ActionResult>;
}

export interface AutomationsRuntimeDependencies {
  automations: AutomationsFileAccess;
  state: SourceStateAccess;
  audit: AuditLogAccess;
  addons?: AddonAccess;
  config: ConfigAccess;
  now(): Date;
  /** Automations-file problems are logged here once per file content (`[core:automations]`). */
  logger?: CoreLogger;
  /** Source I/O minus the per-tick PR observations (added per tick). */
  services: {
    github: Omit<SourceServices["github"], "observed">;
    http: SourceServices["http"];
    tasks?: SourceServices["tasks"];
    slack?: SourceServices["slack"];
    errors?: SourceServices["errors"];
    jira?: SourceServices["jira"];
  };
  /**
   * Hands the loaded task types to the manager (`CoreManager.setTaskTypes`):
   * after every load, when the set changed.
   */
  onTaskTypes?: (types: readonly TaskTypeDefinition[]) => void;
  /** Files an Other inbox item (the folder migration's note about moved-aside per-repository files). */
  notifyInbox?: (item: {
    title: string;
    body: string;
    /** File it under Priority (default Other). */
    priority?: boolean;
    /** Add an "Open Automations" button. */
    openAutomations?: boolean;
  }) => Promise<void>;
}

export interface AutomationsTickInput {
  tasks: readonly Task[];
  config: GlobalConfig;
  /** This tick's PR observations by task id (see SourceServices.github.observed). */
  observed: ReadonlyMap<string, { status?: unknown }>;
  protectedPaths: readonly string[];
  executor: AutomationActionExecutor;
}

export interface AutomationsTickResult {
  /** Problems to surface as refresh warnings (already deduplicated where noisy). */
  warnings: string[];
  /** Source observation failures (connectivity-classified by the caller). */
  sourceFailures: string[];
  /** Whether any action changed the board. */
  changed: boolean;
}

const SEEN_WINDOW = 500;

export class AutomationsRuntime {
  private readonly eventIds = new UuidGenerator();
  /** Built-in source ids plus loaded addon source ids (stage hooks may name any). */
  private known: ReadonlySet<string> = new Set(
    builtinSources.map((source) => source.id),
  );
  private defaultsEnsured = false;
  private managedWritten = false;
  private migrated = false;
  /** Stage behavior ids a type file may name (built-ins plus loaded addons). */
  private behaviorIds: ReadonlySet<string> = new Set(
    BUILTIN_STAGE_BEHAVIORS.map((behavior) => behavior.id),
  );
  /** The types last handed to the manager (JSON), to publish only changes. */
  private publishedTypes: string | undefined;
  /** The types of the last load, for move resolution. */
  private types: readonly TaskTypeDefinition[] = [];
  private addonLoad:
    | Promise<{
        sources: Source[];
        infos: AddonInfo[];
        problems: string[];
        warnings: string[];
      }>
    | undefined;
  private readonly parsedFiles = new Map<string, ParsedAutomationFile>();
  /** Problems already reported once (automation files, addons, settings, config). */
  private readonly reported = new Set<string>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly pushed: Array<{ source: string; event: SourceEmit }> = [];

  constructor(private readonly deps: AutomationsRuntimeDependencies) {}

  /** One automation tick. Never throws for an automation/source problem. */
  async tick(input: AutomationsTickInput): Promise<AutomationsTickResult> {
    const warnings: string[] = [];
    const sourceFailures: string[] = [];
    warnings.push(...(await this.prepareFolder()));
    await this.ensureDefaultFiles(warnings);
    const files = await this.loadFiles(warnings);
    const sources = await this.activeSources(input.config, warnings);
    const known = new Set(sources.all.map((source) => source.id));
    this.reportOnce(warnings, automationConfigProblems(input.config, known));

    const liveTasks = input.tasks.filter((task) => !task.archivedAt);
    const taskViews = liveTasks.map((task) => taskView(task, input.config));
    const repositories = repositoryViews(input.config, known);
    const now = this.deps.now();
    const time = now.toISOString();
    const services: SourceServices = {
      github: {
        ...this.deps.services.github,
        observed: (taskId) =>
          input.observed.get(taskId) as
            | { status?: SourcePullRequestFacts }
            | undefined,
      },
      http: this.deps.services.http,
      ...(this.deps.services.tasks ? { tasks: this.deps.services.tasks } : {}),
      ...(this.deps.services.slack ? { slack: this.deps.services.slack } : {}),
      ...(this.deps.services.errors
        ? { errors: this.deps.services.errors }
        : {}),
      ...(this.deps.services.jira ? { jira: this.deps.services.jira } : {}),
    };

    // 1. Sources → events (snapshot diffs + pushed events).
    const events: CloudEvent[] = [];
    const states = new Map<string, SourceState>();
    // What each source polled this tick, for later sources (`factsOf`).
    const polled = new Map<string, SourceState["subjects"]>();
    for (const source of sources.all) {
      const state = await this.deps.state.read(source.id);
      states.set(source.id, state);
      if (!sources.enabled.has(source.id)) continue;
      const settings = input.config.sources?.[source.id]?.settings ?? {};
      let cursor = state.cursor;
      const context: SourceContext = {
        now: () => now,
        tasks: taskViews,
        repositories,
        settings,
        previous: Object.entries(state.subjects).map(([subject, entry]) => ({
          subject,
          entity: entry.entity,
          facts: entry.facts,
        })),
        cursor,
        setCursor: (next) => {
          cursor = next;
        },
        services,
        warn: (message) => sourceFailures.push(message),
        factsOf: (sourceId, subject) => polled.get(sourceId)?.[subject]?.facts,
      };
      this.ensureSubscribed(source, context, warnings);
      const nextState: SourceState = { ...state };
      let dirty = false;
      if (source.snapshot && isDue(source, state, now)) {
        let snapshots: Snapshot[] | undefined;
        try {
          snapshots = await source.snapshot(context);
        } catch (error) {
          sourceFailures.push(`Source ${source.id}: ${firstErrorLine(error)}`);
        }
        if (snapshots) {
          const diff = diffSnapshots(
            source.id,
            state.subjects,
            snapshots,
            time,
            () => this.eventIds.next(),
          );
          events.push(...diff.events);
          nextState.subjects = diff.subjects;
          polled.set(source.id, diff.subjects);
          nextState.polledAt = time;
          dirty = true;
        }
      }
      const pushed = this.drainPushed(source.id, nextState, time);
      if (pushed.length > 0) {
        events.push(...pushed);
        dirty = true;
      }
      if (cursor !== state.cursor) {
        nextState.cursor = cursor;
        dirty = true;
      }
      if (dirty) {
        await this.deps.state.write(source.id, nextState);
        states.set(source.id, nextState);
      }
    }

    // 2. Audit every event, then evaluate.
    const audit: AuditEntry[] = events.map((event): AuditEntry => {
      const taskId = taskIdOfSubject(event.subject);
      return { kind: "event", at: time, ...(taskId ? { taskId } : {}), event };
    });
    const tasksById = new Map(liveTasks.map((task) => [task.id, task]));
    const context = this.evaluationContext(
      files,
      tasksById,
      states,
      input.config,
      known,
    );
    const pending = await this.deps.state.readPending();
    const pendingByKey = new Map(
      pending.map((entry) => [pendingKey(entry.ruleId, entry.taskId), entry]),
    );
    const matched = await matchAutomations(events, pending, context);
    this.auditWarnings(matched.warnings, time, audit, warnings);
    const planned = await planActions(matched.candidates, context);
    this.auditWarnings(planned.warnings, time, audit, warnings);

    // 3. Execute.
    let changed = false;
    const nextPending = new Map<string, PendingAutomationMove>();
    for (const action of planned.actions) {
      // Where a move starts, read before it runs (the audit's "In review → In progress").
      const before =
        action.action === "move" && action.candidate.taskId
          ? tasksById.get(action.candidate.taskId)
          : undefined;
      const from = before ? movedFrom(before) : undefined;
      const result = await this.execute(action, tasksById, input, warnings);
      const handler =
        action.action in ACTION_HANDLERS
          ? ACTION_HANDLERS[action.action as BuiltinAutomationAction]
          : undefined;
      if (result.outcome === "applied" && handler?.mutatesBoard !== false) {
        changed = true;
      }
      const taskId = action.candidate.taskId;
      const key = taskId
        ? pendingKey(action.candidate.automation.id, taskId)
        : "";
      const previous = key ? pendingByKey.get(key) : undefined;
      const retryRepeat =
        action.candidate.retry &&
        previous?.lastOutcome === result.outcome &&
        previous?.lastDetail === result.detail;
      if (!retryRepeat) {
        audit.push(actionEntry(action, result, time, from));
      }
      if (
        action.action === "move" &&
        taskId &&
        (result.outcome === "superseded" ||
          result.outcome === "stayed" ||
          result.outcome === "failed")
      ) {
        nextPending.set(key, {
          ruleId: action.candidate.automation.id,
          file: action.candidate.automation.file,
          event: action.candidate.event,
          taskId,
          lastOutcome: result.outcome,
          ...(result.detail !== undefined ? { lastDetail: result.detail } : {}),
        });
      }
    }
    if (pending.length > 0 || nextPending.size > 0) {
      await this.deps.state.writePending([...nextPending.values()]);
    }
    await this.deps.audit.append(audit);
    return { warnings, sourceFailures, changed };
  }

  /** `automationsCheck`: current automations over recorded events, nothing executed. */
  async check(
    input: AutomationsCheckInput,
    tasks: readonly Task[],
    config: GlobalConfig,
  ): Promise<AutomationsCheckResult> {
    const warnings: string[] = [];
    await this.prepareFolder();
    const files = await this.loadFiles(warnings, true);
    const sources = await this.activeSources(config, warnings, true);
    const known = new Set(sources.all.map((source) => source.id));
    const states = new Map<string, SourceState>();
    for (const source of sources.all) {
      states.set(source.id, await this.deps.state.read(source.id));
    }
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const context = this.evaluationContext(
      files,
      tasksById,
      states,
      config,
      known,
    );
    const recorded = (
      await this.deps.audit.read(normalizeSince(input.replayFrom))
    ).filter(
      (entry): entry is Extract<AuditEntry, { kind: "event" }> =>
        entry.kind === "event" &&
        (!input.taskId || entry.event.subject === `task/${input.taskId}`),
    );
    const plans: AutomationsCheckPlan[] = [];
    for (const { event } of recorded) {
      const matched = await matchAutomations([event], [], context);
      const planned = await planActions(matched.candidates, context);
      for (const warning of [...matched.warnings, ...planned.warnings]) {
        warnings.push(warning.message);
      }
      for (const action of planned.actions) {
        plans.push({
          eventId: event.id,
          eventType: event.type,
          eventTime: event.time,
          ...(action.candidate.taskId
            ? { taskId: action.candidate.taskId }
            : {}),
          ruleId: action.candidate.automation.id,
          file: action.candidate.automation.file,
          line: action.line,
          action: action.action,
          with: action.with,
          outcome:
            action.status === "run"
              ? action.action === "move"
                ? "would-move"
                : "would-run"
              : action.status === "superseded"
                ? "superseded"
                : "skipped",
          ...(action.detail ? { detail: action.detail } : {}),
        });
      }
    }
    return { events: recorded.length, plans, warnings };
  }

  async listEvents(filter: ListEventsFilter = {}): Promise<AuditEntry[]> {
    const entries = (
      await this.deps.audit.read(normalizeSince(filter.since))
    ).filter(
      (entry) =>
        (!filter.taskId ||
          entry.taskId === filter.taskId ||
          (entry.kind === "event" &&
            entry.event.subject === `task/${filter.taskId}`)) &&
        (!filter.automationId ||
          (entry.kind !== "event" && entry.ruleId === filter.automationId)) &&
        (!filter.file ||
          (entry.kind !== "event" && entry.file === filter.file)),
    );
    const limit = filter.limit ?? 500;
    return entries.slice(Math.max(0, entries.length - limit));
  }

  /** Pending `move: done` retries whose last outcome was `stayed` (landing refused). */
  async listStayedLandings(): Promise<
    Array<{ taskId: string; ruleId: string; detail?: string; at: string }>
  > {
    const pending = await this.deps.state.readPending();
    return pending.flatMap((entry) =>
      entry.lastOutcome === "stayed"
        ? [
            {
              taskId: entry.taskId,
              ruleId: entry.ruleId,
              ...(entry.lastDetail ? { detail: entry.lastDetail } : {}),
              at: entry.event.time,
            },
          ]
        : [],
    );
  }

  /**
   * The Automations page's listing: every file as loaded (a tile per type
   * with its stages' file and task count, General, the moved-aside legacy
   * files), each automation with its activity over the window.
   */
  async listAutomations(
    enabled: boolean,
    tasks: readonly Task[],
  ): Promise<AutomationsListing> {
    const now = this.deps.now();
    const windowDays = AUTOMATION_ACTIVITY_WINDOW_DAYS;
    await this.prepareFolder();
    const [files, entries] = await Promise.all([
      this.loadFiles([], true),
      this.deps.audit
        .read(automationActivitySince(now, windowDays))
        .catch((): AuditEntry[] => []),
    ]);
    const activity = foldAutomationActivity(entries, now, windowDays);
    const withActivity = (automation: Automation): Automation => {
      // Entries recorded before the rename name the old `rules.yaml`.
      const summary =
        activity.get(automationActivityKey(automation.file, automation.id)) ??
        activity.get(automationActivityKey(LEGACY_RULES_FILE, automation.id));
      return summary ? { ...automation, activity: summary } : automation;
    };
    const decorate = (file: AutomationFile): AutomationFile => ({
      ...file,
      automations: file.automations.map(withActivity),
    });
    const listing = buildAutomationsListing(
      files,
      tasks,
      this.deps.automations.dir,
    );
    return {
      types: listing.types.map((entry) => ({
        ...entry,
        file: decorate(entry.file),
      })),
      general: decorate(listing.general),
      legacy: listing.legacy,
      ...(listing.broken && listing.broken.length > 0
        ? { broken: listing.broken }
        : {}),
      enabled,
      activityWindowDays: windowDays,
      dir: listing.dir,
    };
  }

  async listAddons(): Promise<AddonInfo[]> {
    const loaded = await this.loadAddons();
    const sourceLabels = builtinSources
      .map((source) => source.title?.trim() || source.id)
      .join(", ");
    const builtin: AddonInfo = {
      name: BUILTIN_ADDON_NAME,
      version: "1",
      description: `Sources shipped with Harbormaster: ${sourceLabels}.`,
      builtin: true,
      readOnly: true,
      sources: builtinSources.map((source) => ({
        id: source.id,
        ...(typeof source.title === "string" && source.title.trim()
          ? { title: source.title.trim() }
          : {}),
        ...(source.interval !== undefined ? { interval: source.interval } : {}),
        ...(source.settingsSchema
          ? { settingsSchema: source.settingsSchema }
          : {}),
      })),
      stages: BUILTIN_STAGE_BEHAVIORS.map((behavior) => ({ ...behavior })),
      suggestedRules: DEFAULT_AUTOMATION_FILES[
        "types/development.yaml"
      ] as string,
      loaded: true,
      problems: [],
    };
    return [builtin, ...loaded.infos];
  }

  /** Source ids a deployment stage's `hook` may name (built-ins + loaded addons). */
  knownSourceIds(): ReadonlySet<string> {
    return this.known;
  }

  /** Stop native subscriptions (app quit). */
  dispose(): void {
    for (const unsubscribe of this.subscriptions.values()) {
      try {
        unsubscribe();
      } catch {
        // best effort
      }
    }
    this.subscriptions.clear();
  }

  /**
   * Make sure the shipped files exist (the onboarding wizard's GitHub step,
   * "Restore defaults"): `general.yaml` and the built-in type files are
   * written when missing, never overwritten. Resolves the files it created;
   * rejects when a file could not be written.
   */
  async ensureDefaults(): Promise<{ created: string[] }> {
    await this.prepareFolder();
    const warnings: string[] = [];
    const created = await this.writeMissingDefaults(warnings);
    if (warnings.length > 0) throw new Error(warnings[0]);
    this.defaultsEnsured = true;
    return { created };
  }

  /**
   * One pass over the automations folder for every refresh tick (automations
   * on or off): the one-time migration, the managed agent guide, the shipped
   * defaults (once per start), then the files as loaded: the task types they
   * define are handed to the manager. Returns the problems to surface (once).
   */
  async syncFiles(): Promise<string[]> {
    const warnings = await this.prepareFolder();
    await this.ensureDefaultFiles(warnings);
    await this.loadFiles(warnings);
    return warnings;
  }

  // --- internals --------------------------------------------------------

  /**
   * The one-time folder migration (docs/automations.md A10), then the
   * managed `AGENTS.md` / `CLAUDE.md` (once per start), so an agent editing
   * automations has the language reference. Never touches automation files.
   */
  private async prepareFolder(): Promise<string[]> {
    const warnings: string[] = [];
    await this.migrateOnce(warnings);
    if (!this.managedWritten) {
      try {
        await this.deps.automations.writeManaged(AUTOMATIONS_MANAGED_FILES);
        this.managedWritten = true;
      } catch (error) {
        this.reportOnce(warnings, [
          `Could not write the automations guide (AGENTS.md): ${firstErrorLine(error)}`,
        ]);
      }
    }
    return warnings;
  }

  /** `rules/` → `automations/` once; a no-op when `automations/` exists or there is no `rules/`. */
  private async migrateOnce(warnings: string[]): Promise<void> {
    if (this.migrated) return;
    try {
      const legacy = await this.deps.automations.readLegacyFolder();
      if (legacy) {
        const now = this.deps.now();
        const date = now.toISOString().slice(0, 10).replace(/-/g, "");
        const result = planRulesMigration(legacy, date);
        const done = await this.deps.automations.migrateLegacyFolder(
          result.plan,
        );
        if (done) {
          this.deps.logger?.info(
            "automations",
            `rules folder migrated to automations (backup ${done.backup ?? "none"}; defaults ${result.defaultsReplaced ? "replaced" : "kept"}; edited ${result.editedDefaults.join(",") || "none"}; deleted ${result.deletedDefaults.join(",") || "none"})`,
            { count: done.legacyRepos.length },
          );
          this.reportOnce(
            warnings,
            result.problems.map(
              (problem) =>
                `Rules migration could not translate this; it is off until fixed in automations/untranslated.yaml: ${problem}`,
            ),
          );
          if (result.untranslated.length > 0) {
            await this.deps.notifyInbox?.({
              ...untranslatedInboxText(result.untranslated),
              priority: true,
              openAutomations: true,
            });
          }
          if (done.legacyRepos.length > 0) {
            await this.deps.notifyInbox?.(
              legacyReposInboxText(done.legacyRepos),
            );
          }
        }
      }
      this.migrated = true;
    } catch (error) {
      this.reportOnce(warnings, [
        `Could not migrate the rules folder to automations: ${firstErrorLine(error)}`,
      ]);
    }
  }

  private async ensureDefaultFiles(warnings: string[]): Promise<void> {
    if (this.defaultsEnsured) return;
    const before = warnings.length;
    await this.writeMissingDefaults(warnings);
    if (warnings.length === before) this.defaultsEnsured = true;
  }

  /** Write the shipped files that do not exist yet; resolves the ones created. */
  private async writeMissingDefaults(warnings: string[]): Promise<string[]> {
    try {
      // Tied to the legacy `movers` config: a pre-rules config that turned
      // movers off gets default files without their automations.
      const legacy = (await this.deps.config.legacyMoverOrders?.()) ?? {
        repositories: {},
      };
      const files = legacy.global
        ? defaultAutomationFiles({
            movers: legacy.global.filter(
              (mover): mover is "github-review" | "deployment-pipeline" =>
                mover === "github-review" || mover === "deployment-pipeline",
            ),
          })
        : DEFAULT_AUTOMATION_FILES;
      return await this.deps.automations.writeDefaults(files);
    } catch (error) {
      this.reportOnce(warnings, [
        `Could not write the default automations: ${firstErrorLine(error)}`,
      ]);
      return [];
    }
  }

  /**
   * Every file as parsed (cached by content), the task types they define
   * handed to the manager when they changed.
   */
  private async loadFiles(
    warnings: string[],
    quiet = false,
  ): Promise<ParsedAutomationFile[]> {
    await this.loadAddons();
    let texts: AutomationFileText[];
    try {
      texts = await this.deps.automations.readFiles();
    } catch (error) {
      if (!quiet) {
        this.reportOnce(warnings, [
          `Could not read automations: ${firstErrorLine(error)}`,
        ]);
      }
      return [];
    }
    const behaviors = [...this.behaviorIds].sort().join(",");
    const files: ParsedAutomationFile[] = [];
    for (const text of texts) {
      const key = `${text.file}\u0000${text.path}\u0000${behaviors}\u0000${text.text}`;
      let parsed = this.parsedFiles.get(key);
      if (!parsed) {
        parsed = parseAutomationFile(text, { behaviorIds: this.behaviorIds });
        this.parsedFiles.set(key, parsed);
        logAutomationFileProblems(this.deps.logger, parsed);
        if (this.parsedFiles.size > 200) {
          const oldest = this.parsedFiles.keys().next().value;
          if (oldest !== undefined) this.parsedFiles.delete(oldest);
        }
      }
      // A moved-aside legacy file is listed with its reason, not a warning.
      if (
        !quiet &&
        parsed.scope.kind !== "legacy-repo" &&
        parsed.scope.kind !== "untranslated"
      ) {
        this.reportOnce(
          warnings,
          parsed.problems.map(
            (problem) => `Automations not loaded: ${problem}`,
          ),
          key,
        );
      }
      files.push(parsed);
    }
    this.publishTypes(files);
    return files;
  }

  /** Resolve the types the files define and hand them to the manager when they changed. */
  private publishTypes(files: readonly ParsedAutomationFile[]): void {
    this.types = resolveTaskTypes(files);
    const serialized = JSON.stringify(this.types);
    if (serialized === this.publishedTypes) return;
    this.publishedTypes = serialized;
    try {
      this.deps.onTaskTypes?.(this.types);
    } catch (error) {
      // A failing hook must never stop the tick; the manager keeps its last types.
      this.deps.logger?.warn(
        "automations",
        `could not hand the task types to the manager: ${firstErrorLine(error)}`,
      );
    }
  }

  private loadAddons(): Promise<{
    sources: Source[];
    infos: AddonInfo[];
    problems: string[];
    warnings: string[];
  }> {
    this.addonLoad ??= (async () => {
      const discovered = this.deps.addons
        ? await this.deps.addons.discover().catch((error: unknown) => {
            return [
              {
                dirName: "(addons)",
                problems: [`could not list addons: ${firstErrorLine(error)}`],
              },
            ];
          })
        : [];
      const validated = validateAddons(
        discovered,
        new Set(builtinSources.map((source) => source.id)),
        new Set(BUILTIN_STAGE_BEHAVIORS.map((behavior) => behavior.id)),
      );
      this.behaviorIds = new Set([
        ...BUILTIN_STAGE_BEHAVIORS.map((behavior) => behavior.id),
        ...validated.infos
          .filter((info) => info.loaded)
          .flatMap((info) => info.stages.map((stage) => stage.id)),
      ]);
      this.known = new Set([
        ...builtinSources.map((source) => source.id),
        ...validated.sources.map((source) => source.id),
      ]);
      return validated;
    })();
    return this.addonLoad;
  }

  private async activeSources(
    config: GlobalConfig,
    warnings: string[],
    quiet = false,
  ): Promise<{ all: Source[]; enabled: Set<string> }> {
    const addons = await this.loadAddons();
    if (!quiet) {
      this.reportOnce(warnings, addons.problems);
      this.reportOnce(warnings, addons.warnings);
    }
    const all = [...builtinSources, ...addons.sources];
    const enabled = new Set<string>();
    for (const source of all) {
      const entry = config.sources?.[source.id];
      if (entry?.enabled === false) continue;
      const problems = sourceSettingsProblems(
        source.id,
        source.settingsSchema,
        entry?.settings ?? {},
      );
      if (problems.length > 0) {
        if (!quiet) {
          this.reportOnce(
            warnings,
            problems.map(
              (problem) => `${problem} (source ${source.id} is off)`,
            ),
          );
        }
        continue;
      }
      enabled.add(source.id);
    }
    return { all, enabled };
  }

  private ensureSubscribed(
    source: Source,
    context: SourceContext,
    warnings: string[],
  ): void {
    if (!source.subscribe || this.subscriptions.has(source.id)) return;
    try {
      const unsubscribe = source.subscribe((event) => {
        this.pushed.push({ source: source.id, event });
        if (this.pushed.length > 1000) this.pushed.shift();
      }, context);
      this.subscriptions.set(
        source.id,
        typeof unsubscribe === "function" ? unsubscribe : () => {},
      );
    } catch (error) {
      this.subscriptions.set(source.id, () => {});
      this.reportOnce(warnings, [
        `Source ${source.id} subscribe failed: ${firstErrorLine(error)}`,
      ]);
    }
  }

  /** Pushed events for `sourceId` as CloudEvents, deduplicated by source + id. */
  private drainPushed(
    sourceId: string,
    state: SourceState,
    time: string,
  ): CloudEvent[] {
    const mine = this.pushed.filter((entry) => entry.source === sourceId);
    if (mine.length === 0) return [];
    for (let index = this.pushed.length - 1; index >= 0; index -= 1) {
      if (this.pushed[index]?.source === sourceId) this.pushed.splice(index, 1);
    }
    const seen = new Set(state.seen ?? []);
    const events: CloudEvent[] = [];
    for (const { event } of mine) {
      if (typeof event?.type !== "string" || !event.type) continue;
      const id = event.id ?? this.eventIds.next();
      if (seen.has(id)) continue;
      seen.add(id);
      events.push({
        specversion: "1.0",
        id,
        source: sourceId,
        type: event.type,
        ...(event.subject ? { subject: event.subject } : {}),
        time: event.time ?? time,
        datacontenttype: "application/json",
        ...(event.data !== undefined ? { data: event.data } : {}),
      });
    }
    state.seen = [...seen].slice(-SEEN_WINDOW);
    return events;
  }

  private evaluationContext(
    files: readonly AutomationFile[],
    tasksById: ReadonlyMap<string, Task>,
    states: ReadonlyMap<string, SourceState>,
    config: GlobalConfig,
    known: ReadonlySet<string>,
  ): EvaluationContext {
    const repoView = (repositoryId: string): AutomationRepoView =>
      toAutomationRepoView(
        repositoryId,
        config.repositories?.[repositoryId]?.deployment,
        known,
      );
    return {
      files,
      task: (taskId) => tasksById.get(taskId),
      variables: (event, task): AutomationVariables => {
        const subject = task ? `task/${task.id}` : event.subject;
        const facts: AutomationVariables["facts"] = {};
        for (const [sourceId, state] of states) {
          facts[sourceId] = subject
            ? (state.subjects[subject]?.facts ?? {})
            : {};
        }
        return {
          event,
          task: task ? taskView(task, config) : null,
          facts,
          repo: task?.repositoryId ? repoView(task.repositoryId) : null,
        };
      },
      environments: (repositoryId) =>
        repositoryId
          ? repoView(repositoryId).deployment.environments.map(
              (environment) => ({
                id: environment.id,
                label: environment.label,
                ...(environment.hook ? { hook: environment.hook } : {}),
                options: environment.options,
              }),
            )
          : [],
      type: (typeId) => this.types.find((type) => type.id === typeId),
      callJs: (reference, argument) => this.callJs(reference, argument),
    };
  }

  private async callJs(reference: string, argument: unknown): Promise<unknown> {
    const match = reference.match(/^js:(\.\/[^#]+)#([A-Za-z_$][\w$]*)$/);
    if (!match?.[1] || !match[2]) {
      throw new Error(`Invalid JS reference: ${reference}`);
    }
    const module = await this.deps.automations.importModule(match[1]);
    const fn = module[match[2]];
    if (typeof fn !== "function") {
      throw new Error(`${match[1]} does not export a function ${match[2]}`);
    }
    return await (fn as (value: unknown) => unknown)(structuredClone(argument));
  }

  private async execute(
    action: PlannedAutomationAction,
    tasksById: Map<string, Task>,
    input: AutomationsTickInput,
    warnings: string[],
  ): Promise<{
    outcome: AuditActionEntry["outcome"];
    detail?: string;
    reason?: string;
  }> {
    if (action.status !== "run") {
      return {
        outcome: action.status,
        ...(action.detail ? { detail: action.detail } : {}),
        ...(action.reason ? { reason: action.reason } : {}),
      };
    }
    const provenance: ActionProvenance = {
      ruleId: action.candidate.automation.id,
      eventId: action.candidate.event.id,
      source: action.candidate.event.source,
      ...(action.candidate.taskId ? { taskId: action.candidate.taskId } : {}),
    };
    try {
      const handler = Object.hasOwn(ACTION_HANDLERS, action.action)
        ? ACTION_HANDLERS[action.action as BuiltinAutomationAction]
        : undefined;
      if (!handler) {
        return {
          outcome: "skipped",
          detail: `unknown action ${action.action}`,
          reason: "unknown action",
        };
      }
      return await handler.execute(
        action,
        tasksById,
        input,
        provenance,
        warnings,
      );
    } catch (error) {
      const task = action.candidate.taskId
        ? tasksById.get(action.candidate.taskId)
        : undefined;
      const detail = firstErrorLine(error);
      warnings.push(
        `Automation ${action.candidate.automation.id}${task ? ` (${task.title})` : ""}: ${action.action} failed: ${detail}`,
      );
      return { outcome: "failed", detail, reason: "action error" };
    }
  }

  private auditWarnings(
    automationWarnings: readonly AutomationWarning[],
    time: string,
    audit: AuditEntry[],
    warnings: string[],
  ): void {
    for (const warning of automationWarnings) {
      audit.push({
        kind: "warning",
        at: time,
        message: warning.message,
        ...(warning.taskId ? { taskId: warning.taskId } : {}),
        ...(warning.automation
          ? {
              ruleId: warning.automation.id,
              file: warning.automation.file,
              line: warning.automation.line,
            }
          : {}),
        ...(warning.eventId ? { eventId: warning.eventId } : {}),
      });
      this.reportOnce(warnings, [warning.message]);
    }
  }

  /** Push `problems` onto `warnings` the first time each is seen (per `scope`). */
  private reportOnce(
    warnings: string[],
    problems: readonly string[],
    scope = "",
  ): void {
    for (const problem of problems) {
      const key = `${scope}\u0000${problem}`;
      if (this.reported.has(key)) continue;
      this.reported.add(key);
      warnings.push(problem);
    }
  }
}

/** The file the audit log named before the rename (activity of old entries folds under it). */
const LEGACY_RULES_FILE = "rules.yaml";

/** One warning line per problem of a freshly parsed automations file, with its file and automation id. */
function logAutomationFileProblems(
  logger: CoreLogger | undefined,
  parsed: AutomationFile,
): void {
  if (
    !logger ||
    parsed.scope.kind === "legacy-repo" ||
    parsed.scope.kind === "untranslated"
  ) {
    return;
  }
  for (const problem of parsed.problems) {
    const automationId = /automation "([^"]+)"/.exec(problem)?.[1];
    logger.warn("automations", `automations not loaded: ${problem}`, {
      file: parsed.path,
      ...(automationId ? { automationId } : {}),
    });
  }
}

/** Where a move started (the audit's "In review → In progress"), with the legacy pair for older readers. */
function movedFrom(task: Task): NonNullable<AuditActionEntry["from"]> {
  const legacy = legacyFieldsFor(task);
  return {
    phase: taskPhaseOf(task),
    stage: taskStageOf(task),
    state: legacy.state,
    ...(legacy.awaiting ? { awaitingKind: legacy.awaiting.kind } : {}),
  };
}

function isDue(source: Source, state: SourceState, now: Date): boolean {
  if (source.interval === undefined) return false;
  if (source.interval <= 0 || !state.polledAt) return true;
  return now.getTime() - Date.parse(state.polledAt) >= source.interval;
}

/** A task as automations see it, its target resolved against its repository's environments. */
function taskView(task: Task, config: GlobalConfig): AutomationTaskView {
  return toAutomationTaskViewIn(
    task,
    pipelineEnvironments(
      task.repositoryId
        ? config.repositories?.[task.repositoryId]?.deployment
        : undefined,
    ),
  );
}

function pendingKey(ruleId: string, taskId: string): string {
  return `${ruleId}\u0000${taskId}`;
}

function actionEntry(
  action: PlannedAutomationAction,
  result: {
    outcome: AuditActionEntry["outcome"];
    detail?: string;
    reason?: string;
  },
  time: string,
  from?: AuditActionEntry["from"],
): AuditActionEntry {
  return {
    kind: "action",
    at: time,
    ...(action.candidate.taskId ? { taskId: action.candidate.taskId } : {}),
    ruleId: action.candidate.automation.id,
    ...(action.candidate.automation.label
      ? { ruleLabel: action.candidate.automation.label }
      : {}),
    file: action.candidate.automation.file,
    line: action.line,
    eventId: action.candidate.event.id,
    eventType: action.candidate.event.type,
    action:
      action.source === action.action
        ? action.action
        : `${action.source} → ${action.action}`,
    with: action.with,
    ...(from ? { from } : {}),
    outcome: result.outcome,
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

/** Per built-in action descriptor: whether applying it mutates the board and how it runs. */
interface ActionDescriptor {
  mutatesBoard: boolean;
  execute(
    action: PlannedAutomationAction,
    tasksById: Map<string, Task>,
    input: AutomationsTickInput,
    provenance: ActionProvenance,
    warnings: string[],
  ): Promise<ActionResult>;
}

const ACTION_HANDLERS: Record<BuiltinAutomationAction, ActionDescriptor> = {
  move: {
    mutatesBoard: true,
    async execute(action, tasksById, input, _provenance, warnings) {
      const task = action.candidate.taskId
        ? tasksById.get(action.candidate.taskId)
        : undefined;
      if (!task || !action.move) {
        return { outcome: "skipped", detail: "no task", reason: "no task" };
      }
      const refusal = moveRefusal(task, action.move);
      if (refusal) {
        return {
          outcome: "skipped",
          detail: refusal.detail,
          reason: refusal.reason,
        };
      }
      return input.executor.move(
        task,
        action.move,
        input.protectedPaths,
        warnings,
      );
    },
  },
  inbox: {
    mutatesBoard: false,
    execute(action, _tasksById, input, provenance) {
      return input.executor.inbox(
        action.with as unknown as InboxActionInput,
        provenance,
      );
    },
  },
  createTask: {
    mutatesBoard: true,
    execute(action, _tasksById, input, provenance) {
      return input.executor.createTask(
        action.with as unknown as CreateTaskActionInput,
        provenance,
      );
    },
  },
  message: {
    mutatesBoard: true,
    execute(action, _tasksById, input, provenance) {
      return input.executor.message(
        action.with as unknown as MessageActionInput,
        provenance,
      );
    },
  },
  suggestReviewers: {
    mutatesBoard: false,
    async execute(action, tasksById, input, provenance) {
      const task = action.candidate.taskId
        ? tasksById.get(action.candidate.taskId)
        : undefined;
      if (!task) {
        return { outcome: "skipped", detail: "no task", reason: "no task" };
      }
      if (!input.executor.suggestReviewers) {
        return {
          outcome: "skipped",
          detail: "reviewer suggestions need GitHub access",
          reason: "not available",
        };
      }
      return input.executor.suggestReviewers(
        task,
        (action.with ?? {}) as SuggestReviewersActionInput,
        provenance,
      );
    },
  },
};

/** `YYYY-MM-DD` → that day's start (UTC); ISO passes through. */
function normalizeSince(since: string | undefined): string | undefined {
  if (!since) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(since) ? `${since}T00:00:00.000Z` : since;
}
