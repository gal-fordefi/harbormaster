// Engine: the read-only shapes automations and sources see (`task`, `repo`
// in CEL) and the config checks that go with them. Pure.

import type {
  AutomationRepoView,
  AutomationTaskView,
} from "../../contracts/automations.js";
import type {
  DeploymentPipeline,
  DeploymentStageConfig,
  GlobalConfig,
  Task,
} from "../../contracts/model.js";
import type { TaskPhase } from "../../contracts/stages.js";
import { taskTargetEnvironment } from "../target-environment.js";

/** The task's phase (the load-time migration fills it for every task). */
export function taskPhaseOf(task: Task): TaskPhase {
  return task.phase;
}

/** The task's type id (the load-time migration fills it for every task). */
export function taskTypeOf(task: Task): string {
  return task.type;
}

/** The task's stage id (the load-time migration fills it for every task). */
export function taskStageOf(task: Task): string {
  return task.stage;
}

/** A task as automations see it: absent fields are `null` so CEL never trips on a missing key. */
export function toAutomationTaskView(task: Task): AutomationTaskView {
  const pr = task.pr
    ? {
        reviewDecision: null,
        changesRequestedOnHead: null,
        humanFeedbackOnHead: null,
        reviewRequested: null,
        reviewSubmitted: null,
        headRefOid: null,
        mergeCommit: null,
        url: null,
        ...task.pr,
        role: task.pr.role ?? "author",
      }
    : null;
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    phase: taskPhaseOf(task),
    type: taskTypeOf(task),
    stage: taskStageOf(task),
    stageInputs: { ...(task.stageInputs ?? {}) },
    environment: task.environment ? { ...task.environment } : null,
    targetEnvironment: taskTargetEnvironment(task, []),
    // A Done task from before endings existed was completed (docs/language.md "Persisted state").
    outcome:
      task.outcome ?? (taskPhaseOf(task) === "done" ? "completed" : null),
    branch: task.branch ?? null,
    repository: task.repositoryId ?? null,
    pr: pr as AutomationTaskView["pr"],
    parentTaskId: task.parentTaskId ?? null,
    createdAt: task.createdAt,
    phaseChangedAt: task.stateChangedAt,
    hold: task.hold === true,
  };
}

/** {@link toAutomationTaskView} with `targetEnvironment` resolved against the task's repository environments. */
export function toAutomationTaskViewIn(
  task: Task,
  environments: readonly DeploymentStageConfig[],
): AutomationTaskView {
  return {
    ...toAutomationTaskView(task),
    targetEnvironment: taskTargetEnvironment(task, environments),
  };
}

/**
 * The environments of a repository's pipeline (`deployment.environments`;
 * `stages` is the pre-rename key the config still carries for one release).
 */
export function pipelineEnvironments(
  pipeline: DeploymentPipeline | undefined,
): DeploymentStageConfig[] {
  if (!pipeline) return [];
  const raw = pipeline as DeploymentPipeline & {
    environments?: DeploymentStageConfig[];
  };
  return raw.environments ?? raw.stages ?? [];
}

/**
 * A repository's pipeline as automations see it: an environment whose hook
 * names no registered source degrades to a manual gate (reported once by
 * `automationConfigProblems`) instead of failing every tick.
 */
export function effectivePipeline(
  pipeline: DeploymentPipeline | undefined,
  knownSources: ReadonlySet<string>,
): DeploymentPipeline | undefined {
  if (!pipeline) return undefined;
  const environments = pipelineEnvironments(pipeline).map((environment) => {
    if (!environment.hook || knownSources.has(environment.hook)) {
      return environment;
    }
    const { hook: _unknown, options: _options, ...manual } = environment;
    return manual;
  });
  // Both keys, equal: a build that still reads `stages` keeps working.
  return {
    ...pipeline,
    stages: environments,
    environments,
  } as DeploymentPipeline;
}

/** Every configured repository as automations see it. */
export function repositoryViews(
  config: GlobalConfig,
  knownSources: ReadonlySet<string>,
): AutomationRepoView[] {
  return Object.entries(config.repositories ?? {}).map(([id, entry]) =>
    toAutomationRepoView(id, entry.deployment, knownSources),
  );
}

export function toAutomationRepoView(
  id: string,
  pipeline: DeploymentPipeline | undefined,
  knownSources: ReadonlySet<string>,
): AutomationRepoView {
  const effective = effectivePipeline(pipeline, knownSources);
  return {
    id,
    deployment: {
      environments: pipelineEnvironments(effective).map((environment) => ({
        id: environment.id,
        label: environment.label,
        ...(environment.hook ? { hook: environment.hook } : {}),
        options: environment.options ?? {},
      })),
    },
  };
}

/** Human-readable problems with the automation parts of a loaded config. */
export function automationConfigProblems(
  config: GlobalConfig,
  knownSources: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  for (const [repositoryId, repository] of Object.entries(
    config.repositories ?? {},
  )) {
    for (const environment of pipelineEnvironments(repository.deployment)) {
      if (environment.hook && !knownSources.has(environment.hook)) {
        problems.push(
          `Config repositories.${repositoryId} environment ${environment.id} uses unregistered hook "${environment.hook}" (treated as a manual environment)`,
        );
      }
    }
  }
  return problems;
}
