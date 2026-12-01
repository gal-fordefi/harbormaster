// Shell panes opened for a task with a line to run (docs/pr-ops-port/
// sign-gate.md): the inbox's Sign & push queues the commit + push line for a
// task here; the task's `TaskWorkspace` applies its queue once mounted,
// opening (or reusing) the task's one "Sign & push" shell pane. The line
// itself never goes through dockview params, which the workspace layout
// persists: it waits in a per-pane mailbox the pane's TerminalPane takes
// once its shell has printed something, so a restored layout never re-runs
// it. Pure transitions + tiny module stores (tests/task-shells.test.ts).

import { useSyncExternalStore } from "react";

/** One queued shell open: run `command` in a shell in `cwd`. */
export interface TaskShellOpen {
  cwd: string;
  command: string;
}

export interface TaskShellState {
  /** Opens not yet applied by the task's workspace, oldest first. */
  pending: Readonly<Record<string, readonly TaskShellOpen[]>>;
}

export const EMPTY_TASK_SHELL_STATE: TaskShellState = { pending: {} };

/** The dockview panel id of a task's one Sign & push shell. */
export function signPanelId(taskId: string): string {
  return `sign:${taskId}`;
}

export function enqueueShell(
  state: TaskShellState,
  taskId: string,
  open: TaskShellOpen,
): TaskShellState {
  return {
    pending: {
      ...state.pending,
      [taskId]: [...(state.pending[taskId] ?? []), open],
    },
  };
}

export function takeShells(
  state: TaskShellState,
  taskId: string,
): TaskShellState {
  if (!state.pending[taskId]) return state;
  const { [taskId]: _taken, ...rest } = state.pending;
  return { pending: rest };
}

// --- queue store --------------------------------------------------------------

let current: TaskShellState = EMPTY_TASK_SHELL_STATE;
const listeners = new Set<() => void>();

function set(next: TaskShellState): void {
  if (next === current) return;
  current = next;
  for (const listener of Array.from(listeners)) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getSnapshot = (): TaskShellState => current;

export function useTaskShells(): TaskShellState {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export const taskShells = {
  request: (taskId: string, open: TaskShellOpen): void =>
    set(enqueueShell(current, taskId, open)),
  take: (taskId: string): void => set(takeShells(current, taskId)),
};

// --- pane input mailbox -------------------------------------------------------

/** Text waiting for a pane that has no live shell yet, by panel id. */
const waiting = new Map<string, string[]>();
/** Live panes' writers, by panel id. */
const writers = new Map<string, (text: string) => void>();

/** Type `line` (and Enter) into the pane's shell: now when it is live, else once it is. */
export function sendPaneLine(panelId: string, line: string): void {
  const text = `${line}\r`;
  const write = writers.get(panelId);
  if (write) {
    write(text);
    return;
  }
  waiting.set(panelId, [...(waiting.get(panelId) ?? []), text]);
}

/** A pane's shell is ready: deliver what waited, then write directly. Returns the unregister. */
export function registerPaneWriter(
  panelId: string,
  write: (text: string) => void,
): () => void {
  writers.set(panelId, write);
  const queued = waiting.get(panelId);
  waiting.delete(panelId);
  for (const text of queued ?? []) write(text);
  return () => {
    if (writers.get(panelId) === write) writers.delete(panelId);
  };
}
