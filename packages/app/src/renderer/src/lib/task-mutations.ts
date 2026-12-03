// Shared task-action rules + mutations: the pure "is this action allowed"
// checks and the IPC-calling mutations behind the task verbs (Start,
// Move to…, Done, Drop, Change type…) plus Reopen and Archive (see
// TaskActions.tsx), extracted so Board.tsx's single-key shortcuts (s/r/x)
// and drag gestures drive the exact same path the buttons do — no second
// implementation to drift out of sync. Stages (In review, Waiting on reply,
// Deploying, …) are data passed to the one `moveTask` verb, never verbs here.
import type {
  ChangeTaskTypeRefusal,
  StageMoveOptions,
  Task,
  TaskOutcome,
  TaskTypeDefinition,
  ToDoneForce,
} from "../../../preload/api";
import {
  type ConfirmOption,
  requestConfirm,
  requestConfirmWithOption,
} from "../confirm";
import { describeThrown, pushToast } from "../toast";
import {
  doneLosesCommentsLine,
  endReviewSession,
  reviewUrlFor,
  unsentReviewComments,
} from "./review-close";
import { stageIdForPhase, taskPhase } from "./task-stage";

type PhaseLike = Pick<Task, "phase" | "state">;

export function canStart(task: PhaseLike): boolean {
  return taskPhase(task) === "backlog";
}

/** Whether the Move to… picker applies (which stages fit is core's call, per stage). */
export function canMoveTo(task: PhaseLike): boolean {
  const phase = taskPhase(task);
  return phase === "in-progress" || phase === "waiting";
}

export function canDone(task: PhaseLike): boolean {
  return taskPhase(task) !== "done";
}

/** Drop finishes a task like Done does, so it applies to the same tasks. */
export function canDrop(task: PhaseLike): boolean {
  return canDone(task);
}

export function canReopen(task: PhaseLike): boolean {
  return taskPhase(task) === "done";
}

/** Any task still on the board can be archived (one not yet Done completes on the way). */
export function canArchive(task: Pick<Task, "archivedAt">): boolean {
  return !task.archivedAt;
}

/** Whether the Hold toggle applies: a started task with its own PR (PR care's scope), or one already held. */
export function canHold(task: PhaseLike & Pick<Task, "pr" | "hold">): boolean {
  if (task.hold) return true;
  return canMoveTo(task) && task.pr?.role === "author";
}

