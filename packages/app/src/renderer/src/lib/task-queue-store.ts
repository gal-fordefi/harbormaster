// Shared per-task FIFO queue store (`useSyncExternalStore`) used by
// `lib/task-urls.ts` and `lib/task-shells.ts`: producers enqueue opens for a
// task before or after its `TaskWorkspace` mounts; the workspace drains its
// queue once mounted. Pure state transitions + tiny store factory.

import { useSyncExternalStore } from "react";

export interface TaskQueueState<T> {
  /** Queued entries not yet applied by the task's workspace, oldest first. */
  pending: Readonly<Record<string, readonly T[]>>;
}

export function emptyTaskQueueState<T>(): TaskQueueState<T> {
  return { pending: {} };
}

export function enqueueTaskItem<T>(
  state: TaskQueueState<T>,
  taskId: string,
  item: T,
): TaskQueueState<T> {
  return {
    pending: {
      ...state.pending,
      [taskId]: [...(state.pending[taskId] ?? []), item],
    },
  };
}

export function takeTaskItems<T>(
  state: TaskQueueState<T>,
  taskId: string,
): TaskQueueState<T> {
  if (!state.pending[taskId]) return state;
  const { [taskId]: _taken, ...rest } = state.pending;
  return { pending: rest };
}

export interface TaskQueueStore<T> {
  useState(): TaskQueueState<T>;
  get(): TaskQueueState<T>;
  update(fn: (current: TaskQueueState<T>) => TaskQueueState<T>): void;
  enqueue(taskId: string, item: T): void;
  take(taskId: string): void;
}

export function createTaskQueueStore<T>(): TaskQueueStore<T> {
  let current: TaskQueueState<T> = emptyTaskQueueState<T>();
  const listeners = new Set<() => void>();

  function set(next: TaskQueueState<T>): void {
    if (next === current) return;
    current = next;
    for (const listener of Array.from(listeners)) listener();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  const getSnapshot = (): TaskQueueState<T> => current;

  return {
    useState: () => useSyncExternalStore(subscribe, getSnapshot),
    get: getSnapshot,
    update: (fn) => set(fn(current)),
    enqueue: (taskId, item) => set(enqueueTaskItem(current, taskId, item)),
    take: (taskId) => set(takeTaskItems(current, taskId)),
  };
}
