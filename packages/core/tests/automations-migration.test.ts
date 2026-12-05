// biome-ignore-all lint/suspicious/noTemplateCurlyInString: automation templates are literal `${…}` strings.
// The one-time rules → automations folder migration (docs/automations.md
// A10): the pure planner (default-equal detection, edited / deleted
// defaults, legacy per-repository files) and the access layer that applies
// it (dated backup, atomic write, JS modules copied, idempotent).

import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { LocalAutomationsFileAccess } from "../src/access/local-automations-file-access.js";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import { defaultAutomationFiles } from "../src/engines/automations/default-files.js";
import {
  LEGACY_DEFAULT_RULES_YAML,
  legacyDefaultRulesYaml,
} from "../src/engines/automations/legacy-defaults.js";
import {
  legacyReposInboxText,
  planRulesMigration,
  untranslatedInboxText,
} from "../src/engines/automations/migration.js";

const ids = (yaml: string | undefined): string[] =>
  (
    (parseYaml(yaml ?? "") as { automations?: Array<{ id: string }> })
      .automations ?? []
  ).map((automation) => automation.id);

const parsed = (file: string, text: string) => {
  const result = parseAutomationFile({
    file,
    path: `/x/${file}`,
    scope: file.startsWith("types/")
      ? {
          kind: "type",
          typeId: file.replace(/^types\//, "").replace(/\.yaml$/, ""),
        }
      : { kind: "general" },
    text,
  });
  return result;
};

const plan = (
  rulesYaml: string | undefined,
  repos: Array<{ file: string; repositoryId: string; text: string }> = [],
) =>
  planRulesMigration(
    {
      dir: "/state/rules",
      ...(rulesYaml !== undefined ? { rulesYaml } : {}),
      repos,
    },
    "20261130",
  );

describe("planning the migration", () => {
  it("a rules.yaml byte-equal to the shipped default is replaced by the new defaults", () => {
    const result = plan(LEGACY_DEFAULT_RULES_YAML);
    expect(result.defaultsReplaced).toBe(true);
    expect(result.plan.files).toEqual(defaultAutomationFiles());
    expect(result.plan.date).toBe("20261130");
    expect(result.problems).toEqual([]);
    expect(ids(result.plan.files["types/development.yaml"])).toContain(
      "pr-approved",
    );
  });

  it("so is every `movers` variant, keeping only that variant's automations", () => {
    const byVariant = (
      movers: Array<"github-review" | "deployment-pipeline">,
    ) => plan(legacyDefaultRulesYaml(movers)).plan.files;
    expect(
      ids(byVariant(["deployment-pipeline"])["types/development.yaml"]),
    ).toEqual([
      "pr-merged-no-deploy",
      "pr-merged-enter-deploy",
      "deploy-adopt-first-stage",
      "deploy-land-target",
      "deploy-advance-stage",
      "deploy-land",
      "pr-care-fix-ci",
      "pr-care-ci-back-to-work",
      "pr-care-ci-gave-up",
      "pr-care-resolve-conflicts",
      "pr-care-conflicts-gave-up",
      "pr-care-review-threads",
      "pr-care-threads-gave-up",
      "jira-propose-review",
      "jira-propose-done",
    ]);
    expect(ids(byVariant(["github-review"])["types/review.yaml"])).toEqual([
      "reviewer-author-activity",
      "reviewer-pr-closed",
    ]);
    const none = byVariant([]);
    // Only the non-mover inbox automations (error monitor, Jira proposals) are left.
    expect(Object.values(none).flatMap(ids)).toEqual([
      "authored-pr-intake",
      "review-request-intake",
      "harbormaster-error-inbox",
      "jira-propose-review",
      "jira-propose-done",
    ]);
    expect(none).toEqual(defaultAutomationFiles({ movers: [] }));
  });

  it("an absent rules.yaml (only repos or nothing) gets the defaults", () => {
    const result = plan(undefined);
    expect(result.defaultsReplaced).toBe(true);
    expect(result.plan.files).toEqual(defaultAutomationFiles());
  });

  it("an edited file: unchanged defaults move to their types, an edited one stays in general.yaml translated, a deleted one is not re-added", () => {
    const doc = parseYaml(LEGACY_DEFAULT_RULES_YAML) as {
      rules: Array<Record<string, unknown>>;
    };
    expect(doc.rules).toHaveLength(9);
    // Edit "Needs changes", delete "Fully deployed", add a custom rule that uses the old names.
    const user = LEGACY_DEFAULT_RULES_YAML.replace(
      'facts.github.state == "draft" ||',
      'facts.github.state == "closed" ||',
    )
      .replace(
        /\n {2}# Deployed past the last stage[\s\S]*?do:\n {6}- action: move\n {8}with: \{ to: done \}\n/,
        "\n",
      )
      .concat(`  # my own
  - id: mine
    label: Mine
    on: harbormaster.task.stateChanged
    if: task.state == "awaiting" && task.awaiting.kind == "slack"
    do:
      - action: move
        with: { to: awaiting, kind: review }
`);
    expect(user).not.toContain("id: deploy-land");
    const result = plan(user);
    expect(result.defaultsReplaced).toBe(false);
    expect(result.editedDefaults).toEqual(["review-changes-requested"]);
    expect(result.deletedDefaults).toEqual(["deploy-land"]);
    expect(result.problems).toEqual([]);

    const files = result.plan.files;
    expect(ids(files["types/development.yaml"])).toEqual([
      "pr-merged-no-deploy",
      "pr-merged-enter-deploy",
      "review-requested-enter-review",
      "pr-approved",
      "suggest-reviewers",
      "deploy-adopt-first-stage",
      "deploy-advance-stage",
      "pr-care-fix-ci",
      "pr-care-ci-back-to-work",
      "pr-care-ci-gave-up",
      "pr-care-resolve-conflicts",
      "pr-care-conflicts-gave-up",
      "pr-care-review-threads",
      "pr-care-threads-gave-up",
      "jira-propose-review",
      "jira-propose-done",
    ]);
    expect(ids(files["types/review.yaml"])).toEqual([
      "reviewer-author-activity",
      "reviewer-pr-closed",
    ]);
    expect(ids(files["types/chat.yaml"])).toEqual([]);
    // General: the edited default (translated), the inbox rule, the custom rule (translated).
    expect(ids(files["general.yaml"])).toEqual([
      "review-changes-requested",
      "review-requested-inbox",
      "mine",
    ]);
    const general = files["general.yaml"] as string;
    expect(general).toContain("# my own");
    expect(general).toContain(
      "Migrated from rules/rules.yaml (backup: rules.bak-20261130/)",
    );
    expect(general).not.toContain("Harbormaster rules: event");
    const mine = (
      parseYaml(general) as { automations: Array<Record<string, unknown>> }
    ).automations.find((automation) => automation.id === "mine");
    expect(mine).toMatchObject({
      on: "harbormaster.task.phaseChanged",
      if: 'task.phase == "waiting" && task.stage == "waiting-on-reply"',
      do: [{ action: "move", with: { to: "in-review" } }],
    });
    // Every file written loads cleanly.
    for (const [file, text] of Object.entries(files)) {
      expect(parsed(file, text).problems, file).toEqual([]);
    }
  });

  it("whitespace-only changes to a default are not an edit", () => {
    const reflowed = LEGACY_DEFAULT_RULES_YAML.replace(
      'task.pr != null && task.pr.role == "author" &&\n      "state" in facts.github && facts.github.state == "merged" &&',
      'task.pr != null && task.pr.role == "author" && "state" in facts.github &&\n      facts.github.state == "merged" &&',
    );
    expect(reflowed).not.toBe(LEGACY_DEFAULT_RULES_YAML);
    const result = plan(reflowed);
    expect(result.defaultsReplaced).toBe(false);
    expect(result.editedDefaults).toEqual([]);
    expect(result.deletedDefaults).toEqual([]);
    expect(ids(result.plan.files["types/development.yaml"])).toContain(
      "pr-merged-enter-deploy",
    );
    // Only the inbox rule (a General default) stays in general.yaml.
    expect(ids(result.plan.files["general.yaml"])).toEqual([
      "review-requested-inbox",
    ]);
  });

  it("a rules.yaml that is not valid goes aside whole: General gets its shipped default and loads, the type files their defaults", () => {
    const result = plan("rules: [\n");
    expect(result.defaultsReplaced).toBe(false);
    expect(result.problems).toEqual([
      expect.stringContaining("not valid YAML"),
    ]);
    expect(result.untranslated).toEqual([
      { id: "rules.yaml", label: "the whole rules.yaml" },
    ]);
    const aside = result.plan.files["untranslated.yaml"] as string;
    expect(aside).toContain("rules: [");
    expect(aside).toContain("NOT loaded");
    expect(result.plan.files["general.yaml"]).toBe(
      defaultAutomationFiles()["general.yaml"],
    );
    expect(
      parsed("general.yaml", result.plan.files["general.yaml"] as string)
        .problems,
    ).toEqual([]);
    expect(result.plan.files["types/development.yaml"]).toBe(
      defaultAutomationFiles()["types/development.yaml"],
    );
  });

  it("an untranslatable rule goes to untranslated.yaml (not loaded) and the rest of General still loads", () => {
    const result = plan(`rules:
  - id: odd
    label: Odd
    on: github.pr.*
    if: task.state + "x" == "y"
    do: [{ action: move, with: { to: done } }]
  - id: fine
    label: Fine
    on: github.pr.*
    if: task.state == "working"
    do: [{ action: move, with: { to: done } }]
`);
    expect(result.problems).toEqual([
      'automation "odd": cannot translate this use of task.state',
    ]);
    expect(result.untranslated).toEqual([{ id: "odd", label: "Odd" }]);
    const general = result.plan.files["general.yaml"] as string;
    expect(general).not.toContain('task.state + "x"');
    const loaded = parsed("general.yaml", general);
    expect(loaded.problems).toEqual([]);
    expect(loaded.automations.map((automation) => automation.id)).toEqual([
      "fine",
    ]);
    const aside = result.plan.files["untranslated.yaml"] as string;
    expect(aside).toContain('task.state + "x"');
    expect(aside).toContain(
      "Migration: cannot translate this use of task.state",
    );
    expect(aside).toContain("NOT loaded");
    expect(aside).not.toContain("id: fine");
    const note = untranslatedInboxText(result.untranslated);
    expect(note.title).toBe("1 rule couldn't be translated and is off");
    expect(note.body).toContain("Odd");
    expect(note.body).toContain("automations/untranslated.yaml");
    // The user had no defaults: the type files get none of theirs back (they were "deleted"), only the automations rules never had.
    expect(ids(result.plan.files["types/development.yaml"])).toEqual([
      "pr-approved",
      "suggest-reviewers",
      "pr-care-fix-ci",
      "pr-care-ci-back-to-work",
      "pr-care-ci-gave-up",
      "pr-care-resolve-conflicts",
      "pr-care-conflicts-gave-up",
      "pr-care-review-threads",
      "pr-care-threads-gave-up",
      "jira-propose-review",
      "jira-propose-done",
    ]);
  });

  it("when every rule translates there is no untranslated.yaml", () => {
    const result = plan(`rules:
  - id: fine
    label: Fine
    on: github.pr.*
    do: [{ action: move, with: { to: working } }]
`);
    expect(result.untranslated).toEqual([]);
    expect(result.plan.files).not.toHaveProperty("untranslated.yaml");
  });

  it("per-repository files move to legacy-repos/ and are listed for one Other inbox item", () => {
    const result = plan(LEGACY_DEFAULT_RULES_YAML, [
      {
        file: "repos/github.com/acme/api.yaml",
        repositoryId: "github.com/acme/api",
        text: "rules: []\n",
      },
      { file: "repos/solo.yaml", repositoryId: "solo", text: "rules: []\n" },
    ]);
    expect(result.plan.legacyRepos).toEqual({
      "legacy-repos/github.com/acme/api.yaml": "rules: []\n",
      "legacy-repos/solo.yaml": "rules: []\n",
    });
    expect(result.legacyRepoFiles).toEqual([
      "legacy-repos/github.com/acme/api.yaml",
      "legacy-repos/solo.yaml",
    ]);
    const note = legacyReposInboxText(result.legacyRepoFiles);
    expect(note.title).toBe("Per-repository rules were moved aside");
    expect(note.body).toContain(
      "2 files were moved to automations/legacy-repos/",
    );
    expect(note.body).toContain("github.com/acme/api.yaml, solo.yaml");
    expect(legacyReposInboxText(["legacy-repos/a.yaml"]).body).toContain(
      "1 file was moved",
    );
  });
});

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function stateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harbormaster-migrate-"));
  roots.push(dir);
  return dir;
}

