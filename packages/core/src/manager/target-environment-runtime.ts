// Manager helper: the per-task target environment override
// (docs/pr-ops-port/target-env.md). Validates the requested target against
// the task's repository environments (engines/target-environment.ts) and
// writes only `Task.targetEnvironment`; the next refresh's automations read
// it through `task.targetEnvironment`.

import type { Task } from "../contracts/model.js";
import type {
  Clock,
  ConfigAccess,
  TaskStateAccess,
} from "../contracts/services.js";
import { pipelineEnvironments } from "../engines/automations/views.js";
import { targetEnvironmentOverride } from "../engines/target-environment.js";

export interface TargetEnvironmentRuntimeDeps {
  tasks: TaskStateAccess;
  config: ConfigAccess;
  clock: Clock;
  /** Announce a changed task (board push). */
  publish(task: Task): Promise<void>;
}

export class TargetEnvironmentRuntime {
  constructor(private readonly deps: TargetEnvironmentRuntimeDeps) {}

  /** Set (`target`) or clear (`null`) the task's override; resolves the task as persisted. */
  async set(taskId: string, target: string | null): Promise<Task> {
    const task = await this.deps.tasks.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    let value: string | undefined;
    if (target !== null && target.trim()) {
      const config = await this.deps.config.load();
      const deployment = task.repositoryId
        ? config.repositories?.[task.repositoryId]?.deployment
        : undefined;
      value = targetEnvironmentOverride(
        target,
        pipelineEnvironments(deployment),
      );
    }
    let changed = false;
    const saved = await this.deps.tasks.patchTask(taskId, (current) => {
      if (current.targetEnvironment === value) return undefined;
      changed = true;
      const { targetEnvironment: _previous, ...rest } = current;
      return {
        ...rest,
        ...(value ? { targetEnvironment: value } : {}),
        updatedAt: this.deps.clock.now().toISOString(),
      };
    });
    if (!saved) throw new Error(`Task not found: ${taskId}`);
    if (changed) await this.deps.publish(saved);
    return saved;
  }
}
