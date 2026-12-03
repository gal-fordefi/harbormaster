// Shell panes opened for a task with a line to run (docs/pr-ops-port/
// sign-gate.md): the inbox's Sign & push queues the commit + push line for a
// task here; the task's `TaskWorkspace` applies its queue once mounted,
// opening (or reusing) the task's one "Sign & push" shell pane. The line
// itself travels through the in-memory `pane-input-mailbox.ts` rather than
// persisted dockview params.

import {
  createTaskQueueStore,
  emptyTaskQueueState,
  enqueueTaskItem,
  type TaskQueueState,
  takeTaskItems,
} from "./task-queue-store";

/** One queued shell open: run `command` in a shell in `cwd`. */
export interface TaskShellOpen {
  cwd: string;
  command: string;
}

export type TaskShellState = TaskQueueState<TaskShellOpen>;

export const EMPTY_TASK_SHELL_STATE: TaskShellState = emptyTaskQueueState();

/** The dockview panel id of a task's one Sign & push shell. */
export function signPanelId(taskId: string): string {
  return `sign:${taskId}`;
}

export const enqueueShell = enqueueTaskItem<TaskShellOpen>;
export const takeShells = takeTaskItems<TaskShellOpen>;

const store = createTaskQueueStore<TaskShellOpen>();

export const useTaskShells = store.useState;

export const taskShells = {
  request: store.enqueue,
  take: store.take,
};
