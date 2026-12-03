// Engine: automation matching, condition evaluation, action rendering and
// per-tick arbitration. Owns no I/O: the JS escape hatch and the current
// tasks/facts are injected, and the result is a plan the manager executes
// (or `automationsCheck` reports). Scoping (docs/automations.md A6): a task's
// type file first, then General; an event with no task only runs General.
// Arbitration: one `move` per task per tick, the first matching automation in
// that order wins (illegal or no-op moves are skipped so the next automation
// gets its turn, like the old mover arbiter); every matching `inbox` /
// `createTask` / `message` runs. A thrown condition or action is a no-op
// plus a warning.

import {
  type Automation,
  type AutomationActionSpec,
  type AutomationFile,
  type AutomationVariables,
  BUILTIN_AUTOMATION_ACTIONS,
  type CloudEvent,
  type StageMoveActionInput,
} from "../../contracts/automations.js";
import type { DeploymentStageConfig, Task } from "../../contracts/model.js";
import type {
  StageDefinition,
  TaskOutcome,
  TaskPhase,
  TaskTypeDefinition,
} from "../../contracts/stages.js";
import { RETIRED_PHASE_NAMES } from "../../utilities/legacy-task-state.js";
import { PRODUCTION_STAGE } from "../deployment.js";
import { isAllowedTransition } from "../task-transitions.js";
import { activeAutomations, matchesEventType } from "./automation-files.js";
import { evaluateCondition, renderTemplate } from "./cel.js";
import { taskIdOfSubject } from "./snapshot-diff.js";
import { taskPhaseOf, taskStageOf, taskTypeOf } from "./views.js";

/** An automation whose `on` matched an event (and, once evaluated, whose `if` held). */
export interface AutomationCandidate {
  automation: Automation;
  /** Index in the task's active automation list (arbitration order). */
  order: number;
  event: CloudEvent;
  taskId?: string;
  variables: AutomationVariables;
  /** Re-evaluated from the pending-move queue rather than a fresh event. */
  retry?: boolean;
}

/** A resolved `move` target. */
export interface ResolvedMove {
  /** The target stage id (a stage of the task's own type). */
  stageId: string;
  stageLabel: string;
  phase: TaskPhase;
  /** For a deploy stage: the environment to enter (explicit, else the repository's first / the environment-less wait). */
  environmentId?: string;
  /** Stage inputs (trimmed, blanks dropped). */
  inputs?: Record<string, string>;
  /** Run the stage behavior's on-entry action. */
  enter: boolean;
  /** For a move into done: how the task ends. */
  outcome?: TaskOutcome;
  /** The behavior of the stage the task is leaving (for the "cannot leave a deploy wait" guard). */
  fromBehavior?: string;
}

export interface PlannedAutomationAction {
  candidate: AutomationCandidate;
  /** `move` / `inbox` / `createTask` / `message`. */
  action: string;
  /** The `do` entry as written (`js:…` for a JS action's output). */
  source: string;
  line: number;
  with: Record<string, unknown>;
  move?: ResolvedMove;
  /** `run` = execute; the rest are already decided no-ops. */
  status: "run" | "superseded" | "skipped" | "failed";
  detail?: string;
  /** Short plain-words cause of a non-`run` status (see AuditActionEntry.reason). */
  reason?: string;
}

export interface AutomationWarning {
  message: string;
  automation?: Automation;
  eventId?: string;
  taskId?: string;
}

/** Injected I/O and lookups. */
export interface EvaluationContext {
  files: readonly AutomationFile[];
  task(taskId: string): Task | undefined;
  variables(event: CloudEvent, task: Task | undefined): AutomationVariables;
  /** Deploy environments (effective) of a repository. */
  environments(
    repositoryId: string | undefined,
  ): readonly DeploymentStageConfig[];
  /** The loaded definition of a task type (built-in fallback included). */
  type(typeId: string): TaskTypeDefinition | undefined;
  /** Call a `js:./file.mjs#fn` reference with one argument. */
  callJs(reference: string, argument: unknown): Promise<unknown>;
}

const BUILTIN_ACTIONS = new Set<string>(BUILTIN_AUTOMATION_ACTIONS);

/**
 * Every (automation, event) pair whose `on` matches and whose condition
 * holds, at most one per (automation, task): two events about one task in a
 * tick never run an automation's actions twice. `pending` (re-evaluated
 * moves) is matched by file and id against the task's current automation
 * list (by id alone for entries queued before the rename, whose file was
 * `rules.yaml`).
 */
