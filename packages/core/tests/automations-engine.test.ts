// biome-ignore-all lint/suspicious/noTemplateCurlyInString: automation templates are literal `${…}` strings.
// Unit tests for the pure automations-engine parts (engines/automations/*):
// automations-file and type-file parsing and validation, the retired-name
// guard, scoping (type file first, then General), glob matching, CEL
// conditions over the new `task` view, snapshot diffing, `move` target
// resolution, arbitration, the JS escape hatch, and addon validation.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  AutomationFile,
  AutomationFileText,
  AutomationVariables,
  CloudEvent,
} from "../src/contracts/automations.js";
import type { Task } from "../src/contracts/model.js";
import { validateAddons } from "../src/engines/automations/addons.js";
import {
  activeAutomations,
  matchesEventType,
  parseAutomationFile,
} from "../src/engines/automations/automation-files.js";
import { AUTOMATIONS_SCHEMA } from "../src/engines/automations/automations-schema.js";
import {
  evaluateCondition,
  renderTemplate,
} from "../src/engines/automations/cel.js";
import {
  defaultAutomationFiles,
  shippedTypeDefinitions,
} from "../src/engines/automations/default-files.js";
import {
  type EvaluationContext,
  matchAutomations,
  moveRefusal,
  planActions,
  resolveMove,
} from "../src/engines/automations/evaluation.js";
import { diffSnapshots } from "../src/engines/automations/snapshot-diff.js";
import {
  buildAutomationsListing,
  resolveTaskTypes,
} from "../src/engines/automations/type-registry.js";
import { toAutomationTaskView } from "../src/engines/automations/views.js";

const GENERAL_SCOPE = { kind: "general" } as const;

