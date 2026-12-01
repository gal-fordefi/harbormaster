import {
  Archive,
  FolderMinus,
  Loader2,
  Pause,
  Play,
  RotateCcw,
} from "lucide-react";
import type { JSX, MouseEvent } from "react";
import { useEffect, useState } from "react";
import type { Task } from "../../../preload/api";
import { useTaskTypes } from "../core-client";
import {
  archiveTaskMutation,
  canArchive,
  canChangeType,
  canDone,
  canDrop,
  canHold,
  canMoveTo,
  canReopen,
  dropTaskMutation,
  moveTaskMutation,
  removeExternalWorktreeMutation,
  reopenTaskMutation,
  setTaskHoldMutation,
  startTaskMutation,
  toDoneMutation,
} from "../lib/task-mutations";
import { taskPhase } from "../lib/task-stage";
import { ChangeTypeMenu } from "./ChangeTypeMenu";
import { type MoveChoice, MoveToDialog } from "./MoveToDialog";
import { ReopenTaskDialog } from "./ReopenTaskDialog";
import { ReviewButton } from "./ReviewButton";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";

/**
 * The focused task's workflow verbs in `TaskWorkspace`'s header — the only
 * place workflow buttons live (a board card's only button is its hover ×
 * Archive; the board drives the same verbs by key and drag): Start
 * (backlog) · Review ▾ (In progress/Waiting, see ReviewButton) · Hold
 * (a started task with its own PR: pauses PR care) · Move to… ·
 * Done · Drop · Change type…, or Reopen once Done; Archive (takes it off the
 * board, completing it first if needed) on every task not archived yet.
 * Move to… opens the shared stage picker (`MoveToDialog`); which stages
 * exist and what each does is core's stage registry, never a button here.
 * Drop finishes the task as dropped (the Done question, `outcome:
 * "dropped"`); Change type… turns a refusal into "Continue as <type>". Everything calls straight through the IPC bridge — the
 * board re-renders from the next `board-changed` push, never from a
 * locally-applied result. Thrown errors and returned warnings surface as a
 * toast (see `toast.ts`).
 */
