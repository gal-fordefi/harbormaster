// Engine: the pure planner of the one-time rules → automations folder
// migration (docs/automations.md A10). The access layer reads the old
// `rules/` folder and writes what this returns; nothing here touches disk.
//
//   rules.yaml byte-equal to a shipped default     → the new default files
//   (any released DEFAULT_RULES_YAML, or a `movers` variant: only that
//   variant's automations)
//   rules.yaml otherwise                           → each rule translated
//   mechanically (translate.ts) into general.yaml; the built-in type files
//   are written from the defaults minus every default rule id the user's file
//   deleted or edited (an edited default stays in general.yaml, translated;
//   a deleted one is not re-added)
//   repos/**                                       → legacy-repos/ (listed,
//   never loaded)
//   a rule the translator cannot translate         → untranslated.yaml
//   (listed, never loaded), so the rest of general.yaml still loads; a file
//   that is not a rules list at all goes there whole and General gets the
//   shipped default

import { parseDocument } from "yaml";
import type {
  AutomationsMigrationPlan,
  LegacyRulesFolder,
} from "../../contracts/automations.js";
import {
  GENERAL_AUTOMATIONS_FILE,
  LEGACY_REPOS_DIR,
  typeFileName,
  UNTRANSLATED_AUTOMATIONS_FILE,
} from "./automation-files.js";
import {
  DEFAULT_GENERAL_HEADER,
  defaultAutomationBlocks,
  defaultAutomationFiles,
  defaultGeneralYaml,
  defaultTypeYaml,
} from "./default-files.js";
import {
  legacyDefaultRuleBlocks,
  shippedDefaultMovers,
} from "./legacy-defaults.js";
import { translateRulesYaml } from "./translate.js";

/** What the planner decided, for the plan's writer and for tests. */
export interface MigrationPlanResult {
  plan: AutomationsMigrationPlan;
  /** `rules.yaml` was byte-equal to a shipped default (or absent): the new defaults replace it. */
  defaultsReplaced: boolean;
  /** Default rule ids the user's file deleted. */
  deletedDefaults: string[];
  /** Default rule ids the user's file edited (kept in general.yaml, translated). */
  editedDefaults: string[];
  /** What the translator kept verbatim (empty when everything translated). */
  problems: string[];
  /**
   * Rules moved to `untranslated.yaml` (not loaded) because they could not be
   * translated; `["(the whole file)"]`-style entry when rules.yaml was not a
   * rules list at all. Empty when everything translated.
   */
  untranslated: Array<{ id: string; label?: string }>;
  /** The legacy per-repository files moved to `legacy-repos/` (new-folder-relative). */
  legacyRepoFiles: string[];
}

/** Rule ids the pre-rename defaults shipped (the new defaults keep them). */
function legacyDefaultRules(): Map<string, unknown> {
  const rules = new Map<string, unknown>();
  for (const block of legacyDefaultRuleBlocks()) {
    const list = parseDocument(`rules:\n${block.yaml}`).toJS() as {
      rules?: Array<{ id?: string }>;
    };
    for (const rule of list.rules ?? []) {
      if (rule.id) rules.set(rule.id, normalizeRule(rule));
    }
  }
  return rules;
}

/** A rule's meaningful content (whitespace in a folded condition does not count as an edit). */
function normalizeRule(rule: unknown): unknown {
  if (!rule || typeof rule !== "object") return rule;
  const {
    id,
    label,
    description,
    on,
    if: condition,
    do: actions,
  } = rule as Record<string, unknown>;
  return {
    id,
    label,
    description,
    on: Array.isArray(on) ? on : [on],
    if:
      typeof condition === "string"
        ? condition.replace(/\s+/g, " ").trim()
        : condition,
    do: actions,
  };
}