export async function matchAutomations(
  events: readonly CloudEvent[],
  pending: ReadonlyArray<{ ruleId: string; file?: string; event: CloudEvent }>,
  context: EvaluationContext,
): Promise<{
  candidates: AutomationCandidate[];
  warnings: AutomationWarning[];
}> {
  const candidates: AutomationCandidate[] = [];
  const warnings: AutomationWarning[] = [];
  const seen = new Set<string>();

  const consider = async (
    automation: Automation,
    order: number,
    event: CloudEvent,
    task: Task | undefined,
    retry: boolean,
  ) => {
    const key = `${automation.file}#${automation.id}#${task?.id ?? `event:${event.id}`}`;
    if (seen.has(key)) return;
    const variables = context.variables(event, task);
    try {
      if (!(await conditionHolds(automation, variables, context))) return;
    } catch (error) {
      warnings.push({
        message: `Automation ${automation.id} (${automation.file}:${automation.line}): condition failed: ${describe(error)}`,
        automation,
        eventId: event.id,
        ...(task ? { taskId: task.id } : {}),
      });
      return;
    }
    seen.add(key);
    candidates.push({
      automation,
      order,
      event,
      ...(task ? { taskId: task.id } : {}),
      variables,
      ...(retry ? { retry: true } : {}),
    });
  };

  for (const event of events) {
    const taskId = taskIdOfSubject(event.subject);
    const task = taskId ? context.task(taskId) : undefined;
    // An event about a task that no longer exists is not evaluated.
    if (taskId && !task) continue;
    const automations = activeAutomations(
      context.files,
      task ? taskTypeOf(task) : undefined,
    );
    for (const [order, automation] of automations.entries()) {
      if (
        !automation.on.some((pattern) => matchesEventType(pattern, event.type))
      ) {
        continue;
      }
      await consider(automation, order, event, task, false);
    }
  }
  for (const entry of pending) {
    const taskId = taskIdOfSubject(entry.event.subject);
    const task = taskId ? context.task(taskId) : undefined;
    if (!task) continue;
    const automations = activeAutomations(context.files, taskTypeOf(task));
    let order = automations.findIndex(
      (automation) =>
        automation.id === entry.ruleId && automation.file === entry.file,
    );
    if (order < 0) {
      order = automations.findIndex(
        (automation) => automation.id === entry.ruleId,
      );
    }
    const automation = automations[order];
    if (!automation) continue;
    await consider(automation, order, entry.event, task, true);
  }
  return { candidates, warnings };
}

async function conditionHolds(
  automation: Automation,
  variables: AutomationVariables,
  context: EvaluationContext,
): Promise<boolean> {
  if (automation.if === undefined) return true;
  if (automation.if.startsWith("js:")) {
    const result = await context.callJs(automation.if, variables);
    if (typeof result !== "boolean") {
      throw new Error(`${automation.if} must return a boolean`);
    }
    return result;
  }
  return evaluateCondition(automation.if, variables);
}

/**
 * Render every candidate's actions and arbitrate moves: candidates run in
 * list order (type file first, then General); per task the first legal,
 * non-no-op move wins and later ones are `superseded`.
 */
