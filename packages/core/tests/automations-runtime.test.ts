// biome-ignore-all lint/suspicious/noTemplateCurlyInString: automation templates are literal `${…}` strings.
// The automations engine end to end through createCore: automations files on
// disk (incl. the JS escape hatch), an addon source (snapshot + native push),
// the inbox / createTask / message actions, the audit log (`listEvents`), the
// `automationsCheck` dry run, `listAddons` / `listAutomations`, first-run
// defaults, the type files handed to the manager, and the one-time rules →
// automations folder migration. Repository-less tasks only: no git, no GitHub.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalAutomationsFileAccess } from "../src/access/local-automations-file-access.js";
import type {
  AuditEntry,
  PendingAutomationMove,
  SourceState,
} from "../src/contracts/automations.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import { AUTOMATIONS_GUIDE_MARKDOWN } from "../src/engines/automations/automations-guide.js";
import { defaultAutomationFiles } from "../src/engines/automations/default-files.js";
import { LEGACY_DEFAULT_RULES_YAML } from "../src/engines/automations/legacy-defaults.js";
import { createCore } from "../src/index.js";
import { AutomationsRuntime } from "../src/manager/automations-runtime.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

let clockNow = new Date("2026-03-01T10:00:00.000Z");

async function setup(files: Record<string, string>, config: object = {}) {
  const root = await mkdtemp(join(tmpdir(), "harbormaster-automations-"));
  roots.push(root);
  const stateDir = join(root, "state");
  await mkdir(join(root, "Code"), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({
      automation: true,
      codeRoot: join(root, "Code"),
      sources: {
        github: {
          settings: {
            // Repository-less harness tests: no gh CLI; authored-PR search defaults on.
            watchAuthoredPrs: false,
          },
        },
      },
      ...config,
    }),
  );
  for (const [file, text] of Object.entries(files)) {
    const path = join(stateDir, file);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
  }
  let n = 0;
  clockNow = new Date("2026-03-01T10:00:00.000Z");
  const core = createCore({
    stateDir,
    clock: { now: () => clockNow },
    ids: { next: () => `id-${++n}` },
  });
  return { core, stateDir };
}

const GENERAL = `automations:
  - id: greet
    label: greet
    on: harbormaster.task.appeared
    if: "js:./checks.mjs#isScratch"
    do:
      - action: inbox
        with:
          title: "New: \${task.title}"
          buttons:
            - { label: Open, action: openTask }
            - { label: Later, action: snooze }
            - { label: Dismiss, action: dismiss }
      - action: message
        with: { text: hello }
  - id: spawn
    label: spawn
    on: pinger.ping
    do:
      - action: "js:./actions.mjs#spawn"
        with: { n: "\${event.data.n}" }
`;

const CHECKS = `export function isScratch({ task }) { return task.kind === "temp_task" && !task.title.startsWith("Spawned"); }\n`;
const ACTIONS = `export function spawn(input) {
  return { action: "createTask", with: { title: "Spawned " + input.with.n } };
}\n`;

const ADDON_MANIFEST = JSON.stringify({
  name: "pinger",
  version: "0.1.0",
  provides: { sources: ["pinger"], rules: "suggested.yaml" },
});
const ADDON_SOURCE = `export default {
  id: "pinger",
  subscribe(emit) {
    emit({ type: "pinger.ping", id: "p1", data: { n: 1 } });
    emit({ type: "pinger.ping", id: "p1", data: { n: 1 } });
    return () => {};
  },
};\n`;

