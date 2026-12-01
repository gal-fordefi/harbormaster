// Engine: a task's target deploy environment (docs/pr-ops-port/target-env.md),
// ported from PR Ops' target_env.py. A PR says where its change has to land
// with a `target-env: <env>` line in its body (or a `target-env:<env>`
// label); the task may override it. The names are normalized with PR Ops'
// aliases (prod/production, pre/pre-prod/preprod, stage/staging/non-prod,
// none) and then resolved to one of the repository's configured deploy
// environments: by id, by an environment's `aliases`, or by an id/label that
// normalizes to the same name. `none` = the merged PR needs no deployment.
// Pure.

import type { DeploymentStageConfig, Task } from "../contracts/model.js";

/** A normalized target name (PR Ops' `VALID_ENVS`). */
export type TargetEnvironmentName = "production" | "pre" | "staging" | "none";

/** The target that means "no deployment to wait for". */
export const NO_DEPLOY_TARGET = "none";

/** Every normalized target name, for help texts and errors. */
export const TARGET_ENVIRONMENT_NAMES: readonly TargetEnvironmentName[] = [
  "production",
  "pre",
  "staging",
  "none",
];

const ALIASES: Readonly<Record<string, TargetEnvironmentName>> = {
  prod: "production",
  production: "production",
  pre: "pre",
  "pre-prod": "pre",
  preprod: "pre",
  stage: "staging",
  staging: "staging",
  "non-prod": "staging",
  nonprod: "staging",
  none: "none",
};

// Longer spellings first, so `pre-prod` is not read as `pre` + `-prod`.
const NAME_PATTERN =
  "non-prod|nonprod|pre-prod|preprod|production|prod|staging|stage|pre|none";

const BODY_TAG = new RegExp(
  `target[-_\\s]*env\\s*:\\s*(${NAME_PATTERN})\\b`,
  "i",
);

const LABEL_TAG = new RegExp(
  `^\\s*target[-_\\s]*env\\s*[:/=]\\s*(${NAME_PATTERN})\\s*$`,
  "i",
);

/** A spelling (`Prod`, `pre-prod`, `Non prod`) → its normalized name; `undefined` when it is none of them. */
export function normalizeTargetEnvironment(
  raw: string,
): TargetEnvironmentName | undefined {
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  return Object.hasOwn(ALIASES, key) ? ALIASES[key] : undefined;
}

/** The `target-env: <env>` tag in a PR body (the first one), normalized. */
export function targetEnvironmentFromBody(
  body: string | undefined,
): TargetEnvironmentName | undefined {
  const match = body ? BODY_TAG.exec(body) : null;
  return match?.[1] ? normalizeTargetEnvironment(match[1]) : undefined;
}

/** The first `target-env:<env>` (or `target-env/<env>`) label, normalized. */
export function targetEnvironmentFromLabels(
  labels: readonly string[] | undefined,
): TargetEnvironmentName | undefined {
  for (const label of labels ?? []) {
    const match = LABEL_TAG.exec(label);
    if (match?.[1]) return normalizeTargetEnvironment(match[1]);
  }
  return undefined;
}

/** What a PR asks for: its body tag wins over a label (PR Ops reads the body). */
export function pullRequestTargetEnvironment(pr: {
  body?: string;
  labels?: readonly string[];
}): TargetEnvironmentName | undefined {
  return (
    targetEnvironmentFromBody(pr.body) ?? targetEnvironmentFromLabels(pr.labels)
  );
}

type EnvironmentRef = Pick<DeploymentStageConfig, "id" | "label" | "aliases">;

/**
 * A requested target (an environment id, an alias, or a PR Ops name) → the
 * id of the repository environment it means, `"none"` for no deployment,
 * `undefined` when no configured environment matches.
 */
export function resolveTargetEnvironment(
  requested: string | undefined,
  environments: readonly EnvironmentRef[],
): string | undefined {
  const raw = requested?.trim().toLowerCase();
  if (!raw) return undefined;
  const name = normalizeTargetEnvironment(raw);
  if (name === NO_DEPLOY_TARGET) return NO_DEPLOY_TARGET;
  const byId = environments.find(
    (environment) => environment.id.toLowerCase() === raw,
  );
  if (byId) return byId.id;
  const byAlias = environments.find((environment) =>
    (environment.aliases ?? []).some((alias) => {
      const value = alias.trim().toLowerCase();
      return (
        value === raw ||
        (name !== undefined && normalizeTargetEnvironment(value) === name)
      );
    }),
  );
  if (byAlias) return byAlias.id;
  if (!name) return undefined;
  return environments.find(
    (environment) =>
      environmentName(environment.id) === name ||
      environmentName(environment.label) === name,
  )?.id;
}

/** The name an environment id or label stands for: the whole text, else its first word that is one (`Preprod deploy`, `prod-eu`). */
function environmentName(text: string): TargetEnvironmentName | undefined {
  const words = [text, ...text.split(/[^A-Za-z0-9]+/)];
  for (const word of words) {
    const name = normalizeTargetEnvironment(word);
    if (name && name !== NO_DEPLOY_TARGET) return name;
  }
  return undefined;
}

/**
 * The task's effective target environment id (`"none"` = no deployment),
 * `null` when it has none or it matches no configured environment (then the
 * task deploys through the whole pipeline, as without a target). The
 * task's own override wins over its PR's tag.
 */
export function taskTargetEnvironment(
  task: Pick<Task, "targetEnvironment" | "pr">,
  environments: readonly EnvironmentRef[],
): string | null {
  return (
    resolveTargetEnvironment(
      task.targetEnvironment ?? task.pr?.targetEnvironment,
      environments,
    ) ?? null
  );
}

/**
 * A user-given override → the value to store on the task (an environment id
 * or a normalized name); throws, naming the choices, when it means nothing
 * here.
 */
export function targetEnvironmentOverride(
  requested: string,
  environments: readonly EnvironmentRef[],
): string {
  const raw = requested.trim();
  const resolved = resolveTargetEnvironment(raw, environments);
  if (resolved === NO_DEPLOY_TARGET) return NO_DEPLOY_TARGET;
  if (resolved) return resolved;
  // Without a pipeline the names still mean something (none / the
  // environment-less production wait), so they are kept for later.
  const name = normalizeTargetEnvironment(raw);
  if (name && environments.length === 0) return name;
  const choices = [
    NO_DEPLOY_TARGET,
    ...environments.map((environment) => environment.id),
  ];
  throw new Error(
    `Unknown target environment "${raw}"; expected one of: ${choices.join(", ")}`,
  );
}
