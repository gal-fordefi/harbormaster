// In-memory per-pane pty input mailbox (docs/pr-ops-port/sign-gate.md):
// holds shell lines queued for a pane whose shell has not printed yet, and
// writes them once `TerminalPane` registers its live writer. Never persisted
// in dockview params, so restoring a saved layout can never re-run a line.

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