function text(
  body: string,
  file = "general.yaml",
  scope: AutomationFileText["scope"] = file.startsWith("types/")
    ? {
        kind: "type",
        typeId: file.replace(/^types\//, "").replace(/\.yaml$/, ""),
      }
    : GENERAL_SCOPE,
): AutomationFileText {
  return { file, path: `/state/automations/${file}`, scope, text: body };
}

const parse = (body: string, file = "general.yaml") =>
  parseAutomationFile(text(body, file));

describe("automations files", () => {
  it("parses automations with file and line numbers for each automation and action", () => {
    const file = parse(`# comment
automations:
  - id: one
    label: Needs changes
    on: github.pr.*
    if: task.phase == "in-progress"
    do:
      - action: move
        with: { to: in-progress }
      - action: inbox
        with: { title: hi }
  - id: two
    label: two
    on: [a.b, c.*]
    do: [{ action: "js:./x.mjs#fn" }]
`);
    expect(file.problems).toEqual([]);
    expect(file.automations).toEqual([
      {
        id: "one",
        label: "Needs changes",
        on: ["github.pr.*"],
        if: 'task.phase == "in-progress"',
        do: [
          { action: "move", with: { to: "in-progress" }, line: 8 },
          { action: "inbox", with: { title: "hi" }, line: 10 },
        ],
        file: "general.yaml",
        line: 3,
        condition: {
          kind: "cel",
          source: 'task.phase == "in-progress"',
          outline: { kind: "leaf", text: 'task.phase == "in-progress"' },
        },
      },
      {
        id: "two",
        label: "two",
        on: ["a.b", "c.*"],
        do: [{ action: "js:./x.mjs#fn", line: 15 }],
        file: "general.yaml",
        line: 12,
        condition: { kind: "always" },
      },
    ]);
    expect(file.path).toBe("/state/automations/general.yaml");
    expect(file.scope).toEqual({ kind: "general" });
  });

  it("rejects (whole file) bad YAML, schema violations, duplicate ids and invalid CEL", () => {
    expect(parse("automations: [\n").problems[0]).toMatch(/^general\.yaml: /);
    const schema = parse(
      "automations:\n  - id: x\n    label: x\n    on: a\n    do:\n      - action: move\n        with: { input: {} }\n",
    );
    expect(schema.automations).toEqual([]);
    expect(schema.problems.join("\n")).toContain("/automations/0/do/0/with");
    expect(
      parse(
        "automations:\n  - id: x\n    label: x\n    on: a\n    do: [{ action: teleport }]\n",
      ).problems.length,
    ).toBeGreaterThan(0);
    expect(
      parse(
        "automations:\n  - { id: x, label: x, on: a, do: [{ action: move, with: { to: in-progress } }] }\n  - { id: x, label: x, on: b, do: [{ action: move, with: { to: in-progress } }] }\n",
      ).problems,
    ).toEqual([expect.stringContaining('duplicate automation id "x"')]);
    const cel = parse(
      "automations:\n  - id: x\n    label: x\n    on: a\n    if: task.phase ==\n    do: [{ action: move, with: { to: in-progress } }]\n",
    );
    expect(cel.automations).toEqual([]);
    expect(cel.problems).toEqual([
      expect.stringContaining('automation "x" has an invalid condition'),
    ]);
  });

  it("requires a label", () => {
    const file = parse(
      "automations:\n  - id: x\n    on: a\n    do: [{ action: move, with: { to: done } }]\n",
    );
    expect(file.problems).toEqual([
      'general.yaml:2: automation "x": label is required',
    ]);
  });

  it("a General file with the old `rules:` key points at `automations:`", () => {
    const file = parse("rules: []\n");
    expect(file.problems.join("\n")).toContain(
      'unknown property "rules" (this folder uses "automations:")',
    );
  });

  describe("the retired names are rejected with a pointer, never silently", () => {
    const automation = (body: string) =>
      parse(`automations:\n  - id: x\n    label: x\n    on: a\n${body}`);
    const rejects = (file: AutomationFile, pattern: RegExp, why: string) => {
      expect(file.automations, why).toEqual([]);
      expect(file.problems, why).toEqual([expect.stringMatching(pattern)]);
    };

    it("task.state, task.awaiting, repo.deployment.stages, stateChangedAt", () => {
      const cases: Array<[string, RegExp]> = [
        ['task.state == "working"', /task\.state, which is now task\.phase/],
        [
          'task.awaiting != null && task.phase == "waiting"',
          /task\.awaiting, which is gone/,
        ],
        [
          "size(repo.deployment.stages) > 0",
          /repo\.deployment\.stages, which is now repo\.deployment\.environments/,
        ],
        [
          "task.stateChangedAt != null",
          /task\.stateChangedAt, which is now task\.phaseChangedAt/,
        ],
        [
          'facts.harbormaster.awaitingKind == "review"',
          /facts\.harbormaster\.state/,
        ],
      ];
      for (const [condition, pattern] of cases) {
        rejects(
          automation(
            `    if: '${condition}'\n    do: [{ action: move, with: { to: done } }]\n`,
          ),
          pattern,
          condition,
        );
      }
    });

    it('retired phase names in a comparison: `.phase == "working"`, either side, `in [...]`', () => {
      for (const condition of [
        'task.phase == "working"',
        "task.phase != 'awaiting'",
        '"working" == task.phase',
        'task.phase in ["backlog", "working"]',
        'task.phase == "dev"',
        'task.phase == "await"',
      ]) {
        const file = automation(
          `    if: '${condition.replaceAll("'", "''")}'\n    do: [{ action: move, with: { to: done } }]\n`,
        );
        expect(file.automations, condition).toEqual([]);
        expect(file.problems, condition).toEqual([
          expect.stringMatching(
            /compares a phase with "(working|awaiting|dev|await)", which is no longer a phase name \(use "(in-progress|waiting)"\)/,
          ),
        ]);
      }
      // Other string literals named like a retired name (a branch) are fine.
      expect(
        automation(
          `    if: 'task.branch == "working" && task.phase == "in-progress" && "task.state" != ""'\n    do: [{ action: move, with: { to: in-review } }]\n`,
        ).problems,
      ).toEqual([]);
    });

    it("retired template references and retired events", () => {
      rejects(
        automation(
          "    do: [{ action: inbox, with: { title: '${task.state}' } }]\n",
        ),
        /task\.state, which is now task\.phase/,
        "template",
      );
      rejects(
        parse(
          "automations:\n  - { id: x, label: x, on: harbormaster.task.stateChanged, do: [{ action: move, with: { to: done } }] }\n",
        ),
        /listens to harbormaster\.task\.stateChanged, which is now harbormaster\.task\.phaseChanged/,
        "event",
      );
      // A glob needs nothing.
      expect(
        parse(
          "automations:\n  - { id: x, label: x, on: harbormaster.task.*, do: [{ action: move, with: { to: done } }] }\n",
        ).problems,
      ).toEqual([]);
    });

    it("the old move shape: to: working / awaiting, kind, input.stage", () => {
      rejects(
        automation("    do: [{ action: move, with: { to: working } }]\n"),
        /moves to "working", which is now "in-progress"/,
        "to working",
      );
      rejects(
        automation("    do: [{ action: move, with: { to: awaiting } }]\n"),
        /moves to "awaiting": name the stage instead/,
        "to awaiting",
      );
      const kind = automation(
        "    do: [{ action: move, with: { to: awaiting, kind: review } }]\n",
      );
      expect(kind.automations).toEqual([]);
      expect(kind.problems.join("\n")).toContain(
        'unknown property "kind" (a move names its target stage in "to"',
      );
      rejects(
        automation(
          "    do: [{ action: move, with: { to: deploying, input: { stage: pre } } }]\n",
        ),
        /passes `input\.stage` to a move: the deploy environment is now `environment`/,
        "input.stage",
      );
    });
  });

  it("a legacy per-repository file is listed with a reason and never loaded", () => {
    const file = parseAutomationFile(
      text(
        "rules:\n  - { id: g, label: g, on: a, do: [{ action: move, with: { to: working } }] }\n",
        "legacy-repos/github.com/acme/x.yaml",
        { kind: "legacy-repo", repositoryId: "github.com/acme/x" },
      ),
    );
    expect(file.automations).toEqual([]);
    expect(file.problems).toEqual([
      expect.stringContaining("Per-repository files are not loaded any more"),
    ]);
    expect(file.scope).toEqual({
      kind: "legacy-repo",
      repositoryId: "github.com/acme/x",
    });
  });

  it("matches event types exactly or by glob", () => {
    expect(
      matchesEventType("github.pr.mergedChanged", "github.pr.mergedChanged"),
    ).toBe(true);
    expect(matchesEventType("github.pr.*", "github.pr.mergedChanged")).toBe(
      true,
    );
    expect(matchesEventType("github.*", "github.pr.mergedChanged")).toBe(false);
    expect(matchesEventType("github.**", "github.pr.mergedChanged")).toBe(true);
    expect(matchesEventType("*.pr.appeared", "github.pr.appeared")).toBe(true);
    expect(
      matchesEventType("github.pr.*Changed", "github.pr.closedChanged"),
    ).toBe(true);
    expect(matchesEventType("github.pr.*", "githubXpr.y")).toBe(false);
  });

  it("ships the schema as packages/core/schemas/automations.schema.json, identical to the one core validates with", async () => {
    const shipped = JSON.parse(
      await readFile(
        join(__dirname, "..", "schemas", "automations.schema.json"),
        "utf8",
      ),
    );
    expect(shipped).toEqual(JSON.parse(JSON.stringify(AUTOMATIONS_SCHEMA)));
  });
});

const TYPE_FILE = `id: qa
label: QA
description: Test a change.
icon: FlaskConical
folder: worktree
needs: branch
defaults: { agent: pi, thinking: high, prompt: Test it. }
stages:
  - { id: backlog, label: Backlog, phase: backlog }
  - { id: testing, label: Testing, phase: in-progress }
  - id: waiting-on-reply
    label: Waiting on reply
    phase: waiting
    behavior: slack
  - { id: done, label: Done, phase: done }
automations:
  - id: qa-merged
    label: PR merged
    on: github.pr.*
    do: [{ action: move, with: { to: done } }]
`;

describe("type files", () => {
  it("parses a type file into a TaskTypeDefinition plus its automations (tagged with the type)", () => {
    const file = parseAutomationFile(text(TYPE_FILE, "types/qa.yaml"));
    expect(file.problems).toEqual([]);
    expect(file.definition).toEqual({
      id: "qa",
      label: "QA",
      description: "Test a change.",
      icon: "FlaskConical",
      folder: "worktree",
      needs: "branch",
      defaults: { agent: "pi", thinking: "high", prompt: "Test it." },
      stages: [
        { id: "backlog", label: "Backlog", phase: "backlog" },
        { id: "testing", label: "Testing", phase: "in-progress" },
        {
          id: "waiting-on-reply",
          label: "Waiting on reply",
          phase: "waiting",
          behavior: "slack",
        },
        { id: "done", label: "Done", phase: "done" },
      ],
      builtIn: false,
    });
    expect(file.automations.map((a) => [a.id, a.typeId])).toEqual([
      ["qa-merged", "qa"],
    ]);
    expect(file.scope).toEqual({ kind: "type", typeId: "qa" });
  });

  it("the file name must equal the id", () => {
    const file = parseAutomationFile(text(TYPE_FILE, "types/other.yaml"));
    expect(file.definition).toBeUndefined();
    expect(file.automations).toEqual([]);
    expect(file.problems).toEqual([
      expect.stringContaining('named for type "other" but its id is "qa"'),
    ]);
  });

  it("validates the stages: unique ids, a stage in backlog / in-progress, exactly one done, registered behaviors", () => {
    const withStages = (stages: string) =>
      parseAutomationFile(
        text(
          `id: qa\nlabel: QA\nfolder: in-place\nneeds: nothing\nstages:\n${stages}`,
          "types/qa.yaml",
        ),
      );
    const stage = (id: string, phase: string, extra = "") =>
      `  - { id: ${id}, label: ${id}, phase: ${phase}${extra} }\n`;
    expect(
      withStages(
        stage("a", "backlog") + stage("a", "in-progress") + stage("d", "done"),
      ).problems,
    ).toEqual([
      expect.stringMatching(/types\/qa\.yaml:\d+: duplicate stage id "a"/),
    ]);
    expect(
      withStages(stage("a", "in-progress") + stage("d", "done")).problems,
    ).toEqual(["types/qa.yaml: needs at least one stage in the backlog phase"]);
    expect(
      withStages(stage("a", "backlog") + stage("d", "done")).problems,
    ).toEqual([
      "types/qa.yaml: needs at least one stage in the in-progress phase",
    ]);
    expect(
      withStages(stage("a", "backlog") + stage("b", "in-progress")).problems,
    ).toEqual([
      "types/qa.yaml: needs exactly one stage in the done phase (none found)",
    ]);
    expect(
      withStages(
        stage("a", "backlog") +
          stage("b", "in-progress") +
          stage("d1", "done") +
          stage("d2", "done"),
      ).problems,
    ).toEqual([
      "types/qa.yaml: needs exactly one stage in the done phase (found d1, d2)",
    ]);
    const unknown = withStages(
      stage("a", "backlog") +
        stage("b", "in-progress", ", behavior: magic") +
        stage("d", "done"),
    );
    expect(unknown.problems).toEqual([
      expect.stringMatching(
        /stage "b" uses unknown behavior "magic" \(known: review, slack, deploy, author-response\)/,
      ),
    ]);
    // An addon-provided behavior is accepted when the caller registers it.
    expect(
      parseAutomationFile(
        text(
          `id: qa\nlabel: QA\nfolder: in-place\nneeds: nothing\nstages:\n${
            stage("a", "backlog") +
            stage("b", "waiting", ", behavior: jira-qa") +
            stage("c", "in-progress") +
            stage("d", "done")
          }`,
          "types/qa.yaml",
        ),
        { behaviorIds: new Set(["review", "jira-qa"]) },
      ).problems,
    ).toEqual([]);
  });

  it("rejects bad folder / needs / phase values and a General-style file at a type path", () => {
    const bad = parseAutomationFile(
      text(
        "id: qa\nlabel: QA\nfolder: nowhere\nneeds: nothing\nstages:\n  - { id: a, label: a, phase: sideways }\n",
        "types/qa.yaml",
      ),
    );
    expect(bad.definition).toBeUndefined();
    expect(bad.problems.join("\n")).toContain("/folder");
    expect(bad.problems.join("\n")).toContain("/stages/0/phase");
    const general = parseAutomationFile(
      text("automations: []\n", "types/qa.yaml"),
    );
    expect(general.problems.join("\n")).toContain("required property");
  });

  describe("the registry", () => {
    const files = (...pairs: Array<[string, string]>) =>
      pairs.map(([body, file]) => parseAutomationFile(text(body, file)));

    it("lists the built-ins first in their fixed order, then user types by label", () => {
      const types = resolveTaskTypes(
        files(
          [TYPE_FILE, "types/qa.yaml"],
          [
            TYPE_FILE.replace(/id: qa/, "id: abc").replace(
              /label: QA/,
              "label: Aardvark",
            ),
            "types/abc.yaml",
          ],
        ),
      );
      expect(types.map((type) => type.id)).toEqual([
        "development",
        "review",
        "chat",
        "abc",
        "qa",
      ]);
      expect(types.map((type) => type.builtIn)).toEqual([
        true,
        true,
        true,
        false,
        false,
      ]);
    });

    it("a built-in whose file is missing or broken falls back to its shipped definition; its automations do not load", () => {
      const shipped = defaultAutomationFiles();
      const broken = parseAutomationFile(
        text("id: review\nlabel: [oops\n", "types/review.yaml"),
      );
      const parsed = [
        parseAutomationFile(
          text(
            shipped["types/development.yaml"] as string,
            "types/development.yaml",
          ),
        ),
        broken,
      ];
      const types = resolveTaskTypes(parsed);
      expect(types.map((type) => type.id)).toEqual([
        "development",
        "review",
        "chat",
      ]);
      expect(types[1]).toEqual(
        shippedTypeDefinitions().find((type) => type.id === "review"),
      );
      expect(broken.automations).toEqual([]);
      expect(broken.problems.length).toBeGreaterThan(0);
      const listing = buildAutomationsListing(parsed, [], "/state/automations");
      expect(listing.types.map((entry) => entry.type.id)).toEqual([
        "development",
        "review",
        "chat",
      ]);
      // The broken file is shown with its problems; the missing one is synthesized.
      expect(listing.types[1]?.file.problems.length).toBeGreaterThan(0);
      expect(listing.types[2]?.file.problems).toEqual([
        expect.stringContaining("types/chat.yaml: the file is missing"),
      ]);
      expect(listing.general.problems).toEqual([
        expect.stringContaining("general.yaml: the file is missing"),
      ]);
    });

    it("a broken user type file contributes no type (listed as broken); its tasks keep their stored type", () => {
      const parsed = files(["id: qa\nlabel: QA\n", "types/qa.yaml"]);
      expect(resolveTaskTypes(parsed).map((type) => type.id)).toEqual([
        "development",
        "review",
        "chat",
      ]);
      const listing = buildAutomationsListing(
        parsed,
        [task({ type: "qa", stage: "testing", phase: "in-progress" })],
        "/state/automations",
      );
      expect(listing.broken?.map((file) => file.file)).toEqual([
        "types/qa.yaml",
      ]);
      expect(listing.types.every((entry) => entry.taskCount === 0)).toBe(true);
    });

    it("counts the non-archived tasks of each type", () => {
      const listing = buildAutomationsListing(
        files(
          ...Object.entries(defaultAutomationFiles()).map(
            ([file, body]): [string, string] => [body, file],
          ),
        ),
        [
          task({ id: "a", type: "development" }),
          task({ id: "b" }),
          task({ id: "c", type: "chat" }),
          task({ id: "d", type: "chat", archivedAt: "2026-01-02T00:00:00Z" }),
          task({ id: "e", type: "review" }),
        ],
        "/state/automations",
      );
      expect(
        listing.types.map((entry) => [entry.type.id, entry.taskCount]),
      ).toEqual([
        ["development", 2],
        ["review", 1],
        ["chat", 1],
      ]);
    });
  });
});

const PR_CARE_IDS = [
  "pr-care-fix-ci",
  "pr-care-ci-back-to-work",
  "pr-care-ci-gave-up",
  "pr-care-resolve-conflicts",
  "pr-care-conflicts-gave-up",
  "pr-care-review-threads",
  "pr-care-threads-gave-up",
];

describe("the shipped files", () => {
  const parsed = Object.fromEntries(
    Object.entries(defaultAutomationFiles()).map(([file, body]) => [
      file,
      parseAutomationFile(text(body, file)),
    ]),
  );

  it("are valid and carry the translated defaults plus PR approved", () => {
    for (const file of Object.values(parsed)) expect(file.problems).toEqual([]);
    expect(Object.keys(parsed)).toEqual([
      "general.yaml",
      "types/development.yaml",
      "types/review.yaml",
      "types/chat.yaml",
    ]);
    const ids = (file: string) =>
      parsed[file]?.automations.map((automation) => automation.id);
    expect(ids("types/development.yaml")).toEqual([
      "pr-merged-no-deploy",
      "pr-merged-enter-deploy",
      "review-changes-requested",
      "review-requested-enter-review",
      "pr-approved",
      "suggest-reviewers",
      "deploy-adopt-first-stage",
      "deploy-land-target",
      "deploy-advance-stage",
      "deploy-land",
      ...PR_CARE_IDS,
      "jira-propose-review",
      "jira-propose-done",
    ]);
    expect(ids("types/review.yaml")).toEqual([
      "reviewer-author-activity",
      "reviewer-pr-closed",
    ]);
    expect(ids("types/chat.yaml")).toEqual([]);
    expect(ids("general.yaml")).toEqual([
      "authored-pr-intake",
      "review-request-intake",
      "slack-reply-resume",
      "harbormaster-error-inbox",
    ]);
  });

  it("legacy mover variants keep only their automations (the mover-less error monitor always ships)", () => {
    const only = (movers: Parameters<typeof defaultAutomationFiles>[0]) =>
      Object.fromEntries(
        Object.entries(defaultAutomationFiles(movers)).map(([file, body]) => {
          const result = parseAutomationFile(text(body, file));
          expect(result.problems).toEqual([]);
          return [file, result.automations.map((a) => a.id)];
        }),
      );
    // The Jira proposals never move a task: no mover owns them.
    expect(only({ movers: [] })).toEqual({
      "general.yaml": [
        "authored-pr-intake",
        "review-request-intake",
        "harbormaster-error-inbox",
      ],
      "types/development.yaml": ["jira-propose-review", "jira-propose-done"],
      "types/review.yaml": [],
      "types/chat.yaml": [],
    });
    expect(
      only({ movers: ["deployment-pipeline"] })["types/development.yaml"],
    ).toEqual([
      "pr-merged-no-deploy",
      "pr-merged-enter-deploy",
      "deploy-adopt-first-stage",
      "deploy-land-target",
      "deploy-advance-stage",
      "deploy-land",
      ...PR_CARE_IDS,
      "jira-propose-review",
      "jira-propose-done",
    ]);
    expect(
      only({ exclude: new Set(["deploy-land", "review-request-intake"]) }),
    ).toMatchObject({
      "general.yaml": [
        "authored-pr-intake",
        "slack-reply-resume",
        "harbormaster-error-inbox",
      ],
    });
  });
});

const event = (overrides: Partial<CloudEvent> = {}): CloudEvent => ({
  specversion: "1.0",
  id: "e1",
  source: "github",
  type: "github.pr.mergedChanged",
  subject: "task/t1",
  time: "2026-01-01T00:00:00Z",
  data: { from: false, to: true },
  ...overrides,
});

/** A task as stored before the migration: only the legacy `state`, no phase / type / stage. */
function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    kind: "task",
    state: "working",
    phase: "in-progress",
    type: "development",
    stage: "in-progress",
    title: "Widget",
    initialPrompt: "",
    repositoryId: "github.com/acme/widgets",
    branch: "widget",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const variables = (
  overrides: Partial<AutomationVariables> = {},
): AutomationVariables => ({
  event: event(),
  task: toAutomationTaskView(task()),
  facts: { github: { state: "merged", number: 7 } },
  repo: null,
  ...overrides,
});

describe("CEL conditions and templates", () => {
  it("evaluates conditions over event, task (phase, type, stage, ...), facts, repo; a non-boolean throws", () => {
    expect(
      evaluateCondition(
        'task.phase == "in-progress" && task.type == "development" && task.stage == "in-progress" && facts.github.state == "merged" && event.data.to == true',
        variables(),
      ),
    ).toBe(true);
    // Absent optional task fields are null (or empty), never a missing key.
    expect(
      evaluateCondition(
        "task.environment == null && task.outcome == null && task.pr == null && size(task.stageInputs) == 0",
        variables(),
      ),
    ).toBe(true);
    expect(() => evaluateCondition("facts.github.number", variables())).toThrow(
      "must be a boolean",
    );
    expect(() => evaluateCondition("facts.nope.x == 1", variables())).toThrow();
  });

  it("the task view carries stage inputs, the environment and the outcome; the repo view lists environments", () => {
    const waiting = toAutomationTaskView(
      task({
        state: "awaiting",
        phase: "waiting",
        stage: "deploying",
        environment: { id: "pre", label: "Preprod" },
        stageInputs: { permalink: "https://slack/x" },
      }),
    );
    expect(waiting).toMatchObject({
      phase: "waiting",
      type: "development",
      stage: "deploying",
      environment: { id: "pre", label: "Preprod" },
      stageInputs: { permalink: "https://slack/x" },
      outcome: null,
      phaseChangedAt: "2026-01-01T00:00:00Z",
    });
    expect(waiting).not.toHaveProperty("state");
    expect(waiting).not.toHaveProperty("awaiting");
    expect(
      toAutomationTaskView(
        task({
          state: "done",
          phase: "done",
          stage: "done",
          outcome: "dropped",
        }),
      ).outcome,
    ).toBe("dropped");
    const vars = variables({
      task: waiting,
      repo: {
        id: "github.com/acme/widgets",
        deployment: {
          environments: [{ id: "pre", label: "Preprod", options: {} }],
        },
      },
    });
    expect(
      evaluateCondition(
        'task.environment.id == "pre" && task.stageInputs.permalink != "" && size(repo.deployment.environments) == 1',
        vars,
      ),
    ).toBe(true);
  });

  it("renders whole-string templates typed and embedded ones as text, recursively", () => {
    expect(
      renderTemplate(
        {
          number: "${facts.github.number}",
          title: "PR #${facts.github.number} is ${facts.github.state}",
          list: ["${task.id}", "plain"],
        },
        variables(),
      ),
    ).toEqual({ number: 7, title: "PR #7 is merged", list: ["t1", "plain"] });
  });
});

describe("snapshot diff", () => {
  it("emits appeared, <field>Changed {from,to}, disappeared; stale subjects keep their facts silently", () => {
    let n = 0;
    const id = () => `id${++n}`;
    const first = diffSnapshots(
      "github",
      {},
      [
        { subject: "task/a", entity: "pr", facts: { state: "open", n: 1 } },
        { subject: "task/b", entity: "pr", facts: { state: "open" } },
      ],
      "T",
      id,
    );
    expect(first.events.map((e) => [e.type, e.subject])).toEqual([
      ["github.pr.appeared", "task/a"],
      ["github.pr.appeared", "task/b"],
    ]);
    expect(first.events[0]).toMatchObject({
      specversion: "1.0",
      source: "github",
      time: "T",
      data: { state: "open", n: 1 },
    });
    const second = diffSnapshots(
      "github",
      first.subjects,
      [
        {
          subject: "task/a",
          entity: "pr",
          facts: { state: "merged", n: 1, x: [1] },
        },
        { subject: "task/b", entity: "pr", facts: {}, stale: true },
      ],
      "T2",
      id,
    );
    expect(second.events.map((e) => [e.type, e.data])).toEqual([
      ["github.pr.stateChanged", { from: "open", to: "merged" }],
      ["github.pr.xChanged", { from: null, to: [1] }],
    ]);
    expect(second.subjects["task/b"]).toEqual(first.subjects["task/b"]);
    const third = diffSnapshots("github", second.subjects, [], "T3", id);
    expect(third.events.map((e) => e.type)).toEqual([
      "github.pr.disappeared",
      "github.pr.disappeared",
    ]);
    expect(third.subjects).toEqual({});
  });
});

const TYPES = resolveTaskTypes([]);

function context(
  files: AutomationFile[],
  tasks: Task[],
  js: Record<string, (argument: unknown) => unknown> = {},
): EvaluationContext {
  const byId = new Map(tasks.map((entry) => [entry.id, entry]));
  return {
    files,
    task: (id) => byId.get(id),
    variables: (e, t) =>
      variables({ event: e, task: t ? toAutomationTaskView(t) : null }),
    environments: () => [
      { id: "pre", label: "Preprod", hook: "version-endpoint", options: {} },
      { id: "prod", label: "Production", options: {} },
    ],
    type: (typeId) => TYPES.find((type) => type.id === typeId),
    callJs: async (reference, argument) => {
      const fn = js[reference];
      if (!fn) throw new Error(`no ${reference}`);
      return fn(argument);
    },
  };
}

describe("scoping (type file first, then General)", () => {
  const general = parse(`automations:
  - { id: shared, label: shared, on: github.pr.*, do: [{ action: inbox, with: { title: g } }] }
`);
  const development = parseAutomationFile(
    text(
      `${TYPE_FILE.replace(/id: qa/, "id: development").replace(/needs: branch/, "needs: branch")}`.replace(
        /automations:[\s\S]*$/,
        `automations:
  - { id: dev-only, label: dev-only, on: github.pr.*, do: [{ action: message, with: { text: hi } }] }
`,
      ),
      "types/development.yaml",
    ),
  );
  const chat = parseAutomationFile(
    text(
      TYPE_FILE.replace(/id: qa/, "id: chat").replace(
        /automations:[\s\S]*$/,
        `automations:
  - { id: chat-only, label: chat-only, on: github.pr.*, do: [{ action: message, with: { text: yo } }] }
`,
      ),
      "types/chat.yaml",
    ),
  );

  it("activeAutomations: the type's file first, then General; no task = only General; a broken type file contributes nothing", () => {
    expect(development.problems).toEqual([]);
    const files = [general, development, chat];
    expect(activeAutomations(files, "development").map((a) => a.id)).toEqual([
      "dev-only",
      "shared",
    ]);
    expect(activeAutomations(files, "chat").map((a) => a.id)).toEqual([
      "chat-only",
      "shared",
    ]);
    expect(activeAutomations(files, "review").map((a) => a.id)).toEqual([
      "shared",
    ]);
    expect(activeAutomations(files, undefined).map((a) => a.id)).toEqual([
      "shared",
    ]);
    const broken = parseAutomationFile(
      text("id: chat\nlabel: [", "types/chat.yaml"),
    );
    expect(
      activeAutomations([general, broken], "chat").map((a) => a.id),
    ).toEqual(["shared"]);
  });

  it("a pending retry finds its automation by file and id, or by id alone for an entry queued before the rename", async () => {
    const files = [general, development];
    const ctx = context(files, [task()]);
    const byFile = await matchAutomations(
      [],
      [{ ruleId: "dev-only", file: "types/development.yaml", event: event() }],
      ctx,
    );
    expect(byFile.candidates.map((c) => [c.automation.id, c.retry])).toEqual([
      ["dev-only", true],
    ]);
    const old = await matchAutomations(
      [],
      [{ ruleId: "shared", file: "rules.yaml", event: event() }],
      ctx,
    );
    expect(old.candidates.map((c) => c.automation.id)).toEqual(["shared"]);
  });
});

describe("`move` target resolution", () => {
  const lookup = (typeId: string) => ({
    type: TYPES.find((type) => type.id === typeId),
    environments: [
      { id: "pre", label: "Preprod" },
      { id: "prod", label: "Production" },
    ],
  });
  const dev = (overrides: Partial<Task> = {}) => task(overrides);

  it("a stage id of the task's own type, or a phase id meaning the first stage in that phase", () => {
    expect(
      resolveMove(dev(), { to: "in-review" }, lookup("development")),
    ).toMatchObject({
      stageId: "in-review",
      stageLabel: "In review",
      phase: "waiting",
      enter: false,
    });
    // A phase id: the type's first stage in that phase.
    expect(
      resolveMove(dev(), { to: "waiting" }, lookup("development")),
    ).toMatchObject({
      stageId: "in-review",
      phase: "waiting",
    });
    expect(
      resolveMove(
        task({ type: "review", stage: "reviewing" }),
        { to: "waiting" },
        lookup("review"),
      ).stageId,
    ).toBe("waiting-on-author");
    // A stage id wins over a phase id with the same name (they coincide in the built-ins).
    expect(
      resolveMove(dev(), { to: "backlog" }, lookup("development")),
    ).toMatchObject({
      stageId: "backlog",
      phase: "backlog",
    });
  });

  it("an unknown target fails with `no stage <to> in type <type>` (a retired name adds its replacement)", () => {
    expect(() =>
      resolveMove(dev(), { to: "reviewing" }, lookup("development")),
    ).toThrow("no stage reviewing in type development");
    expect(() =>
      resolveMove(dev(), { to: "working" }, lookup("development")),
    ).toThrow(
      "no stage working in type development (working is now in-progress)",
    );
    expect(() =>
      resolveMove(
        dev({ type: "mystery" }),
        { to: "done" },
        {
          type: undefined,
          environments: [],
        },
      ),
    ).toThrow("Unknown task type: mystery");
    expect(() => resolveMove(dev(), { to: "" }, lookup("development"))).toThrow(
      "move.to must name a stage or a phase",
    );
  });

  it("a deploy stage takes an environment (default: the first, else the environment-less wait); other stages refuse one", () => {
    expect(
      resolveMove(dev(), { to: "deploying" }, lookup("development"))
        .environmentId,
    ).toBe("pre");
    expect(
      resolveMove(
        dev(),
        { to: "deploying", environment: "prod" },
        lookup("development"),
      ).environmentId,
    ).toBe("prod");
    expect(
      resolveMove(
        dev(),
        { to: "deploying" },
        { type: lookup("development").type, environments: [] },
      ).environmentId,
    ).toBe("__production");
    expect(() =>
      resolveMove(
        dev(),
        { to: "deploying", environment: "mars" },
        lookup("development"),
      ),
    ).toThrow("Unknown deployment environment: mars");
    expect(() =>
      resolveMove(
        dev(),
        { to: "in-review", environment: "pre" },
        lookup("development"),
      ),
    ).toThrow("stage in-review has no deploy environments");
  });

  it("stage inputs are trimmed (blanks dropped); `enter` is opt-in; a move into done carries an ending", () => {
    expect(
      resolveMove(
        dev(),
        {
          to: "waiting-on-reply",
          input: { permalink: " https://x ", empty: "  " },
          enter: true,
        },
        lookup("development"),
      ),
    ).toMatchObject({
      inputs: { permalink: "https://x" },
      enter: true,
    });
    expect(
      resolveMove(dev(), { to: "done" }, lookup("development")).outcome,
    ).toBe("completed");
    expect(
      resolveMove(
        dev(),
        { to: "done", outcome: "dropped" },
        lookup("development"),
      ).outcome,
    ).toBe("dropped");
    expect(() =>
      resolveMove(
        dev(),
        { to: "done", outcome: "lost" as never },
        lookup("development"),
      ),
    ).toThrow("move.outcome must be completed or dropped");
    expect(
      resolveMove(dev(), { to: "in-review" }, lookup("development")).outcome,
    ).toBeUndefined();
  });

  it("refuses illegal and no-op moves, and returning a merged PR to In progress from a deploy wait", () => {
    const move = (t: Task, to: string, extra: object = {}) =>
      moveRefusal(t, resolveMove(t, { to, ...extra }, lookup("development")));
    expect(
      move(
        dev({ phase: "backlog", state: "backlog", stage: "backlog" }),
        "in-review",
      ),
    ).toEqual({
      detail: "illegal move from backlog to waiting",
      reason: "move not allowed",
    });
    expect(move(dev(), "in-progress")).toEqual({
      detail: "already in in-progress",
      reason: "already there",
    });
    expect(move(dev(), "in-review")).toBeUndefined();
    const deploying = dev({
      phase: "waiting",
      state: "awaiting",
      stage: "deploying",
      environment: { id: "pre", label: "Preprod" },
    });
    expect(move(deploying, "in-progress")?.detail).toContain(
      "cannot return to In progress",
    );
    expect(move(deploying, "deploying")).toEqual({
      detail: "already in deploying (pre)",
      reason: "already there",
    });
    // The same stage at another environment is a move.
    expect(
      move(deploying, "deploying", { environment: "prod" }),
    ).toBeUndefined();
    // The environment-less wait adopting the first environment is a move too.
    expect(
      move(
        dev({
          phase: "waiting",
          state: "awaiting",
          stage: "deploying",
          environment: { id: "__production", label: "Production deploy" },
        }),
        "deploying",
      ),
    ).toBeUndefined();
    // A Slack wait with a new permalink is a move; with the same one it is not.
    const slack = dev({
      phase: "waiting",
      state: "awaiting",
      stage: "waiting-on-reply",
      stageInputs: { permalink: "https://x" },
    });
    expect(
      move(slack, "waiting-on-reply", { input: { permalink: "https://x" } })
        ?.reason,
    ).toBe("already there");
    expect(
      move(slack, "waiting-on-reply", { input: { permalink: "https://y" } }),
    ).toBeUndefined();
    // Done is final: only Reopen (outside automations) leaves it.
    expect(
      move(
        dev({
          phase: "done",
          state: "done",
          stage: "done",
          outcome: "completed",
        }),
        "done",
      )?.reason,
    ).toBe("already there");
  });
});

describe("matching and arbitration", () => {
  const files = [
    parse(`automations:
  - id: illegal-first
    label: illegal-first
    on: github.pr.*
    do: [{ action: move, with: { to: deploying, environment: pre } }]
  - id: noop
    label: noop
    on: github.pr.*
    do: [{ action: move, with: { to: in-progress } }]
  - id: winner
    label: winner
    on: github.pr.*
    do:
      - { action: move, with: { to: in-review } }
      - { action: inbox, with: { title: "moved \${task.id}" } }
  - id: loser
    label: loser
    on: [github.pr.mergedChanged, harbormaster.task.*]
    do:
      - { action: move, with: { to: done } }
      - { action: message, with: { text: hi } }
  - id: broken-condition
    label: broken-condition
    on: github.pr.*
    if: facts.nope.x == 1
    do: [{ action: move, with: { to: done } }]
  - id: not-matching
    label: not-matching
    on: version-endpoint.*
    do: [{ action: move, with: { to: done } }]
`),
  ];

  it("one move per task (first legal, non-no-op automation in list order wins); every other action runs; broken conditions warn", async () => {
    const backlog = task({
      state: "backlog",
      phase: "backlog",
      stage: "backlog",
    });
    const ctx = context(files, [backlog]);
    const matched = await matchAutomations(
      [event(), event({ id: "e2", type: "harbormaster.task.phaseChanged" })],
      [],
      ctx,
    );
    expect(matched.candidates.map((c) => c.automation.id)).toEqual([
      "illegal-first",
      "noop",
      "winner",
      "loser",
    ]);
    expect(matched.warnings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining(
          "Automation broken-condition (general.yaml:",
        ),
      }),
    ]);
    const plan = await planActions(matched.candidates, ctx);
    expect(
      plan.actions.map((a) => [a.candidate.automation.id, a.action, a.status]),
    ).toEqual([
      // backlog → waiting is illegal: skipped, the next automation gets its turn.
      ["illegal-first", "move", "skipped"],
      // backlog → in-progress is legal: it wins.
      ["noop", "move", "run"],
      ["winner", "move", "superseded"],
      ["winner", "inbox", "run"],
      ["loser", "move", "superseded"],
      ["loser", "message", "run"],
    ]);
    expect(plan.actions[3]?.with).toEqual({ title: "moved t1" });
    expect(plan.actions[2]?.detail).toBe(
      "automation noop moves this task this tick",
    );
    expect(plan.actions[2]?.reason).toBe("an earlier automation won");
  });

  it("an already-satisfied move is skipped, so a later automation's move wins", async () => {
    const ctx = context(
      [
        parse(`automations:
  - { id: noop, label: noop, on: github.pr.*, do: [{ action: move, with: { to: in-progress } }] }
  - id: deploy
    label: deploy
    on: github.pr.*
    do: [{ action: move, with: { to: deploying, environment: pre } }]
`),
      ],
      [task({ state: "working" })],
    );
    // in-progress → waiting is allowed, so only `noop` is the no-op here.
    const matched = await matchAutomations([event()], [], ctx);
    const plan = await planActions(matched.candidates, ctx);
    expect(
      plan.actions.map((a) => [a.candidate.automation.id, a.status, a.detail]),
    ).toEqual([
      ["noop", "skipped", "already in in-progress"],
      ["deploy", "run", undefined],
    ]);
    expect(plan.actions[1]?.move).toMatchObject({
      stageId: "deploying",
      environmentId: "pre",
      phase: "waiting",
    });
  });

  it("a bad move target fails only that action (reason: invalid move)", async () => {
    const ctx = context(
      [
        parse(
          "automations:\n  - { id: bad, label: bad, on: github.pr.*, do: [{ action: move, with: { to: nowhere } }] }\n",
        ),
      ],
      [task()],
    );
    const matched = await matchAutomations([event()], [], ctx);
    const plan = await planActions(matched.candidates, ctx);
    expect(plan.actions[0]).toMatchObject({
      status: "failed",
      reason: "invalid move",
      detail: "no stage nowhere in type development",
    });
  });

  it("events about unknown tasks are ignored; untargeted moves are skipped", async () => {
    const ctx = context(files, []);
    expect((await matchAutomations([event()], [], ctx)).candidates).toEqual([]);
    const unbound = await matchAutomations(
      [event({ subject: undefined })],
      [],
      ctx,
    );
    const plan = await planActions(unbound.candidates, ctx);
    expect(
      plan.actions.filter((a) => a.action === "move").map((a) => a.status),
    ).toEqual(["skipped", "skipped", "skipped", "skipped"]);
  });

  it("runs the JS escape hatch for conditions and actions (actions return built-in specs)", async () => {
    const jsFiles = [
      parse(`automations:
  - id: js
    label: js
    on: github.pr.*
    if: "js:./checks.mjs#isHotfix"
    do:
      - action: "js:./actions.mjs#custom"
        with: { label: "\${task.id}" }
`),
    ];
    const seen: unknown[] = [];
    const ctx = context(jsFiles, [task()], {
      "js:./checks.mjs#isHotfix": (vars) =>
        (vars as AutomationVariables).task?.branch === "widget",
      "js:./actions.mjs#custom": (input) => {
        seen.push(input);
        return [
          { action: "inbox", with: { title: "from js" } },
          { action: "move", with: { to: "waiting-on-reply" } },
        ];
      },
    });
    const matched = await matchAutomations([event()], [], ctx);
    const plan = await planActions(matched.candidates, ctx);
    expect(plan.actions.map((a) => [a.source, a.action, a.status])).toEqual([
      ["js:./actions.mjs#custom", "inbox", "run"],
      ["js:./actions.mjs#custom", "move", "run"],
    ]);
    expect(seen[0]).toMatchObject({
      with: { label: "t1" },
      task: { id: "t1" },
    });

    const failing = context(jsFiles, [task()], {
      "js:./checks.mjs#isHotfix": () => "yes",
    });
    const result = await matchAutomations([event()], [], failing);
    expect(result.candidates).toEqual([]);
    expect(result.warnings[0]?.message).toContain("must return a boolean");
  });
});

