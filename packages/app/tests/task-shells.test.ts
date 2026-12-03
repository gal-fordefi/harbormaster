// Inbox Sign & push panes (lib/task-shells.ts, docs/pr-ops-port/
// sign-gate.md): the per-task open queue the workspace takes, and the
// per-pane mailbox that hands the line to the pane's shell once it is live
// (never through persisted dockview params).
import { describe, expect, it } from "vitest";
import {
  registerPaneWriter,
  sendPaneLine,
} from "../src/renderer/src/lib/pane-input-mailbox";
import {
  EMPTY_TASK_SHELL_STATE,
  enqueueShell,
  signPanelId,
  takeShells,
} from "../src/renderer/src/lib/task-shells";

describe("task shell queue", () => {
  it("queues opens per task, oldest first, and the workspace takes its own", () => {
    let state = enqueueShell(EMPTY_TASK_SHELL_STATE, "t1", {
      cwd: "/wt",
      command: "git commit -F /s/t1.txt && git push -u origin fix",
    });
    state = enqueueShell(state, "t1", {
      cwd: "/wt",
      command: "git push -u origin fix",
    });
    state = enqueueShell(state, "t2", { cwd: "/wt2", command: "x" });
    expect(state.pending.t1?.map((open) => open.command)).toEqual([
      "git commit -F /s/t1.txt && git push -u origin fix",
      "git push -u origin fix",
    ]);
    const taken = takeShells(state, "t1");
    expect(taken.pending.t1).toBeUndefined();
    expect(taken.pending.t2).toHaveLength(1);
    expect(takeShells(taken, "t1")).toBe(taken);
    expect(signPanelId("t1")).toBe("sign:t1");
  });
});

describe("pane line mailbox", () => {
  it("holds a line until the pane's shell is live, then writes directly; unregistering stops it", () => {
    const written: string[] = [];
    sendPaneLine("sign:a", "git push -u origin fix");
    expect(written).toEqual([]);
    const unregister = registerPaneWriter("sign:a", (text) =>
      written.push(text),
    );
    expect(written).toEqual(["git push -u origin fix\r"]);
    sendPaneLine("sign:a", "echo again");
    expect(written).toEqual(["git push -u origin fix\r", "echo again\r"]);
    unregister();
    sendPaneLine("sign:a", "later");
    expect(written).toHaveLength(2);
    // A pane that registers later (a reopened shell) gets what waited, once.
    const next: string[] = [];
    registerPaneWriter("sign:a", (text) => next.push(text))();
    expect(next).toEqual(["later\r"]);
    registerPaneWriter("sign:a", (text) => next.push(text))();
    expect(next).toEqual(["later\r"]);
  });
});
