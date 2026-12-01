// The agent-facing automations guide (`<stateDir>/automations/AGENTS.md`): it
// covers every built-in action and `with` field, every `task` field, the
// types / stages / phases vocabulary, the mandatory `label`, and its worked
// examples are valid files.

import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalAutomationsFileAccess } from "../src/access/local-automations-file-access.js";
import type {
  AutomationTaskView,
  StageMoveActionInput,
} from "../src/contracts/automations.js";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import {
  AUTOMATIONS_GUIDE_EXAMPLE_YAML,
  AUTOMATIONS_GUIDE_HEADER,
  AUTOMATIONS_GUIDE_MARKDOWN,
  AUTOMATIONS_GUIDE_TYPE_EXAMPLE_YAML,
  AUTOMATIONS_MANAGED_FILES,
  automationActionNames,
} from "../src/engines/automations/automations-guide.js";
import { AUTOMATIONS_SCHEMA } from "../src/engines/automations/automations-schema.js";

/** Every `AutomationTaskView` field (typecheck fails when one is added or removed). */
const TASK_FIELDS = {
  id: true,
  title: true,
  kind: true,
  phase: true,
  type: true,
  stage: true,
  stageInputs: true,
  environment: true,
  outcome: true,
  branch: true,
  repository: true,
  pr: true,
  parentTaskId: true,
  createdAt: true,
  phaseChangedAt: true,
} satisfies Record<keyof AutomationTaskView, true>;

/** Every `move` field (typecheck fails when one is added or removed). */
const MOVE_FIELDS = {
  to: true,
  input: true,
  environment: true,
  enter: true,
  outcome: true,
} satisfies Record<keyof StageMoveActionInput, true>;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("the automations guide", () => {
  it("starts with the managed header and covers actions, task fields, the move fields and the required label", () => {
    expect(AUTOMATIONS_GUIDE_MARKDOWN.split("\n")[0]).toBe(
      AUTOMATIONS_GUIDE_HEADER,
    );
    expect(AUTOMATIONS_GUIDE_HEADER).toBe(
      "<!-- Managed by Harbormaster: regenerated on every start. Do not edit; put your notes in YAML comments. -->",
    );
    expect(automationActionNames()).toEqual([
      "move",
      "inbox",
      "createTask",
      "message",
      "suggestReviewers",
    ]);
    const definitions = AUTOMATIONS_SCHEMA.definitions as unknown as Record<
      string,
      { properties: Record<string, unknown> }
    >;
    for (const action of automationActionNames()) {
      expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(`- \`${action}\`:`);
      for (const field of Object.keys(
        definitions[`${action}Input`]?.properties ?? {},
      )) {
        expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(`\`${field}\``);
      }
    }
    expect(Object.keys(definitions.moveInput?.properties ?? {}).sort()).toEqual(
      Object.keys(MOVE_FIELDS).sort(),
    );
    for (const field of Object.keys(TASK_FIELDS)) {
      expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(`\`task.${field}\``);
    }
    expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain("**`label` is required**");
    for (const variable of ["event", "facts.github", "repo", "js:./"]) {
      expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(variable);
    }
    for (const command of [
      "harbormaster automations list",
      "harbormaster automations check",
      "--task",
      "--replay",
      "harbormaster events --automation",
    ]) {
      expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(command);
    }
    expect(AUTOMATIONS_MANAGED_FILES).toEqual({
      "AGENTS.md": AUTOMATIONS_GUIDE_MARKDOWN,
      "CLAUDE.md": "@AGENTS.md\n",
    });
  });

  it("explains types, stages, phases, move.to, the new CEL fields and the retired names", () => {
    for (const text of [
      "**type**",
      "**stage**",
      "**phase**",
      "`general.yaml`",
      "`types/<id>.yaml`",
      "`legacy-repos/`",
      "`backlog` → `in-progress` → `waiting` → `done`",
      "exactly one** stage in `done`",
      "`repo.deployment.environments`",
      "`harbormaster.task.phaseChanged`",
      "`task.state`",
      "`task.awaiting`",
      "a phase id (`backlog` | `in-progress` | `waiting` | `done`)",
      "no stage <to> in type <type>",
      "the task's type file first",
    ]) {
      expect(AUTOMATIONS_GUIDE_MARKDOWN, text).toContain(text);
    }
    // The old vocabulary is not taught as current.
    for (const stale of [
      "to: awaiting",
      "kind: review",
      "`rules.yaml`",
      "harbormaster rules",
      "--rule",
    ]) {
      expect(AUTOMATIONS_GUIDE_MARKDOWN, stale).not.toContain(stale);
    }
  });

  it("ships worked examples (a General file and a type file) that load without problems", () => {
    expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(
      AUTOMATIONS_GUIDE_EXAMPLE_YAML,
    );
    expect(AUTOMATIONS_GUIDE_MARKDOWN).toContain(
      AUTOMATIONS_GUIDE_TYPE_EXAMPLE_YAML,
    );
    const general = parseAutomationFile({
      file: "general.yaml",
      path: "/automations/general.yaml",
      scope: { kind: "general" },
      text: AUTOMATIONS_GUIDE_EXAMPLE_YAML,
    });
    expect(general.problems).toEqual([]);
    expect(general.automations.map((entry) => entry.condition.kind)).toEqual([
      "cel",
      "cel",
    ]);
    const type = parseAutomationFile({
      file: "types/qa.yaml",
      path: "/automations/types/qa.yaml",
      scope: { kind: "type", typeId: "qa" },
      text: AUTOMATIONS_GUIDE_TYPE_EXAMPLE_YAML,
    });
    expect(type.problems).toEqual([]);
    expect(type.definition?.stages.map((stage) => stage.id)).toEqual([
      "backlog",
      "testing",
      "waiting-on-fix",
      "done",
    ]);
  });

  it("writeManaged overwrites stale files and leaves identical ones untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harbormaster-guide-"));
    roots.push(dir);
    const access = new LocalAutomationsFileAccess(dir);
    await writeFile(join(dir, "AGENTS.md"), "old notes\n");
    await access.writeManaged({ "AGENTS.md": "new\n", "CLAUDE.md": "c\n" });
    expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe("new\n");
    expect(await readFile(join(dir, "CLAUDE.md"), "utf8")).toBe("c\n");
    const before = (await stat(join(dir, "AGENTS.md"))).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await access.writeManaged({ "AGENTS.md": "new\n" });
    expect((await stat(join(dir, "AGENTS.md"))).mtimeMs).toBe(before);
  });
});