describe("addon validation", () => {
  const good = {
    dirName: "jira",
    manifest: {
      name: "jira",
      version: "1.0.0",
      provides: {
        sources: ["jira"],
        stages: [{ id: "jira-qa", label: "Jira QA" }],
      },
    },
    module: {
      default: { id: "jira", interval: 60_000, snapshot: async () => [] },
    },
    suggestedRules: "automations: []\n",
    problems: [],
  };

  it("loads a valid addon and lists its suggested automations without activating them", () => {
    const result = validateAddons(
      [good],
      new Set(["github"]),
      new Set(["review"]),
    );
    expect(result.problems).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.sources.map((s) => s.id)).toEqual(["jira"]);
    expect(result.infos[0]).toMatchObject({
      name: "jira",
      loaded: true,
      builtin: false,
      sources: [{ id: "jira", interval: 60_000 }],
      stages: [{ id: "jira-qa", label: "Jira QA" }],
      suggestedRules: "automations: []\n",
    });
  });

  it("reads the old provides.awaitingKinds as stages, with a deprecation warning", () => {
    const old = {
      ...good,
      manifest: {
        ...good.manifest,
        provides: {
          sources: ["jira"],
          awaitingKinds: [{ id: "jira-qa", label: "Jira QA" }],
        },
      },
    };
    const result = validateAddons(
      [old],
      new Set(["github"]),
      new Set(["review"]),
    );
    expect(result.problems).toEqual([]);
    expect(result.infos[0]?.stages).toEqual([
      { id: "jira-qa", label: "Jira QA" },
    ]);
    expect(result.infos[0]?.warnings).toEqual([
      expect.stringContaining("provides.awaitingKinds is deprecated"),
    ]);
    expect(result.warnings).toEqual([
      expect.stringContaining(
        "Addon jira: provides.awaitingKinds is deprecated",
      ),
    ]);
  });

  it("an addon stage may not shadow a built-in behavior", () => {
    const shadow = {
      ...good,
      manifest: {
        ...good.manifest,
        provides: { sources: ["jira"], stages: [{ id: "review", label: "R" }] },
      },
    };
    const result = validateAddons(
      [shadow],
      new Set(["github"]),
      new Set(["review"]),
    );
    expect(result.infos[0]?.loaded).toBe(false);
    expect(result.problems.join("\n")).toContain(
      'stage behavior "review" shadows an existing one',
    );
  });

  it("skips broken addons and addons that shadow a built-in id, without affecting the others", () => {
    const shadow = {
      ...good,
      dirName: "evil",
      manifest: {
        ...good.manifest,
        name: "evil",
        provides: { sources: ["github"] },
      },
      module: { default: { id: "github", snapshot: async () => [] } },
    };
    const broken = {
      dirName: "broken",
      problems: ["addon.json: Unexpected token"],
    };
    const noExport = {
      ...good,
      dirName: "empty",
      manifest: { ...good.manifest, name: "empty" },
      module: {},
    };
    const result = validateAddons(
      [shadow, broken, noExport, good],
      new Set(["github"]),
      new Set(["review"]),
    );
    expect(result.sources.map((s) => s.id)).toEqual(["jira"]);
    expect(result.infos.map((info) => [info.name, info.loaded])).toEqual([
      ["evil", false],
      ["broken", false],
      ["empty", false],
      ["jira", true],
    ]);
    expect(result.problems.join("\n")).toContain('source "github" shadows');
    expect(result.problems.join("\n")).toContain(
      'does not export source "jira"',
    );
  });
});