export async function planActions(
  candidates: readonly AutomationCandidate[],
  context: EvaluationContext,
): Promise<{
  actions: PlannedAutomationAction[];
  warnings: AutomationWarning[];
}> {
  const ordered = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => a.candidate.order - b.candidate.order || a.index - b.index)
    .map((entry) => entry.candidate);
  const actions: PlannedAutomationAction[] = [];
  const warnings: AutomationWarning[] = [];
  const movedBy = new Map<string, string>();

  for (const candidate of ordered) {
    const specs = await expandActions(candidate, context, actions);
    for (const { spec, source } of specs) {
      const line = spec.line ?? candidate.automation.line;
      const base = {
        candidate,
        action: spec.action,
        source,
        line,
      };
      let rendered: Record<string, unknown>;
      try {
        rendered = (renderTemplate(spec.with ?? {}, candidate.variables) ??
          {}) as Record<string, unknown>;
      } catch (error) {
        actions.push({
          ...base,
          with: spec.with ?? {},
          status: "failed",
          detail: `template failed: ${describe(error)}`,
          reason: "template error",
        });
        continue;
      }
      if (spec.action !== "move") {
        actions.push({ ...base, with: rendered, status: "run" });
        continue;
      }
      const task = candidate.taskId
        ? context.task(candidate.taskId)
        : undefined;
      if (!task) {
        actions.push({
          ...base,
          with: rendered,
          status: "skipped",
          detail: "move needs a task-bound event",
          reason: "no task",
        });
        continue;
      }
      let move: ResolvedMove;
      try {
        move = resolveMove(task, rendered as unknown as StageMoveActionInput, {
          type: context.type(taskTypeOf(task)),
          environments: context.environments(task.repositoryId),
        });
      } catch (error) {
        actions.push({
          ...base,
          with: rendered,
          status: "failed",
          detail: describe(error),
          reason: "invalid move",
        });
        continue;
      }
      const winner = movedBy.get(task.id);
      if (winner) {
        actions.push({
          ...base,
          with: rendered,
          move,
          status: "superseded",
          detail: `automation ${winner} moves this task this tick`,
          reason: "an earlier automation won",
        });
        continue;
      }
      const refusal = moveRefusal(task, move);
      if (refusal) {
        actions.push({
          ...base,
          with: rendered,
          move,
          status: "skipped",
          detail: refusal.detail,
          reason: refusal.reason,
        });
        continue;
      }
      movedBy.set(task.id, candidate.automation.id);
      actions.push({ ...base, with: rendered, move, status: "run" });
    }
  }
  return { actions, warnings };
}

/** A candidate's `do` list with JS actions expanded into the built-in actions they return. */
async function expandActions(
  candidate: AutomationCandidate,
  context: EvaluationContext,
  failures: PlannedAutomationAction[],
): Promise<Array<{ spec: AutomationActionSpec; source: string }>> {
  const expanded: Array<{ spec: AutomationActionSpec; source: string }> = [];
  for (const spec of candidate.automation.do) {
    if (!spec.action.startsWith("js:")) {
      expanded.push({ spec, source: spec.action });
      continue;
    }
    try {
      const rendered = (renderTemplate(spec.with ?? {}, candidate.variables) ??
        {}) as Record<string, unknown>;
      const result = await context.callJs(spec.action, {
        ...candidate.variables,
        with: rendered,
      });
      for (const produced of toActionSpecs(result)) {
        expanded.push({
          spec: { ...produced, ...(spec.line ? { line: spec.line } : {}) },
          source: spec.action,
        });
      }
    } catch (error) {
      failures.push({
        candidate,
        action: spec.action,
        source: spec.action,
        line: spec.line ?? candidate.automation.line,
        with: spec.with ?? {},
        status: "failed",
        detail: describe(error),
        reason: "script error",
      });
    }
  }
  return expanded;
}

/** A JS action returns nothing, one built-in action spec, or a list of them. */
function toActionSpecs(result: unknown): AutomationActionSpec[] {
  if (result === undefined || result === null) return [];
  const list = Array.isArray(result) ? result : [result];
  return list.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof (entry as { action?: unknown }).action !== "string" ||
      !BUILTIN_ACTIONS.has((entry as { action: string }).action)
    ) {
      throw new Error(
        "a JS action must return { action: move|inbox|createTask|message|suggestReviewers, with } (or a list of them)",
      );
    }
    const { action, with: input } = entry as {
      action: string;
      with?: Record<string, unknown>;
    };
    return { action, ...(input ? { with: input } : {}) };
  });
}

/**
 * Allowed phase transitions (today's state transitions renamed; mirrors
 * `engines/task-transitions.ts`): Done is reached from Backlog (discarding
 * a parked idea), In progress and Waiting; only Reopen leaves it.
 */
/** What `resolveMove` needs to know besides the task: its type and the repository's environments. */
export interface MoveLookup {
  /** The task's type definition; absent when its type does not load. */
  type: TaskTypeDefinition | undefined;
  /** The repository's effective deploy environments, in order (empty = no pipeline). */
  environments: readonly DeploymentStageConfig[];
}

/**
 * Resolve a `move` input against the task (pure; throws on bad input).
 * `to` is a stage id of the task's own type, or a phase id meaning "the
 * type's first stage in that phase" (a stage id wins when both match;
 * docs/automations.md A7).
 */
