// Manager-side piece of PR care (docs/pr-ops-port/pr-care.md): the per-task
// hold flag (PR Ops' "Hold"). The care loop itself has no orchestration of
// its own: the `prcare` source (engines/sources/pr-care-source.ts) decides,
// the shipped automations act through the automations runtime.

import type { Task } from "../contracts/model.js";
import type { TaskStateAccess } from "../contracts/services.js";

/** Set or clear `task.hold` under the task-state lock; resolves the task as persisted. */
export async function setTaskHold(
  tasks: Pick<TaskStateAccess, "getTask" | "patchTask">,
  taskId: string,
  hold: boolean,
  now: Date,
): Promise<Task> {
  if (!(await tasks.getTask(taskId))) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const next = await tasks.patchTask(taskId, (current) => {
    if ((current.hold === true) === hold) return undefined;
    const { hold: _previous, ...rest } = current;
    return {
      ...rest,
      ...(hold ? { hold: true } : {}),
      updatedAt: now.toISOString(),
    };
  });
  if (!next) throw new Error(`Task not found: ${taskId}`);
  return next;
}