describe("automations runtime through createCore", () => {
  it("runs automations from disk (JS escape hatch, addon push events) into the inbox, audit log and core commands", async () => {
    const { core } = await setup({
      "automations/general.yaml": GENERAL,
      "automations/checks.mjs": CHECKS,
      "automations/actions.mjs": ACTIONS,
      "addons/pinger/addon.json": ADDON_MANIFEST,
      "addons/pinger/source.mjs": ADDON_SOURCE,
      "addons/pinger/suggested.yaml": "automations: []\n",
      "addons/broken/addon.json": "{ nope",
    });
    const task = await core.commands.createTask({
      title: "Scratch idea",
      initialPrompt: "",
      start: true,
    });

    const first = await core.commands.refresh();
    // The broken addon is skipped and reported once, never fatal.
    expect(first.warnings).toEqual([
      expect.stringContaining("Addon broken skipped: addon.json:"),
    ]);
    // An automation's message goes through the approval route like any non-task sender.
    expect(await core.commands.listPendingApprovals()).toEqual([
      expect.objectContaining({
        sender: { kind: "rule", ruleId: "greet" },
        targetTaskId: task.id,
        text: "hello",
      }),
    ]);

    const inbox = await core.commands.listInbox();
    expect(inbox).toEqual([
      expect.objectContaining({
        kind: "rule",
        title: "New: Scratch idea",
        taskId: task.id,
        ruleId: "greet",
        buttons: [
          { id: "b0", label: "Open", action: "openTask" },
          { id: "b1", label: "Later", action: "snooze" },
          { id: "b2", label: "Dismiss", action: "dismiss" },
        ],
      }),
    ]);
    // The pushed event was deduplicated (same source + id) and its JS
    // action created exactly one task.
    const board = (await core.commands.listBoard()).flatMap((column) =>
      column.groups.flatMap((group) => group.tasks.map((t) => t.title)),
    );
    expect(board.filter((title) => title === "Spawned 1")).toHaveLength(1);

    const events = await core.commands.listEvents({ taskId: task.id });
    const kinds = events.map((entry) =>
      entry.kind === "event"
        ? `event ${entry.event.type}`
        : entry.kind === "action"
          ? `action ${entry.ruleId} ${entry.action} ${entry.outcome}`
          : "warning",
    );
    expect(kinds).toEqual([
      "event harbormaster.task.appeared",
      "action greet inbox applied",
      "action greet message applied",
    ]);
    const action = events.find(
      (entry): entry is Extract<AuditEntry, { kind: "action" }> =>
        entry.kind === "action",
    );
    // The line of the `do` entry that ran (the automation itself starts at line 2).
    expect(action).toMatchObject({ file: "general.yaml", line: 7 });

    // A second tick: nothing changed, nothing new happens.
    expect((await core.commands.refresh()).warnings).toEqual([]);
    expect(await core.commands.listInbox()).toHaveLength(1);

    // Snooze hides it for an hour; dismissing resolves it.
    const item = inbox[0]!;
    await core.commands.resolveInboxItem(item.id, { buttonId: "b1" });
    expect(await core.commands.listInbox()).toEqual([]);
    clockNow = new Date("2026-03-01T11:30:00.000Z");
    expect(await core.commands.listInbox()).toHaveLength(1);
    const opened = await core.commands.resolveInboxItem(item.id, {
      buttonId: "b0",
    });
    expect(opened.taskId).toBe(task.id);
    expect(opened.item.resolvedAt).toBeDefined();
    expect(await core.commands.listInbox()).toEqual([]);
    expect(
      await core.commands.listInbox({ includeResolved: true }),
    ).toHaveLength(1);
  });

  it("files `priority: false` items under Other, records the source, snoozes to a time, and applies the priority filter", async () => {
    const { core } = await setup(
      {
        "automations/general.yaml": `automations:
  - id: fyi
    label: fyi
    on: harbormaster.task.appeared
    do:
      - action: inbox
        with: { title: "FYI \${task.title}", priority: false }
      - action: inbox
        with: { title: "Look at \${task.title}" }
`,
      },
      {
        inbox: {
          priorityFilter: 'item.kind == "asked" ? false : item.priority',
        },
      },
    );
    await core.commands.createTask({
      title: "T",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    const items = await core.commands.listInbox();
    expect(
      items.map((item) => [item.title, item.priority, item.source]),
    ).toEqual([
      ["FYI T", false, "harbormaster"],
      ["Look at T", undefined, "harbormaster"],
    ]);

    // Snooze without a button: hidden until the given time, not resolved.
    const until = "2026-03-02T08:00:00.000Z";
    const snoozed = await core.commands.resolveInboxItem(items[1]!.id, {
      snoozeUntil: until,
    });
    expect(snoozed.item).toMatchObject({ snoozedUntil: until });
    expect(snoozed.item.resolvedAt).toBeUndefined();
    expect(await core.commands.listInbox()).toHaveLength(1);
    await expect(
      core.commands.resolveInboxItem(items[1]!.id, { snoozeUntil: "soon" }),
    ).rejects.toThrow("Not a time: soon");

    // The configured CEL filter decides; a non-boolean keeps the default.
    expect(
      await core.commands.evaluateInboxPriority([
        { id: "a", kind: "asked", priority: true },
        { id: "b", kind: "idle", priority: false },
        { id: "c", kind: "rule", source: "github", priority: true },
      ]),
    ).toEqual([false, false, true]);
    expect(await core.commands.listReadyToLand()).toEqual([]);
  });

  it("automationsCheck replays recorded events through the current automations without executing anything", async () => {
    const { core, stateDir } = await setup({
      "automations/general.yaml": "automations: []\n",
    });
    const task = await core.commands.createTask({
      title: "Later",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    await writeFile(
      join(stateDir, "automations", "general.yaml"),
      `automations:
  - id: would-inbox
    label: would-inbox
    on: harbormaster.task.*
    do: [{ action: inbox, with: { title: "hi \${task.title}" } }]
  - id: would-move
    label: would-move
    on: harbormaster.task.appeared
    do: [{ action: move, with: { to: waiting-on-reply } }]
`,
    );
    const check = await core.commands.automationsCheck({ taskId: task.id });
    expect(check.events).toBe(1);
    expect(
      check.plans.map((plan) => [
        plan.ruleId,
        plan.action,
        plan.outcome,
        plan.with,
      ]),
    ).toEqual([
      ["would-inbox", "inbox", "would-run", { title: "hi Later" }],
      ["would-move", "move", "would-move", { to: "waiting-on-reply" }],
    ]);
    expect(await core.commands.listInbox()).toEqual([]);
    expect((await core.commands.getTask(task.id))?.phase).toBe("in-progress");
    expect(
      (await core.commands.automationsCheck({ replayFrom: "2026-03-02" }))
        .events,
    ).toBe(0);
  });

  it("writes the shipped files on first run; lists types (tiles with task counts), General and addons (built-ins read-only)", async () => {
    const { core, stateDir } = await setup({
      "addons/pinger/addon.json": ADDON_MANIFEST,
      "addons/pinger/source.mjs": ADDON_SOURCE,
      "addons/pinger/suggested.yaml": "automations: []\n",
    });
    await core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    const dir = join(stateDir, "automations");
    for (const [file, text] of Object.entries(defaultAutomationFiles())) {
      expect(await readFile(join(dir, file), "utf8"), file).toBe(text);
    }

    const listing = await core.commands.listAutomations();
    expect(listing.dir).toBe(dir);
    expect(listing.enabled).toBe(true);
    expect(listing.legacy).toEqual([]);
    expect(listing.broken).toBeUndefined();
    expect(listing.general).toMatchObject({
      file: "general.yaml",
      path: join(dir, "general.yaml"),
      scope: { kind: "general" },
      problems: [],
    });
    expect(listing.general.automations.map((a) => a.id)).toEqual([
      "authored-pr-intake",
      "review-request-intake",
      "slack-reply-resume",
      "harbormaster-error-inbox",
    ]);
    expect(
      listing.types.map((entry) => [
        entry.type.id,
        entry.type.builtIn,
        entry.file.file,
        entry.file.problems,
        entry.file.automations.length,
      ]),
    ).toEqual([
      ["development", true, "types/development.yaml", [], 19],
      ["review", true, "types/review.yaml", [], 2],
      ["chat", true, "types/chat.yaml", [], 0],
    ]);
    // The scratch task is a Chat task (no repository: it cannot have a branch).
    expect(listing.types.map((entry) => entry.taskCount)).toEqual([0, 0, 1]);
    expect(listing.types[0]?.type.stages.map((stage) => stage.id)).toEqual([
      "backlog",
      "in-progress",
      "in-review",
      "waiting-on-reply",
      "approved",
      "deploying",
      "done",
    ]);

    const addons = await core.commands.listAddons();
    expect(
      addons.map((addon) => [
        addon.name,
        addon.builtin,
        addon.readOnly,
        addon.loaded,
      ]),
    ).toEqual([
      ["harbormaster-builtin", true, true, true],
      ["pinger", false, false, true],
    ]);
    expect(addons[0]?.sources.map((source) => source.id)).toEqual([
      "harbormaster",
      "github",
      "version-endpoint",
      "slack",
      "errors",
      "jira",
      "prcare",
    ]);
    expect(addons[0]?.stages.map((stage) => stage.id)).toEqual([
      "review",
      "slack",
      "deploy",
      "author-response",
    ]);
    expect(addons[1]?.suggestedRules).toBe("automations: []\n");
  });

  it("ensureDefaultAutomations writes only the missing shipped files and reports them", async () => {
    const { core, stateDir } = await setup({});
    const dir = join(stateDir, "automations");
    const first = await core.commands.ensureDefaultAutomations();
    expect(first.created.sort()).toEqual([
      "general.yaml",
      "types/chat.yaml",
      "types/development.yaml",
      "types/review.yaml",
    ]);
    await writeFile(join(dir, "types", "chat.yaml"), "edited\n");
    await rm(join(dir, "general.yaml"));
    expect(await core.commands.ensureDefaultAutomations()).toEqual({
      created: ["general.yaml"],
    });
    expect(await readFile(join(dir, "types", "chat.yaml"), "utf8")).toBe(
      "edited\n",
    );
    expect(await core.commands.ensureDefaultAutomations()).toEqual({
      created: [],
    });
  });

  it("writes the managed AGENTS.md / CLAUDE.md guide on every start, automations on or off, never touching general.yaml", async () => {
    const own = "# my automations\nautomations: []\n";
    const { core, stateDir } = await setup(
      {
        "automations/general.yaml": own,
        "automations/AGENTS.md": "stale\n",
      },
      { automation: false },
    );
    const dir = join(stateDir, "automations");
    await core.commands.refresh();
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe(
      AUTOMATIONS_GUIDE_MARKDOWN,
    );
    expect(await readFile(join(dir, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(await readFile(join(dir, "general.yaml"), "utf8")).toBe(own);

    // Edited by hand: the next start (a fresh core) rewrites it.
    await writeFile(join(dir, "AGENTS.md"), "edited\n");
    const restarted = createCore({
      stateDir,
      clock: { now: () => clockNow },
      ids: { next: () => "x" },
    });
    await restarted.commands.listAutomations();
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe(
      AUTOMATIONS_GUIDE_MARKDOWN,
    );
    expect(await readFile(join(dir, "general.yaml"), "utf8")).toBe(own);
  });

  it("records where a move started (phase and stage, plus the legacy pair) and the automation's label in the audit", async () => {
    const { core } = await setup({
      "automations/general.yaml": `automations:
  - id: finish-scratch
    label: Scratch finished
    on: harbormaster.task.appeared
    do: [{ action: move, with: { to: done } }]
`,
    });
    const task = await core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    const action = (await core.commands.listEvents({ taskId: task.id })).find(
      (entry): entry is Extract<AuditEntry, { kind: "action" }> =>
        entry.kind === "action",
    );
    expect(action).toMatchObject({
      ruleId: "finish-scratch",
      ruleLabel: "Scratch finished",
      from: { phase: "in-progress", stage: "in-progress", state: "working" },
      outcome: "applied",
    });
    expect(action?.from).not.toHaveProperty("awaitingKind");
  });

  it("a move into the done stage lands the task; `outcome: dropped` records the ending", async () => {
    const { core } = await setup({
      "automations/general.yaml": `automations:
  - id: drop-scratch
    label: Drop scratch
    on: harbormaster.task.appeared
    do: [{ action: move, with: { to: done, outcome: dropped } }]
`,
    });
    const task = await core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    const landed = await core.commands.getTask(task.id);
    expect(landed?.phase).toBe("done");
    expect(landed?.outcome).toBe("dropped");
    const action = (await core.commands.listEvents({ taskId: task.id })).find(
      (entry): entry is Extract<AuditEntry, { kind: "action" }> =>
        entry.kind === "action",
    );
    expect(action).toMatchObject({
      outcome: "applied",
      with: { to: "done", outcome: "dropped" },
    });
  });

  it("records a short reason beside the long detail when a move is not applied", async () => {
    const { core } = await setup({
      "automations/general.yaml": `automations:
  - id: stay-working
    label: Stay in progress
    on: harbormaster.task.appeared
    do: [{ action: move, with: { to: in-progress } }]
`,
    });
    const task = await core.commands.createTask({
      title: "Already in progress",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    const action = (await core.commands.listEvents({ taskId: task.id })).find(
      (entry): entry is Extract<AuditEntry, { kind: "action" }> =>
        entry.kind === "action",
    );
    expect(action).toMatchObject({
      outcome: "skipped",
      detail: "already in in-progress",
      reason: "already there",
    });
  });

  it("does nothing automatic with the kill switch off", async () => {
    const { core } = await setup(
      {
        "automations/general.yaml": GENERAL,
        "automations/checks.mjs": CHECKS,
      },
      { automation: false },
    );
    await core.commands.createTask({
      title: "Quiet",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    expect(await core.commands.listInbox()).toEqual([]);
    expect(await core.commands.listEvents()).toEqual([]);
  });

  it("a type file's automations run only for tasks of that type; General's run for all", async () => {
    const { core } = await setup({
      "automations/general.yaml": `automations:
  - id: for-everyone
    label: For everyone
    on: harbormaster.task.appeared
    do: [{ action: inbox, with: { title: "G \${task.title}" } }]
`,
      "automations/types/development.yaml": (
        defaultAutomationFiles()["types/development.yaml"] as string
      ).replace(
        /automations:[\s\S]*$/,
        `automations:
  - id: dev-only
    label: Dev only
    on: harbormaster.task.appeared
    do: [{ action: inbox, with: { title: "D \${task.title}" } }]
`,
      ),
      "automations/types/chat.yaml": (
        defaultAutomationFiles()["types/chat.yaml"] as string
      ).replace(
        /automations:.*$/s,
        `automations:
  - id: chat-only
    label: Chat only
    on: harbormaster.task.appeared
    do: [{ action: inbox, with: { title: "C \${task.title}" } }]
`,
      ),
    });
    await core.commands.createTask({
      title: "Plain",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    // A repository-less task is a Chat task: Development's automations stay quiet.
    expect(
      (await core.commands.listInbox()).map((item) => item.title).sort(),
    ).toEqual(["C Plain", "G Plain"]);
  });
});

describe("the one-time rules → automations migration through createCore", () => {
  it("migrates on start: backup, default-equal rules replaced by the new defaults, legacy per-repository files listed, one inbox item, idempotent", async () => {
    const { core, stateDir } = await setup({
      "rules/rules.yaml": LEGACY_DEFAULT_RULES_YAML,
      "rules/repos/github.com/acme/api.yaml": "rules: []\n",
      "rules/checks.mjs": CHECKS,
    });
    const first = await core.commands.refresh();
    expect(first.warnings).toEqual([]);
    const dir = join(stateDir, "automations");
    for (const [file, text] of Object.entries(defaultAutomationFiles())) {
      expect(await readFile(join(dir, file), "utf8"), file).toBe(text);
    }
    expect(await readFile(join(dir, "checks.mjs"), "utf8")).toBe(CHECKS);
    expect(
      await readFile(
        join(dir, "legacy-repos", "github.com", "acme", "api.yaml"),
        "utf8",
      ),
    ).toBe("rules: []\n");
    // The dated backup keeps everything.
    const backup = join(stateDir, "rules.bak-20260301");
    expect(await readFile(join(backup, "rules.yaml"), "utf8")).toBe(
      LEGACY_DEFAULT_RULES_YAML,
    );
    expect(await readFile(join(stateDir, "rules", "rules.yaml"), "utf8")).toBe(
      LEGACY_DEFAULT_RULES_YAML,
    );

    // The legacy file is listed (never loaded) and one Other inbox item names it.
    const listing = await core.commands.listAutomations();
    expect(listing.legacy).toEqual([
      expect.objectContaining({
        file: "legacy-repos/github.com/acme/api.yaml",
        scope: { kind: "legacy-repo", repositoryId: "github.com/acme/api" },
        automations: [],
        problems: [
          expect.stringContaining(
            "Per-repository files are not loaded any more",
          ),
        ],
      }),
    ]);
    const inbox = await core.commands.listInbox();
    expect(inbox).toEqual([
      expect.objectContaining({
        kind: "rule",
        priority: false,
        title: "Per-repository rules were moved aside",
        body: expect.stringContaining("github.com/acme/api.yaml"),
      }),
    ]);

    // A second start changes nothing: no second backup, no second item.
    const again = createCore({
      stateDir,
      clock: { now: () => clockNow },
      ids: { next: () => "again" },
    });
    await again.commands.refresh();
    expect(await again.commands.listInbox()).toHaveLength(1);
    expect(
      (await core.commands.listAutomations()).types[0]?.file.problems,
    ).toEqual([]);
  });

  it("an untranslatable rule is set aside on migration: General still runs, untranslated.yaml is listed as not loaded, one Priority inbox item opens Automations", async () => {
    const { core, stateDir } = await setup({
      "rules/rules.yaml": `rules:
  - id: odd
    label: Odd one
    on: harbormaster.task.appeared
    if: task.state + "x" == "y"
    do: [{ action: inbox, with: { title: "odd" } }]
  - id: greet
    label: Greet
    on: harbormaster.task.appeared
    do: [{ action: inbox, with: { title: "Hello \${task.title}" } }]
`,
    });
    await core.commands.refresh();
    const listing = await core.commands.listAutomations();
    expect(listing.general.problems).toEqual([]);
    expect(listing.general.automations.map((a) => a.id)).toEqual(["greet"]);
    expect(listing.legacy).toEqual([
      expect.objectContaining({
        file: "untranslated.yaml",
        scope: { kind: "untranslated" },
        automations: [],
      }),
    ]);
    expect(
      await readFile(
        join(stateDir, "automations", "untranslated.yaml"),
        "utf8",
      ),
    ).toContain('task.state + "x"');
    const [item] = await core.commands.listInbox();
    expect(item).toMatchObject({
      priority: true,
      title: "1 rule couldn't be translated and is off",
      body: expect.stringContaining("Odd one"),
    });
    expect(item?.buttons.map((button) => button.action)).toEqual([
      "openAutomations",
      "dismiss",
    ]);
    // Opening Automations is navigation only: the item stays.
    await core.commands.resolveInboxItem(item?.id as string, {
      buttonId: "open-automations",
    });
    expect(await core.commands.listInbox()).toHaveLength(1);
    // General's surviving automation runs.
    await core.commands.createTask({ title: "T", initialPrompt: "" });
    await core.commands.refresh();
    expect((await core.commands.listInbox()).map((i) => i.title)).toContain(
      "Hello T",
    );
  });

  it("old audit entries (file rules.yaml) still fold into each automation's activity", async () => {
    const { core } = await setup({
      "rules/rules.yaml": LEGACY_DEFAULT_RULES_YAML,
      "events/2026-02-28.jsonl": `${JSON.stringify({
        kind: "action",
        at: "2026-02-28T10:00:00.000Z",
        taskId: "t1",
        ruleId: "review-requested-enter-review",
        file: "rules.yaml",
        line: 3,
        eventId: "e1",
        eventType: "github.pr.stateChanged",
        action: "move",
        outcome: "applied",
      })}\n`,
    });
    const listing = await core.commands.listAutomations();
    const development = listing.types[0]?.file.automations.find(
      (automation) => automation.id === "review-requested-enter-review",
    );
    expect(development?.activity).toMatchObject({
      lastAt: "2026-02-28T10:00:00.000Z",
      lastOutcome: "applied",
      count: 1,
    });
    // `events --automation` finds old entries by their stored ruleId.
    expect(
      await core.commands.listEvents({
        automationId: "review-requested-enter-review",
      }),
    ).toHaveLength(1);
  });
});

describe("the Automations page data (listAutomations / listEvents / setAutomationsEnabled)", () => {
  const GENERAL_FILE = `automations:
  - id: r1
    label: Needs changes
    on: github.pr.*
    if: task.phase == "waiting" && (a || b)
    do: [{ action: move, with: { to: in-progress } }]
  - id: r2
    label: Quiet
    on: github.pr.*
    do: [{ action: move, with: { to: in-progress } }]
`;
  const TYPE_FILE = (
    defaultAutomationFiles()["types/development.yaml"] as string
  ).replace(
    /automations:[\s\S]*$/,
    `automations:
  - id: r1
    label: Type version
    on: github.pr.*
    if: "js:./checks.mjs#fn"
    do: [{ action: move, with: { to: in-progress } }]
`,
  );
  const act = (
    at: string,
    file: string,
    outcome: string,
    extra: object = {},
  ): string =>
    JSON.stringify({
      kind: "action",
      at,
      ruleId: "r1",
      file,
      line: 2,
      eventId: "e1",
      eventType: "github.pr.stateChanged",
      action: "move",
      outcome,
      ...extra,
    });
  const TYPE_PATH = "types/development.yaml";

  async function seeded(config: object = {}) {
    const lines = (entries: string[]) => `${entries.join("\n")}\n`;
    return setup(
      {
        "automations/general.yaml": GENERAL_FILE,
        [`automations/${TYPE_PATH}`]: TYPE_FILE,
        // Outside the 30-day window ending 2026-03-01T10:00Z.
        "events/2026-01-15.jsonl": lines([
          act("2026-01-15T10:00:00.000Z", "general.yaml", "applied"),
        ]),
        "events/2026-02-20.jsonl": lines([
          JSON.stringify({
            kind: "event",
            at: "2026-02-20T09:00:00.000Z",
            taskId: "t1",
            event: {
              specversion: "1.0",
              id: "e1",
              source: "github",
              type: "github.pr.stateChanged",
              subject: "task/t1",
              time: "2026-02-20T09:00:00.000Z",
            },
          }),
          act("2026-02-20T10:00:00.000Z", "general.yaml", "applied", {
            taskId: "t1",
          }),
          act("2026-02-20T11:00:00.000Z", TYPE_PATH, "stayed", {
            taskId: "t2",
            detail: "dirty worktree",
          }),
        ]),
        "events/2026-02-28.jsonl": lines([
          act("2026-02-28T10:00:00.000Z", "general.yaml", "failed", {
            taskId: "t3",
            detail: "boom",
          }),
          JSON.stringify({
            kind: "warning",
            at: "2026-02-28T10:00:01.000Z",
            message: "condition error",
            ruleId: "r1",
            file: "general.yaml",
            line: 2,
          }),
        ]),
      },
      config,
    );
  }

  it("listAutomations carries the absolute path, the on/off state, conditions and 30-day activity per (file, automation)", async () => {
    const { core, stateDir } = await seeded();
    const listing = await core.commands.listAutomations();
    expect(listing.enabled).toBe(true);
    expect(listing.activityWindowDays).toBe(30);
    expect(listing.general.path).toBe(
      join(stateDir, "automations", "general.yaml"),
    );
    const { general } = listing;
    expect(general.automations.map((a) => [a.id, a.label])).toEqual([
      ["r1", "Needs changes"],
      ["r2", "Quiet"],
    ]);
    expect(general.automations[0]?.condition).toEqual({
      kind: "cel",
      source: 'task.phase == "waiting" && (a || b)',
      outline: {
        kind: "all",
        items: [
          { kind: "leaf", text: 'task.phase == "waiting"' },
          {
            kind: "any",
            items: [
              { kind: "leaf", text: "a" },
              { kind: "leaf", text: "b" },
            ],
          },
        ],
      },
    });
    expect(general.automations[0]?.activity).toEqual({
      lastAt: "2026-02-28T10:00:00.000Z",
      lastOutcome: "failed",
      lastDetail: "boom",
      lastTaskId: "t3",
      count: 2,
    });
    expect(general.automations[1]).not.toHaveProperty("activity");
    const development = listing.types[0];
    expect(development?.file.path).toBe(
      join(stateDir, "automations", "types", "development.yaml"),
    );
    expect(development?.file.automations[0]?.typeId).toBe("development");
    expect(development?.file.automations[0]?.condition).toEqual({
      kind: "js",
      ref: "js:./checks.mjs#fn",
    });
    expect(development?.file.automations[0]?.activity).toEqual({
      lastAt: "2026-02-20T11:00:00.000Z",
      lastOutcome: "stayed",
      lastDetail: "dirty worktree",
      lastTaskId: "t2",
      count: 1,
    });
  });

  it("listEvents keeps one automation's actions and warnings, optionally of one file (the stored ruleId matches)", async () => {
    const { core } = await seeded();
    const summary = (entries: AuditEntry[]) =>
      entries.map((entry) => [
        entry.kind,
        entry.kind === "event" ? undefined : entry.file,
        entry.at,
      ]);
    expect(
      summary(await core.commands.listEvents({ automationId: "r1" })),
    ).toEqual([
      ["action", "general.yaml", "2026-01-15T10:00:00.000Z"],
      ["action", "general.yaml", "2026-02-20T10:00:00.000Z"],
      ["action", TYPE_PATH, "2026-02-20T11:00:00.000Z"],
      ["action", "general.yaml", "2026-02-28T10:00:00.000Z"],
      ["warning", "general.yaml", "2026-02-28T10:00:01.000Z"],
    ]);
    expect(
      summary(
        await core.commands.listEvents({
          automationId: "r1",
          file: "general.yaml",
          limit: 2,
        }),
      ),
    ).toEqual([
      ["action", "general.yaml", "2026-02-28T10:00:00.000Z"],
      ["warning", "general.yaml", "2026-02-28T10:00:01.000Z"],
    ]);
    expect(
      summary(
        await core.commands.listEvents({
          automationId: "r1",
          file: TYPE_PATH,
        }),
      ),
    ).toEqual([["action", TYPE_PATH, "2026-02-20T11:00:00.000Z"]]);
    expect(await core.commands.listEvents({ automationId: "r2" })).toEqual([]);
    // Without an automation filter, events are still listed.
    expect(await core.commands.listEvents({ taskId: "t1" })).toHaveLength(2);
  });

  it("setAutomationsEnabled writes config.automation, keeping every other key", async () => {
    const { core, stateDir } = await seeded({ customKey: "kept" });
    await core.commands.setAutomationsEnabled(false);
    expect((await core.commands.listAutomations()).enabled).toBe(false);
    const written = JSON.parse(
      await readFile(join(stateDir, "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(written).toMatchObject({ automation: false, customKey: "kept" });
    await core.commands.setAutomationsEnabled(true);
    expect((await core.commands.listAutomations()).enabled).toBe(true);
    await expect(
      core.commands.setAutomationsEnabled("yes" as unknown as boolean),
    ).rejects.toThrow("enabled must be true or false");
  });

  it("an automation without a label is a load problem: the file contributes no automations", async () => {
    const { core } = await setup({
      "automations/general.yaml": `automations:
  - id: labelled
    label: Fine
    on: a
    do: [{ action: move, with: { to: in-progress } }]
  - id: unlabelled
    on: a
    do: [{ action: move, with: { to: in-progress } }]
  - id: empty
    label: ""
    on: a
    do: [{ action: move, with: { to: in-progress } }]
`,
    });
    const { general } = await core.commands.listAutomations();
    expect(general.automations).toEqual([]);
    expect(general.problems).toEqual([
      'general.yaml:6: automation "unlabelled": label is required',
      'general.yaml:9: automation "empty": label is required',
    ]);
  });
});

describe("the task types handed to the manager", () => {
  async function runtime(files: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "harbormaster-types-"));
    roots.push(root);
    const dir = join(root, "automations");
    for (const [file, text] of Object.entries(files)) {
      const path = join(dir, file);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, text);
    }
    const published: TaskTypeDefinition[][] = [];
    const states = new Map<string, SourceState>();
    let pending: PendingAutomationMove[] = [];
    const instance = new AutomationsRuntime({
      automations: new LocalAutomationsFileAccess(dir, join(root, "rules")),
      state: {
        read: async (id) => states.get(id) ?? { subjects: {} },
        write: async (id, state) => {
          states.set(id, state);
        },
        readPending: async () => pending,
        writePending: async (next) => {
          pending = next;
        },
      },
      audit: { append: async () => {}, read: async () => [] },
      config: {
        load: async () => ({ automation: true }),
        save: async () => {},
      },
      now: () => new Date("2026-03-01T10:00:00.000Z"),
      services: {
        github: {
          containsCommit: async () => false,
          commitLog: async () => [],
        },
        http: { fetchText: async () => "" },
      },
      onTaskTypes: (types) => {
        published.push([...types]);
      },
    });
    return { instance, dir, published };
  }

  const qa = `id: qa
label: QA
folder: worktree
needs: branch
stages:
  - { id: backlog, label: Backlog, phase: backlog }
  - { id: testing, label: Testing, phase: in-progress }
  - { id: jira-qa, label: Jira QA, phase: waiting, behavior: jira-qa }
  - { id: done, label: Done, phase: done }
`;

  it("every sync hands over the built-ins plus the user types, only when they changed", async () => {
    const { instance, dir, published } = await runtime({});
    expect(await instance.syncFiles()).toEqual([]);
    expect(published).toHaveLength(1);
    expect(published[0]?.map((type) => type.id)).toEqual([
      "development",
      "review",
      "chat",
    ]);
    // Nothing changed: not handed over again.
    await instance.syncFiles();
    expect(published).toHaveLength(1);
    // A user type file appears (its `jira-qa` behavior is not registered yet).
    await writeFile(join(dir, "types", "qa.yaml"), qa);
    const warnings = await instance.syncFiles();
    expect(warnings).toEqual([
      expect.stringContaining(
        'Automations not loaded: types/qa.yaml:8: stage "jira-qa" uses unknown behavior "jira-qa"',
      ),
    ]);
    expect(published).toHaveLength(1);
    // A fixed file adds the type; an edit of a built-in's stage is picked up.
    await writeFile(
      join(dir, "types", "qa.yaml"),
      qa.replace("behavior: jira-qa", "behavior: slack"),
    );
    await writeFile(
      join(dir, "types", "chat.yaml"),
      (defaultAutomationFiles()["types/chat.yaml"] as string).replace(
        "label: Chat",
        "label: Talk",
      ),
    );
    await instance.syncFiles();
    expect(published).toHaveLength(2);
    expect(published[1]?.map((type) => [type.id, type.label])).toEqual([
      ["development", "Development"],
      ["review", "Review"],
      ["chat", "Talk"],
      ["qa", "QA"],
    ]);
    // A built-in whose file breaks falls back to its shipped definition.
    await writeFile(join(dir, "types", "chat.yaml"), "id: chat\nlabel: [\n");
    await instance.syncFiles();
    expect(published[2]?.map((type) => [type.id, type.label])).toEqual([
      ["development", "Development"],
      ["review", "Review"],
      ["chat", "Chat"],
      ["qa", "QA"],
    ]);
  });

  it("an addon's stage behavior can be named by a type file; the old provides.awaitingKinds still works, once warned", async () => {
    const root = await mkdtemp(join(tmpdir(), "harbormaster-addon-"));
    roots.push(root);
    const { core, stateDir } = await setup({
      "automations/types/qa.yaml": qa,
      "addons/jira/addon.json": JSON.stringify({
        name: "jira",
        version: "1.0.0",
        provides: {
          sources: ["tracker"],
          awaitingKinds: [{ id: "jira-qa", label: "Jira QA" }],
        },
      }),
      "addons/jira/source.mjs":
        'export default { id: "tracker", interval: 60000, snapshot: async () => [] };\n',
    });
    void stateDir;
    const first = await core.commands.refresh();
    expect(first.warnings).toEqual([
      expect.stringContaining(
        "Addon jira: provides.awaitingKinds is deprecated",
      ),
    ]);
    const listing = await core.commands.listAutomations();
    expect(listing.types.map((entry) => entry.type.id)).toEqual([
      "development",
      "review",
      "chat",
      "qa",
    ]);
    // Reported once.
    expect((await core.commands.refresh()).warnings).toEqual([]);
    const addons = await core.commands.listAddons();
    expect(addons[1]?.stages).toEqual([{ id: "jira-qa", label: "Jira QA" }]);
    expect(addons[1]?.warnings).toEqual([
      expect.stringContaining("provides.awaitingKinds is deprecated"),
    ]);
  });
});