export function resolveMove(
  task: Task,
  input: StageMoveActionInput,
  lookup: MoveLookup,
): ResolvedMove {
  const typeId = taskTypeOf(task);
  const type = lookup.type;
  if (!type) throw new Error(`Unknown task type: ${typeId}`);
  const to = typeof input.to === "string" ? input.to.trim() : "";
  if (!to) throw new Error("move.to must name a stage or a phase");
  const stage: StageDefinition | undefined =
    type.stages.find((candidate) => candidate.id === to) ??
    type.stages.find((candidate) => candidate.phase === to);
  if (!stage) {
    const retired = RETIRED_PHASE_NAMES[to];
    throw new Error(
      `no stage ${to} in type ${typeId}${retired ? ` (${to} is now ${retired})` : ""}`,
    );
  }
  const current = type.stages.find(
    (candidate) => candidate.id === taskStageOf(task),
  );
  const inputs = Object.fromEntries(
    Object.entries(input.input ?? {}).flatMap(([key, value]) => {
      const text = String(value).trim();
      return text ? [[key, text]] : [];
    }),
  );
  const move: ResolvedMove = {
    stageId: stage.id,
    stageLabel: stage.label,
    phase: stage.phase,
    enter: input.enter === true,
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    ...(current?.behavior ? { fromBehavior: current.behavior } : {}),
  };
  if (stage.behavior === "deploy") {
    const requested = input.environment?.trim();
    const environment = requested
      ? requested === PRODUCTION_STAGE.id
        ? PRODUCTION_STAGE
        : lookup.environments.find((candidate) => candidate.id === requested)
      : (lookup.environments[0] ?? PRODUCTION_STAGE);
    if (!environment) {
      throw new Error(`Unknown deployment environment: ${requested}`);
    }
    move.environmentId = environment.id;
  } else if (input.environment) {
    throw new Error(
      `stage ${stage.id} has no deploy environments (environment: ${input.environment})`,
    );
  }
  if (stage.phase === "done") {
    const outcome = input.outcome ?? "completed";
    if (outcome !== "completed" && outcome !== "dropped") {
      throw new Error(
        `move.outcome must be completed or dropped (got ${JSON.stringify(outcome)})`,
      );
    }
    move.outcome = outcome;
  }
  return move;
}

/** Why a move was refused: the long sentence and the short label, set where the cause is known. */
export interface MoveRefusal {
  detail: string;
  reason: string;
}

/** Why a resolved move cannot (or need not) apply to the task as it is now. */
export function moveRefusal(
  task: Task,
  move: ResolvedMove,
): MoveRefusal | undefined {
  const from = taskPhaseOf(task);
  if (!isAllowedTransition(from, move.phase)) {
    return {
      detail: `illegal move from ${from} to ${move.phase}`,
      reason: "move not allowed",
    };
  }
  // pi-home's `developmentDisposition`: merged work waiting on a deployment
  // is historical; sending it back to In progress would re-enter the
  // pipeline on the next refresh (the merged PR is still merged).
  if (
    from === "waiting" &&
    move.fromBehavior === "deploy" &&
    move.phase === "in-progress"
  ) {
    return {
      detail:
        "A task waiting on deployment cannot return to In progress (its PR is already merged); create a follow-up task instead",
      reason: "move not allowed",
    };
  }
  if (
    taskStageOf(task) === move.stageId &&
    sameEnvironment(task, move) &&
    sameInputs(task.stageInputs, move.inputs)
  ) {
    return {
      detail: `already ${describeStage(move)}`,
      reason: "already there",
    };
  }
  return undefined;
}

function sameEnvironment(task: Task, move: ResolvedMove): boolean {
  if (move.environmentId === undefined) return true;
  return (task.environment?.id ?? PRODUCTION_STAGE.id) === move.environmentId;
}

function sameInputs(
  current: Readonly<Record<string, string>> | undefined,
  next: Readonly<Record<string, string>> | undefined,
): boolean {
  return (
    JSON.stringify(sortedEntries(current)) ===
    JSON.stringify(sortedEntries(next))
  );
}

function sortedEntries(
  record: Readonly<Record<string, string>> | undefined,
): Array<[string, string]> {
  return Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

function describeStage(move: ResolvedMove): string {
  return `in ${move.stageId}${move.environmentId ? ` (${move.environmentId})` : ""}`;
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0] ?? text;
}