async function tree(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory())
      files.push(...(await tree(join(dir, entry.name), `${path}/`)));
    else files.push(path);
  }
  return files;
}

describe("applying the migration (access layer)", () => {
  async function legacyFolder(root: string): Promise<void> {
    const rules = join(root, "rules");
    await mkdir(join(rules, "repos", "github.com", "acme"), {
      recursive: true,
    });
    await writeFile(join(rules, "rules.yaml"), LEGACY_DEFAULT_RULES_YAML);
    await writeFile(
      join(rules, "repos", "github.com", "acme", "api.yaml"),
      "rules: []\n",
    );
    await writeFile(
      join(rules, "checks.mjs"),
      "export const isHotfix = () => true;\n",
    );
    await writeFile(join(rules, "AGENTS.md"), "old guide\n");
    await writeFile(join(rules, "CLAUDE.md"), "@AGENTS.md\n");
  }

  it("reads the old folder, writes a dated backup and the new folder, copies JS modules, leaves rules/ alone", async () => {
    const root = await stateDir();
    await legacyFolder(root);
    const access = new LocalAutomationsFileAccess(
      join(root, "automations"),
      join(root, "rules"),
    );
    const legacy = await access.readLegacyFolder();
    expect(legacy).toMatchObject({
      dir: join(root, "rules"),
      rulesYaml: LEGACY_DEFAULT_RULES_YAML,
      repos: [
        {
          file: "repos/github.com/acme/api.yaml",
          repositoryId: "github.com/acme/api",
          text: "rules: []\n",
        },
      ],
    });
    const result = planRulesMigration(legacy as never, "20261130");
    const done = await access.migrateLegacyFolder(result.plan);
    expect(done).toEqual({
      backup: "rules.bak-20261130",
      legacyRepos: ["legacy-repos/github.com/acme/api.yaml"],
    });

    // The backup is a full copy, kept forever.
    expect(await tree(join(root, "rules.bak-20261130"))).toEqual([
      "AGENTS.md",
      "checks.mjs",
      "CLAUDE.md",
      "repos/github.com/acme/api.yaml",
      "rules.yaml",
    ]);
    // The new folder: shipped files, legacy repos, the JS module; no rules.yaml, no old guide.
    expect(await tree(join(root, "automations"))).toEqual([
      "checks.mjs",
      "general.yaml",
      "legacy-repos/github.com/acme/api.yaml",
      "types/chat.yaml",
      "types/development.yaml",
      "types/review.yaml",
    ]);
    expect(
      await readFile(
        join(root, "automations", "types", "development.yaml"),
        "utf8",
      ),
    ).toBe(defaultAutomationFiles()["types/development.yaml"]);
    expect(
      await readFile(join(root, "automations", "checks.mjs"), "utf8"),
    ).toContain("isHotfix");
    // The old folder is never deleted.
    expect(await tree(join(root, "rules"))).toContain("rules.yaml");
    expect(
      (await readdir(root)).filter((name) => name.includes("migrating")),
    ).toEqual([]);

    // Loadable as written by readFiles: legacy repos are listed with their scope.
    const files = await access.readFiles();
    expect(files.map((file) => [file.file, file.scope.kind])).toEqual([
      ["general.yaml", "general"],
      ["types/chat.yaml", "type"],
      ["types/development.yaml", "type"],
      ["types/review.yaml", "type"],
      ["legacy-repos/github.com/acme/api.yaml", "legacy-repo"],
    ]);

    // Idempotent: nothing to migrate once automations/ exists.
    expect(await access.readLegacyFolder()).toBeUndefined();
    expect(await access.migrateLegacyFolder(result.plan)).toBeUndefined();
    expect(await tree(join(root, "automations"))).toHaveLength(6);
  });

  it("a second day's migration never overwrites an earlier backup", async () => {
    const root = await stateDir();
    await legacyFolder(root);
    await mkdir(join(root, "rules.bak-20261130"));
    await writeFile(join(root, "rules.bak-20261130", "keep.txt"), "mine");
    const access = new LocalAutomationsFileAccess(
      join(root, "automations"),
      join(root, "rules"),
    );
    const legacy = await access.readLegacyFolder();
    const done = await access.migrateLegacyFolder(
      planRulesMigration(legacy as never, "20261130").plan,
    );
    expect(done?.backup).toBe("rules.bak-20261130-2");
    expect(
      await readFile(join(root, "rules.bak-20261130", "keep.txt"), "utf8"),
    ).toBe("mine");
  });

  it("nothing to migrate without a rules/ folder, or without a legacy dir", async () => {
    const root = await stateDir();
    expect(
      await new LocalAutomationsFileAccess(
        join(root, "automations"),
        join(root, "rules"),
      ).readLegacyFolder(),
    ).toBeUndefined();
    expect(
      await new LocalAutomationsFileAccess(
        join(root, "automations"),
      ).readLegacyFolder(),
    ).toBeUndefined();
  });

  it("writeDefaults reports what it created and never overwrites", async () => {
    const root = await stateDir();
    const access = new LocalAutomationsFileAccess(join(root, "automations"));
    expect(
      await access.writeDefaults({
        "general.yaml": "a\n",
        "types/x.yaml": "b\n",
      }),
    ).toEqual(["general.yaml", "types/x.yaml"]);
    await writeFile(join(root, "automations", "general.yaml"), "edited\n");
    expect(
      await access.writeDefaults({
        "general.yaml": "a\n",
        "types/y.yaml": "c\n",
      }),
    ).toEqual(["types/y.yaml"]);
    expect(
      await readFile(join(root, "automations", "general.yaml"), "utf8"),
    ).toBe("edited\n");
    expect(await access.existing(["general.yaml", "types/z.yaml"])).toEqual([
      "general.yaml",
    ]);
    await expect(
      access.writeDefaults({ "../escape.yaml": "x" }),
    ).rejects.toThrow("outside the automations directory");
  });
});