export function TaskActions({ task }: { task: Task }): JSX.Element {
  const [busy, setBusy] = useState<
    | "start"
    | "move"
    | "hold"
    | "done"
    | "drop"
    | "reopen"
    | "archive"
    | "remove"
    | null
  >(null);
  // Remove worktree… (docs/import.md I15): a Done/archived task whose folder
  // is an imported External worktree still on disk. Read from the binding,
  // re-read whenever the task changes (removal clears `external`).
  const [externalWorktree, setExternalWorktree] = useState(false);
  const phase = taskPhase(task);
  const types = useTaskTypes();
  const finished = phase === "done" || Boolean(task.archivedAt);
  useEffect(() => {
    // `task.updatedAt` re-runs it after a removal.
    void task.updatedAt;
    if (!finished) {
      setExternalWorktree(false);
      return;
    }
    let cancelled = false;
    void window.harbormaster.core
      .getTaskWorkspace(task.id)
      .then((binding) => {
        if (!cancelled) {
          setExternalWorktree(
            Boolean(binding?.external && binding.worktreePath),
          );
        }
      })
      .catch(() => {
        if (!cancelled) setExternalWorktree(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.id, task.updatedAt, finished]);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);

  const moveAllowed = canMoveTo(task);
  const doneAllowed = canDone(task);
  const dropAllowed = canDrop(task);
  function stopClick(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation();
  }

  async function handleStart(
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    stopClick(event);
    if (busy) return;
    setBusy("start");
    try {
      await startTaskMutation(task, types);
    } finally {
      setBusy(null);
    }
  }

  async function handleHold(
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    stopClick(event);
    if (busy) return;
    setBusy("hold");
    try {
      await setTaskHoldMutation(task.id, !task.hold);
    } finally {
      setBusy(null);
    }
  }

  function handleMoveClick(event: MouseEvent<HTMLButtonElement>): void {
    stopClick(event);
    if (busy) return;
    setMoveOpen(true);
  }

  async function handleMoveConfirm(choice: MoveChoice): Promise<void> {
    setMoveOpen(false);
    if (busy) return;
    setBusy("move");
    try {
      await moveTaskMutation(task.id, choice.stageId, choice.options);
    } finally {
      setBusy(null);
    }
  }

  async function handleToDone(
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    stopClick(event);
    if (busy) return;
    setBusy("done");
    try {
      await toDoneMutation(task.id);
    } finally {
      setBusy(null);
    }
  }

  async function handleDrop(
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    stopClick(event);
    if (busy) return;
    setBusy("drop");
    try {
      await dropTaskMutation(task.id);
    } finally {
      setBusy(null);
    }
  }

  async function handleArchive(
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    stopClick(event);
    if (busy) return;
    setBusy("archive");
    try {
      await archiveTaskMutation(task.id);
    } finally {
      setBusy(null);
    }
  }

  const archiveButton = canArchive(task) && (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy !== null}
      onClick={handleArchive}
      data-testid={`archive-task-button-${task.id}`}
      title={
        phase === "done"
          ? "Archive: take it off the board (the sidebar's Archived section lists it) (e)"
          : "Archive: mark it done and take it off the board (e)"
      }
    >
      {busy === "archive" ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : (
        <Archive className="h-3.5 w-3.5" />
      )}
      Archive
      <Kbd>e</Kbd>
    </Button>
  );

  async function handleRemoveWorktree(
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    stopClick(event);
    if (busy) return;
    setBusy("remove");
    try {
      await removeExternalWorktreeMutation(task.id);
    } finally {
      setBusy(null);
    }
  }

  const removeWorktreeButton = finished && externalWorktree && (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy !== null}
      onClick={handleRemoveWorktree}
      data-testid={`remove-worktree-button-${task.id}`}
      title="Remove the imported worktree folder (the branch is kept)"
    >
      {busy === "remove" ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : (
        <FolderMinus className="h-3.5 w-3.5" />
      )}
      Remove worktree…
    </Button>
  );

  function handleReopenClick(event: MouseEvent<HTMLButtonElement>): void {
    stopClick(event);
    if (busy) return;
    setReopenOpen(true);
  }

  async function handleReopenConfirm(objective: string): Promise<void> {
    setReopenOpen(false);
    if (busy) return;
    setBusy("reopen");
    try {
      await reopenTaskMutation(task.id, objective);
    } finally {
      setBusy(null);
    }
  }

  if (canReopen(task)) {
    return (
      <div
        className="flex items-center gap-1.5"
        data-testid={`task-actions-${task.id}`}
      >
        <Button
          size="sm"
          variant="secondary"
          disabled={busy !== null}
          onClick={handleReopenClick}
          data-testid={`reopen-task-button-${task.id}`}
          title="Reopen: back to In progress with a fresh branch + worktree, continuing the previous conversation"
        >
          {busy === "reopen" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RotateCcw className="h-3.5 w-3.5" />
          )}
          Reopen
        </Button>
        {removeWorktreeButton}
        {archiveButton}
        {/* Clicks inside the dialog must not bubble to the header's hosts. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: event-propagation boundary only, not an interactive element. */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: same — keyboard events are handled by the dialog itself. */}
        <div onClick={(event) => event.stopPropagation()}>
          <ReopenTaskDialog
            open={reopenOpen}
            title={task.title}
            onCancel={() => setReopenOpen(false)}
            onConfirm={(objective) => void handleReopenConfirm(objective)}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex items-center gap-1.5"
      data-testid={`task-actions-${task.id}`}
    >
      {phase === "backlog" && (
        <Button
          size="sm"
          disabled={busy !== null}
          onClick={handleStart}
          data-testid={`start-task-button-${task.id}`}
          title="Start: create the branch + worktree and move to In progress (s)"
        >
          {busy === "start" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Play className="h-3.5 w-3.5" />
          )}
          Start
          <Kbd>s</Kbd>
        </Button>
      )}
      {(phase === "in-progress" || phase === "waiting") && (
        <ReviewButton task={task} />
      )}
      {canHold(task) && (
        <Button
          size="sm"
          variant={task.hold ? "default" : "ghost"}
          disabled={busy !== null}
          onClick={handleHold}
          aria-pressed={task.hold === true}
          data-testid={`hold-task-button-${task.id}`}
          title={
            task.hold
              ? "On hold: PR care sends the agent no CI, conflict or review-thread nudges. Click to release."
              : "Hold: stop PR care from nudging the agent about CI, conflicts and review threads"
          }
        >
          {busy === "hold" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Pause className="h-3.5 w-3.5" />
          )}
          {task.hold ? "On hold" : "Hold"}
        </Button>
      )}
      <Button
        size="sm"
        variant="secondary"
        disabled={!moveAllowed || busy !== null}
        onClick={handleMoveClick}
        data-testid={`move-to-button-${task.id}`}
        title="Move to another stage: pick which (r on the board)"
      >
        {busy === "move" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        Move to…
        <Kbd>r</Kbd>
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={!doneAllowed || busy !== null}
        onClick={handleToDone}
        data-testid={`to-done-button-${task.id}`}
        title="Done: finish it as completed (x)"
      >
        {busy === "done" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        Done
        <Kbd>x</Kbd>
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={!dropAllowed || busy !== null}
        onClick={handleDrop}
        data-testid={`drop-task-button-${task.id}`}
        title="Drop: finish it as dropped, same cleanup as Done (d)"
      >
        {busy === "drop" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        Drop
        <Kbd>d</Kbd>
      </Button>
      {canChangeType(task) && (
        <ChangeTypeMenu task={task} disabled={busy !== null} />
      )}
      {archiveButton}
      <MoveToDialog
        taskId={moveOpen ? task.id : null}
        onCancel={() => setMoveOpen(false)}
        onConfirm={(choice) => void handleMoveConfirm(choice)}
      />
    </div>
  );
}