/** Plan the migration of the old rules folder. `date` is `YYYYMMDD`. */
export function planRulesMigration(
  legacy: LegacyRulesFolder,
  date: string,
): MigrationPlanResult {
  const legacyRepos: Record<string, string> = {};
  for (const repo of legacy.repos) {
    const relative = repo.file.replace(/^repos\//, "");
    legacyRepos[`${LEGACY_REPOS_DIR}/${relative}`] = repo.text;
  }
  const base = {
    deletedDefaults: [] as string[],
    editedDefaults: [] as string[],
    problems: [] as string[],
    untranslated: [] as Array<{ id: string; label?: string }>,
    legacyRepoFiles: Object.keys(legacyRepos),
  };
  const text = legacy.rulesYaml;

  // Absent, or byte-equal to a shipped default: the new defaults.
  const shipped = text === undefined ? undefined : shippedDefaultMovers(text);
  if (text === undefined || shipped) {
    return {
      ...base,
      plan: {
        date,
        files: defaultAutomationFiles(shipped ? { movers: shipped } : {}),
        legacyRepos,
      },
      defaultsReplaced: true,
    };
  }

  // Edited: translate what the user has, keep their defaults they edited,
  // and do not bring back the defaults they removed.
  const known = legacyDefaultRules();
  const userRules = userRuleList(text);
  const unedited = new Set<string>();
  const edited: string[] = [];
  if (userRules) {
    for (const rule of userRules) {
      const id = (rule as { id?: unknown }).id;
      if (typeof id !== "string" || !known.has(id)) continue;
      if (
        JSON.stringify(normalizeRule(rule)) === JSON.stringify(known.get(id))
      ) {
        unedited.add(id);
      } else {
        edited.push(id);
      }
    }
  }
  const present = new Set([...unedited, ...edited]);
  // Only meaningful when the file parsed as a rules list; otherwise nothing
  // can be said about deletions and the type files get their full defaults.
  const deleted = userRules
    ? [...known.keys()].filter((id) => !present.has(id))
    : [];
  const typeScoped = new Set(
    defaultAutomationBlocks()
      .filter((block) => block.scope !== "general")
      .map((block) => block.id),
  );
  // The type files supply the unedited defaults; they leave out what the
  // user deleted or edited, and the new automations that follow a deleted one.
  const exclude = new Set([
    ...[...edited, ...deleted].filter((id) => typeScoped.has(id)),
    ...defaultAutomationBlocks()
      .filter((block) => block.follows && deleted.includes(block.follows))
      .map((block) => block.id),
  ]);
  const dropIds = new Set([...unedited].filter((id) => typeScoped.has(id)));

  const files: Record<string, string> = {};
  for (const id of ["development", "review", "chat"]) {
    files[typeFileName(id)] = defaultTypeYaml(id, { exclude }) as string;
  }
  const note = `# Migrated from rules/rules.yaml (backup: rules.bak-${date}/). The default rules you had not changed now live in the type files (types/); everything else is here, translated.`;
  const asideNote = `# Rules from rules/rules.yaml the migration could not translate (backup: rules.bak-${date}/). This file is NOT loaded: fix each rule (see its "Migration:" comment), then move it into general.yaml or a type file.`;
  const translated = translateRulesYaml(text, {
    dropIds,
    header: `${DEFAULT_GENERAL_HEADER}#\n${note}`,
    splitUntranslatable: true,
    untranslatedHeader: asideNote,
  });
  let untranslated = translated.untranslated ?? [];
  if (translated.changed) {
    files[GENERAL_AUTOMATIONS_FILE] = translated.yaml;
    if (translated.untranslatedYaml !== undefined) {
      files[UNTRANSLATED_AUTOMATIONS_FILE] = translated.untranslatedYaml;
    }
  } else {
    // Not a rules list at all: the whole file goes aside as written and
    // General gets the shipped default, so nothing is half-loaded.
    files[GENERAL_AUTOMATIONS_FILE] = defaultGeneralYaml();
    files[UNTRANSLATED_AUTOMATIONS_FILE] =
      `${asideNote}\n# Not translated: ${translated.problems.join("; ")}\n${text}`;
    untranslated = [{ id: "rules.yaml", label: "the whole rules.yaml" }];
  }
  return {
    ...base,
    plan: { date, files, legacyRepos },
    defaultsReplaced: false,
    deletedDefaults: deleted,
    editedDefaults: edited,
    problems: translated.problems,
    untranslated,
  };
}

/** The rule objects of a rules file, `undefined` when it is not a parsable rules list. */
function userRuleList(text: string): unknown[] | undefined {
  const document = parseDocument(text);
  if (document.errors.length > 0) return undefined;
  const data = document.toJS() as { rules?: unknown } | null;
  return Array.isArray(data?.rules) ? data.rules : undefined;
}

/** The inbox item for rules the migration could not translate (they are off until fixed). */
export function untranslatedInboxText(
  rules: ReadonlyArray<{ id: string; label?: string }>,
): { title: string; body: string } {
  const names = rules.map((rule) => rule.label ?? rule.id).join(", ");
  const count = rules.length;
  return {
    title: `${count} rule${count === 1 ? "" : "s"} couldn't be translated and ${count === 1 ? "is" : "are"} off`,
    body: `The move to automations could not translate ${names}. ${count === 1 ? "It was" : "They were"} moved to automations/untranslated.yaml, which is not loaded; every other automation runs. Fix ${count === 1 ? "it" : "them"} there (see the "Migration:" comments), then move ${count === 1 ? "it" : "them"} into general.yaml or a type file.`,
  };
}

/** Marker text for the inbox item that tells the user about moved-aside per-repository files. */
export function legacyReposInboxText(files: readonly string[]): {
  title: string;
  body: string;
} {
  return {
    title: "Per-repository rules were moved aside",
    body: `Automations no longer have per-repository files. ${files.length} file${
      files.length === 1 ? " was" : "s were"
    } moved to automations/legacy-repos/ and are not loaded: ${files
      .map((file) => file.replace(`${LEGACY_REPOS_DIR}/`, ""))
      .join(", ")}. Copy what you still need into general.yaml or a type file.`,
  };
}
