// The user operations after the rename: automations_* (with the old rules_*
// names accepted), `events` filtered by automation (with `rule` as an alias),
// and the listing / audit text in the new language.

import { describe, expect, it } from "vitest";
import type {
  AutomationFile,
  AutomationsListing,
} from "../src/contracts/automations.js";
import type { CoreCommands } from "../src/contracts/commands.js";
import type { AuditEntry } from "../src/contracts/rules.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import {
  dispatchOpCall,
  formatAuditLine,
  formatAutomationsListing,
  OP_ALIASES,
  OPS_CATALOG,
} from "../src/tools/ops.js";

const DEVELOPMENT: TaskTypeDefinition = {
  id: "development",
  label: "Development",
  folder: "worktree",
  needs: "branch",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "in-progress", label: "In progress", phase: "in-progress" },
    {
      id: "in-review",
      label: "In review",
      phase: "waiting",
      behavior: "review",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

function file(overrides: Partial<AutomationFile>): AutomationFile {
  return {
    file: "general.yaml",
    path: "/state/automations/general.yaml",
    scope: { kind: "general" },
    automations: [],
    problems: [],
    ...overrides,
  };
}

const LISTING: AutomationsListing = {
  enabled: true,
  activityWindowDays: 30,
  dir: "/state/automations",
  types: [
    {
      type: DEVELOPMENT,
      taskCount: 3,
      file: file({
        file: "types/development.yaml",
        path: "/state/automations/types/development.yaml",
        scope: { kind: "type", typeId: "development" },
        automations: [
          {
            id: "needs-changes",
            label: "Needs changes",
            on: ["github.pr.*"],
            do: [],
            file: "types/development.yaml",
            line: 12,
            condition: { kind: "cel", text: "x" },
            typeId: "development",
            activity: {
              lastAt: "2026-01-02T00:00:00.000Z",
              lastOutcome: "applied",
              lastTaskId: "t-1",
              count: 2,
            },
          } as never,
        ],
      }),
    },
  ],
  general: file({
    automations: [
      {
        id: "review-request",
        label: "Review request",
        on: ["github.review_requested"],
        do: [],
        file: "general.yaml",
        line: 3,
        condition: { kind: "always" },
      } as never,
    ],
    problems: ["line 9: unknown key"],
  }),
  legacy: [
    file({
      file: "legacy-repos/acme.yaml",
      path: "/state/automations/legacy-repos/acme.yaml",
      scope: { kind: "legacy-repo", repositoryId: "acme" },
    }),
  ],
};

describe("formatAutomationsListing", () => {
  it("lists types (folder, stages with phases, automations), General and the files not loaded", () => {
    const text = formatAutomationsListing(LISTING);
    expect(text.split("\n")).toEqual([
      "Automations are on; activity over the last 30 days.",
      "Development [development]  types/development.yaml  /state/automations/types/development.yaml  (own worktree; 3 tasks)",
      "  Stages: Backlog → In progress → In review (Waiting) → Done",
      "  Needs changes  [needs-changes, line 12]  on github.pr.*",
      "    last applied 2026-01-02T00:00:00.000Z task/t-1; 2 actions",
      "General  general.yaml  /state/automations/general.yaml",
      "  Review request  [review-request, line 3]  on github.review_requested",
      "    never fired",
      "  ! line 9: unknown key",
      "Not loaded (per-repository files moved aside by the migration):",
      "  legacy-repos/acme.yaml  /state/automations/legacy-repos/acme.yaml",
    ]);
    expect(text).not.toMatch(/\brules?\b/i);
  });

  it("says when the automations are off", () => {
    expect(
      formatAutomationsListing({ ...LISTING, enabled: false }).split("\n")[0],
    ).toBe(
      "Automations are off (loaded but never run); activity over the last 30 days.",
    );
  });
});

describe("formatAuditLine", () => {
  const action = (from: unknown): AuditEntry =>
    ({
      kind: "action",
      at: "2026-01-01T00:00:00.000Z",
      ruleId: "needs-changes",
      ruleLabel: "Needs changes",
      file: "types/development.yaml",
      line: 12,
      eventId: "e1",
      eventType: "github.pr.reviewed",
      action: "move",
      taskId: "t-1",
      outcome: "applied",
      ...(from ? { from } : {}),
    }) as unknown as AuditEntry;

  it("says automation, and names a stage when the entry has one", () => {
    expect(
      formatAuditLine(action({ stage: "in-review", phase: "waiting" })),
    ).toBe(
      "2026-01-01T00:00:00.000Z applied move from In review (Waiting) task/t-1 because github.pr.reviewed matched automation needs-changes [Needs changes] (types/development.yaml:12)",
    );
  });

  it("labels the old column words of entries written before the rename", () => {
    expect(
      formatAuditLine(action({ state: "awaiting", awaitingKind: "review" })),
    ).toContain(" from Awaiting (review) task/t-1 ");
    expect(formatAuditLine(action({ state: "working" }))).toContain(
      " from Working task/t-1 ",
    );
    expect(formatAuditLine(action(undefined))).not.toContain(" from ");
  });

  it("warnings point at the automation", () => {
    expect(
      formatAuditLine({
        kind: "warning",
        at: "t",
        message: "bad condition",
        ruleId: "r1",
        file: "general.yaml",
        line: 4,
      } as AuditEntry),
    ).toBe("t warning [automation r1 general.yaml:4]: bad condition");
  });
});

describe("automations ops and their aliases", () => {
  it("only the new names are in the catalog; the old ones are aliases", () => {
    const names = OPS_CATALOG.map((op) => op.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "automations_list",
        "automations_enable",
        "automations_check",
      ]),
    );
    expect(names).not.toContain("rules_list");
    expect(OP_ALIASES).toEqual({
      rules_list: "automations_list",
      rules_enable: "automations_enable",
      rules_check: "automations_check",
    });
  });

  function fakeCommands(calls: Array<[string, unknown]>): CoreCommands {
    return {
      listAutomations: async () => {
        calls.push(["listAutomations", undefined]);
        return LISTING;
      },
      setAutomationsEnabled: async (enabled: boolean) => {
        calls.push(["setAutomationsEnabled", enabled]);
      },
      automationsCheck: async (input: unknown) => {
        calls.push(["automationsCheck", input]);
        return { events: 1, plans: [], warnings: [] };
      },
      listEvents: async (filter: unknown) => {
        calls.push(["listEvents", filter]);
        return [];
      },
    } as unknown as CoreCommands;
  }

  it("automations_* and rules_* reach the same automation commands", async () => {
    const calls: Array<[string, unknown]> = [];
    const commands = fakeCommands(calls);
    const list = await dispatchOpCall(commands, "automations_list", {});
    const legacy = await dispatchOpCall(commands, "rules_list", {});
    expect(legacy.text).toBe(list.text);
    const off = await dispatchOpCall(commands, "automations_enable", {
      enabled: false,
    });
    expect(off.text).toBe("Automations are off.");
    expect(
      (await dispatchOpCall(commands, "rules_enable", { enabled: "true" }))
        .text,
    ).toBe("Automations are on.");
    await dispatchOpCall(commands, "rules_check", {
      task: "t-1",
      replay: "2026-01-01",
    });
    expect(calls).toEqual([
      ["listAutomations", undefined],
      ["listAutomations", undefined],
      ["setAutomationsEnabled", false],
      ["setAutomationsEnabled", true],
      ["automationsCheck", { taskId: "t-1", replayFrom: "2026-01-01" }],
    ]);
    const check = await dispatchOpCall(commands, "automations_check", {});
    expect(check.text).toBe("Replayed 1 event; 0 actions would run.");
  });

  it("events filters by automation; rule is the alias, automation wins", async () => {
    const calls: Array<[string, unknown]> = [];
    const commands = fakeCommands(calls);
    await dispatchOpCall(commands, "events", {
      automation: "a1",
      file: "general.yaml",
    });
    await dispatchOpCall(commands, "events", { rule: "r1" });
    await dispatchOpCall(commands, "events", { automation: "a2", rule: "r2" });
    expect(calls).toEqual([
      ["listEvents", { automationId: "a1", file: "general.yaml" }],
      ["listEvents", { automationId: "r1" }],
      ["listEvents", { automationId: "a2" }],
    ]);
  });

  it("task_hold sets and clears a task's hold (booleans or their CLI strings)", async () => {
    const calls: Array<[string, boolean]> = [];
    const commands = {
      setTaskHold: async (taskId: string, hold: boolean) => {
        calls.push([taskId, hold]);
        return { id: taskId, title: "Widget", ...(hold ? { hold } : {}) };
      },
    } as unknown as CoreCommands;
    const on = await dispatchOpCall(commands, "task_hold", {
      task: "t-1",
      hold: true,
    });
    expect(on.text).toBe('"Widget" is on hold: PR care leaves it alone.');
    expect(on.details).toEqual({ taskId: "t-1", hold: true });
    const off = await dispatchOpCall(commands, "task_hold", {
      task: "t-1",
      hold: "false",
    });
    expect(off.text).toBe('"Widget" is no longer on hold.');
    expect(calls).toEqual([
      ["t-1", true],
      ["t-1", false],
    ]);
    await expect(
      dispatchOpCall(commands, "task_hold", { task: "t-1" }),
    ).rejects.toThrow(/hold must be true or false/);
  });

  it("an unknown op still lists the available names (the new ones)", async () => {
    await expect(
      dispatchOpCall(fakeCommands([]), "constructor", {}),
    ).rejects.toThrow(
      /Unknown operation "constructor"\. Available: .*automations_list/,
    );
  });
});