export async function setTaskHoldMutation(
  taskId: string,
  hold: boolean,
): Promise<void> {
  try {
    await window.harbormaster.core.setTaskHold(taskId, hold);
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

/** Whether Change type… applies: a task already Done or archived keeps its type. */
export function canChangeType(
  task: PhaseLike & Pick<Task, "archivedAt">,
): boolean {
  return canDone(task) && !task.archivedAt;
}

/** A plain stage move (drag-and-drop, Move to…); a rejected move surfaces as an error toast. */
export async function moveTaskMutation(
  taskId: string,
  stageId: string,
  options?: StageMoveOptions,
): Promise<void> {
  try {
    await window.harbormaster.core.moveTask(taskId, stageId, options);
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

/**
 * Start: move a backlog task to its type's first In progress stage; core's
 * Start path creates the branch + worktree (repository-backed tasks) on the
 * way. The stage id comes from the loaded types (`types`), else from a fresh
 * `listTaskTypes`, else the phase id (core resolves a phase id the same way).
 */
export async function startTaskMutation(
  task: Pick<Task, "id" | "type">,
  types?: readonly TaskTypeDefinition[],
): Promise<void> {
  try {
    const known =
      types && types.length > 0
        ? types
        : await window.harbormaster.core.listTaskTypes().catch(() => []);
    const stageId = stageIdForPhase(known, task.type, "in-progress");
    await window.harbormaster.core.moveTask(task.id, stageId);
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

type OpenTaskRequestListener = (taskId: string) => void;
const openTaskRequestListeners = new Set<OpenTaskRequestListener>();

/**
 * Ask the app shell (App.tsx) to open a task's workspace and focus it, from
 * a place that has no handle on the shell (a header button that just
 * created a task). Returns the unsubscribe for the shell's listener.
 */
export function subscribeOpenTaskRequests(
  listener: OpenTaskRequestListener,
): () => void {
  openTaskRequestListeners.add(listener);
  return () => {
    openTaskRequestListeners.delete(listener);
  };
}

function requestOpenTask(taskId: string): void {
  for (const listener of openTaskRequestListeners) listener(taskId);
}

/** Whether a `changeTaskType` result is a refusal (the type's needs are not met). */
export function isTypeChangeRefusal(
  result: Task | ChangeTaskTypeRefusal,
): result is ChangeTaskTypeRefusal {
  return "refused" in result && result.refused === true;
}

/**
 * Change type… (docs/language.md C8, docs/automations.md A15): core changes
 * the task's type when it already has what the new type needs (or has not
 * started). When it refuses, the reason is the question and **Continue as
 * <type>** is the answer: a new task of that type with the conversation
 * forked in, started and opened; the source task is left as it is.
 */
export async function changeTaskTypeMutation(
  task: Pick<Task, "id">,
  type: Pick<TaskTypeDefinition, "id" | "label">,
  types?: readonly TaskTypeDefinition[],
): Promise<void> {
  try {
    const result = await window.harbormaster.core.changeTaskType(
      task.id,
      type.id,
    );
    if (!isTypeChangeRefusal(result)) return;
    if (!result.canContinueAs) {
      pushToast(result.reason, "error");
      return;
    }
    const confirmed = await requestConfirm({
      title: `Can't change to ${type.label}`,
      message: result.reason,
      lines: [
        `Continue as ${type.label} starts a new task with this conversation forked in. This task stays as it is.`,
      ],
      confirmLabel: `Continue as ${type.label}`,
    });
    if (!confirmed) return;
    const created = await window.harbormaster.core.continueAsType(
      task.id,
      type.id,
    );
    await startTaskMutation(created, types);
    requestOpenTask(created.id);
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

type TaskPanesClosingListener = (taskId: string) => void;
const panesClosingListeners = new Set<TaskPanesClosingListener>();

/**
 * A confirmed Done is about to end the processes in the task's worktree:
 * the app shell (App.tsx) closes the task's workspace so no pane is left
 * attached to a killed pty. Returns the unsubscribe.
 */
export function subscribeTaskPanesClosing(
  listener: TaskPanesClosingListener,
): () => void {
  panesClosingListeners.add(listener);
  return () => {
    panesClosingListeners.delete(listener);
  };
}

/**
 * The "Complete with active tasks below?" question (docs/task-trees.md
 * decision 12): every active task below is listed, and the opt-in checkbox
 * "Also stop these N tasks" carries the warning. Unchecked by default; the
 * confirm bus resets it every time the dialog opens.
 */
export function activeTasksQuestion(
  tasks: readonly { id: string; title: string }[],
  detail: string,
): {
  question: {
    title: string;
    message: string;
    lines: string[];
    confirmLabel: string;
  };
  option: ConfirmOption;
} {
  const count = tasks.length;
  return {
    question: {
      title: "Complete with active tasks below?",
      message:
        count > 0
          ? `${count} task${count === 1 ? " is" : "s are"} still active below it. They keep running and stay nested under it once it's Done.`
          : `They keep running and stay nested under it once it's Done. (${detail})`,
      lines: tasks.map((task) => `\u2022 ${task.title}`),
      confirmLabel: "Complete anyway",
    },
    option: {
      label:
        count === 1 ? "Also stop this task" : `Also stop these ${count} tasks`,
      warning:
        "Their agents are interrupted mid-work. The tasks stay on the board; worktrees and uncommitted changes are left as they are.",
      testId: "done-stop-descendants",
    },
  };
}

/** What the single Done question looks like (title, button), body lines from core. */
export const DONE_QUESTION = {
  title: "Mark done?",
  confirmLabel: "Mark done",
} as const;

/** Drop asks the same question (same lines, same cleanup), worded as a drop. */
export const DROP_QUESTION = {
  title: "Drop task?",
  confirmLabel: "Drop",
} as const;

/**
 * Archiving always asks: the Done question (its lines, if the task is not
 * Done yet), worded as an archive, led by what archiving itself does.
 */
export const ARCHIVE_QUESTION = {
  title: "Archive?",
  confirmLabel: "Archive",
  line: "It leaves the board; the sidebar's Archived section and Done's “show archived” still list it.",
} as const;

/**
 * Move a task to Done (button, `x`, a drop on Done, an inbox action). One
 * small question, its lines computed by core up front (worktree removed,
 * uncommitted changes discarded, unmerged branch deleted, pane closed);
 * Enter confirms, cancel leaves the task untouched. A parent with active
 * children is asked about them first (a separate question: it is about
 * other tasks). Once confirmed Done is final: the worktree housekeeping is
 * the app's (core records `task.cleanup` and retries it), so nothing here
 * ever warns about it.
 */
export function toDoneMutation(taskId: string): Promise<void> {
  return completeTaskMutation(taskId, "toDone");
}

/**
 * Drop a task: finish it as dropped (docs/language.md C7, N10). The same
 * question, lines and cleanup as Done; the ending is `outcome: "dropped"`
 * (the Done column then shows a "Dropped" chip on its card).
 */
export function dropTaskMutation(taskId: string): Promise<void> {
  return completeTaskMutation(taskId, "toDone", "dropped");
}

/**
 * Archive a task (header button, a card's ×, `e` on the board, the
 * rail's menu): off the board, kept in the sidebar's Archived section and
 * behind Done's "show archived"; its workspace closes (App.tsx).
 * Always one question (Enter confirms); a task not yet Done gets the Done
 * question's lines too and is completed exactly like `toDoneMutation`,
 * landing archived.
 */
export function archiveTaskMutation(taskId: string): Promise<void> {
  return completeTaskMutation(taskId, "archiveTask");
}

async function completeTaskMutation(
  taskId: string,
  verb: "toDone" | "archiveTask",
  outcome?: TaskOutcome,
): Promise<void> {
  const question =
    verb === "archiveTask"
      ? ARCHIVE_QUESTION
      : outcome === "dropped"
        ? DROP_QUESTION
        : DONE_QUESTION;
  // Only a drop names its ending; core's default is `completed`.
  const ending = verb === "toDone" && outcome ? { outcome } : {};
  try {
    const force: ToDoneForce = {};
    // A live review in the task's workspace closes with it; its unsent
    // comments are named in the Done question (docs/plannotator.md 9).
    const reviewUrl = reviewUrlFor(taskId);
    const unsent = await unsentReviewComments(reviewUrl);
    for (;;) {
      const result = await window.harbormaster.core[verb](taskId, {
        force,
        ...ending,
      });
      // Landed. Cleanup outcomes live on `task.cleanup` (inbox item after
      // repeated failures), never in a toast.
      if (!("requiresConfirmation" in result)) {
        if (result.warning) pushToast(result.warning, "warning");
        return;
      }
      if (result.requiresConfirmation === "activeChildren") {
        // Core asks this at most once (the answer accumulates); never loop.
        if (force.leaveChildren || force.stopDescendants) {
          pushToast(result.detail, "error");
          return;
        }
        const question = activeTasksQuestion(
          result.activeTasks ?? [],
          result.detail,
        );
        const answer = await requestConfirmWithOption(
          question.question,
          question.option,
        );
        if (!answer.confirmed) return;
        // Ticked: their agents are stopped (main does it when the Done is
        // confirmed); either way the tasks stay on the board.
        if (answer.checked) force.stopDescendants = true;
        else force.leaveChildren = true;
        continue;
      }
      if (force.confirmed) {
        pushToast(result.detail, "error");
        return;
      }
      const confirmed = await requestConfirm({
        title: question.title,
        message: "",
        lines: [
          ...(verb === "archiveTask" ? [ARCHIVE_QUESTION.line] : []),
          ...(result.lines ?? []),
          ...(unsent > 0 ? [doneLosesCommentsLine(unsent)] : []),
        ],
        enterConfirms: true,
        confirmLabel: question.confirmLabel,
      });
      if (!confirmed) return;
      // Before Done ends the worktree's processes: the agent hears
      // "closed without feedback" rather than losing its review mid-wait.
      await endReviewSession(reviewUrl);
      if (result.closesPane) {
        for (const listener of panesClosingListeners) listener(taskId);
      }
      force.confirmed = true;
    }
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

/**
 * Reopen a Done task as a new work cycle (see `CoreCommands.reopenTask`):
 * failures and the "previous conversation not found" warning both surface
 * as toasts; the board updates from the next `board-changed` push.
 */
export async function reopenTaskMutation(
  taskId: string,
  objective: string,
): Promise<void> {
  try {
    const result = await window.harbormaster.core.reopenTask(
      taskId,
      objective ? { objective } : {},
    );
    if (result.warning) pushToast(result.warning, "warning");
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

/** The question behind "Remove worktree…" (docs/import.md I15); its lines are core's. */
export const REMOVE_WORKTREE_QUESTION = {
  title: "Remove worktree?",
  confirmLabel: "Remove",
} as const;

/**
 * Remove an imported External worktree of a Done/archived task (the folder
 * only; the branch is kept). Same question/confirm protocol as Done: the
 * first call returns core's lines, the confirmed one removes.
 */
export async function removeExternalWorktreeMutation(
  taskId: string,
): Promise<void> {
  try {
    const asked = await window.harbormaster.core.removeExternalWorktree(taskId);
    if (!("requiresConfirmation" in asked)) {
      if (asked.warning) pushToast(asked.warning, "warning");
      return;
    }
    const confirmed = await requestConfirm({
      title: REMOVE_WORKTREE_QUESTION.title,
      message: "",
      lines: asked.lines ?? [],
      confirmLabel: REMOVE_WORKTREE_QUESTION.confirmLabel,
    });
    if (!confirmed) return;
    const done = await window.harbormaster.core.removeExternalWorktree(taskId, {
      force: { confirmed: true },
    });
    if ("requiresConfirmation" in done) {
      pushToast(done.detail, "error");
    } else if (done.warning) {
      pushToast(done.warning, "warning");
    }
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}
