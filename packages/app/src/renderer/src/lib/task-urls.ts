// Agent-opened local URLs in a task's dockview (docs/plannotator.md,
// decisions 2/3/6). Core's `task-url-opened` push and the Review button both
// queue an "open" for a task here; the task's `TaskWorkspace` applies its
// queue once it is mounted (a task whose workspace was never opened keeps
// its queue until it is). Event-driven opens never take focus or switch
// view; the review tab in the task's workspace is the only indication (no
// sidebar mark: it outlived closed or never-started reviews). Pure state
// transitions + shared queue store (`lib/task-queue-store.ts`).

import type { TaskUrlOpenedPayload } from "../../../preload/api";
import {
  createTaskQueueStore,
  emptyTaskQueueState,
  enqueueTaskItem,
  type TaskQueueState,
  takeTaskItems,
} from "./task-queue-store";

/** One queued open: the task's single review tab, or a preview tab. */
export type TaskUrlOpen =
  | {
      kind: "review";
      /** Absent: a review was just requested, the URL is not known yet. */
      url?: string;
      /** Only the Review button focuses (decision 2). */
      focus: boolean;
    }
  | { kind: "preview"; url: string };

export type TaskUrlState = TaskQueueState<TaskUrlOpen>;

export const EMPTY_TASK_URL_STATE: TaskUrlState = emptyTaskQueueState();

/** The dockview panel id of a task's one review tab. */
export function reviewPanelId(taskId: string): string {
  return `review:${taskId}`;
}

/** Whether a dockview panel id is a task's review tab. */
export function isReviewPanelId(panelId: string): boolean {
  return panelId.startsWith("review:");
}

/** Core's `task-url-opened`: a Plannotator URL navigates the review tab; anything else is a preview tab. */
export function applyUrlOpened(
  state: TaskUrlState,
  payload: TaskUrlOpenedPayload,
): TaskUrlState {
  if (payload.source === "plannotator") {
    return enqueueTaskItem(state, payload.taskId, {
      kind: "review",
      url: payload.url,
      focus: false,
    });
  }
  return enqueueTaskItem(state, payload.taskId, {
    kind: "preview",
    url: payload.url,
  });
}

/** The Review button: create or focus the review tab, showing "starting" until the URL arrives. */
export function applyReviewRequested(
  state: TaskUrlState,
  taskId: string,
): TaskUrlState {
  return enqueueTaskItem(state, taskId, { kind: "review", focus: true });
}

/** The workspace applied the task's queue. */
export const takePending = takeTaskItems<TaskUrlOpen>;

const store = createTaskQueueStore<TaskUrlOpen>();

/**
 * Listens to core's `task-url-opened` for the app's lifetime (App mounts it
 * once). Not ref-counted on subscribers: an open for a task nobody renders
 * yet must still be queued.
 */
export function startTaskUrlListener(): () => void {
  return window.harbormaster.core.onTaskUrlOpened((payload) =>
    store.update((current) => applyUrlOpened(current, payload)),
  );
}

export const useTaskUrls = store.useState;

export const taskUrls = {
  requestReviewTab: (taskId: string): void =>
    store.update((current) => applyReviewRequested(current, taskId)),
  take: store.take,
};
