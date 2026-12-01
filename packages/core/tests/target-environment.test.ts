// The target environment engine (engines/target-environment.ts), ported
// from PR Ops' target_env.py: `target-env:` parsing and alias
// normalization, then resolution to a repository's deploy environments.

import { describe, expect, it } from "vitest";
import type { DeploymentStageConfig } from "../src/contracts/model.js";
import {
  normalizeTargetEnvironment,
  pullRequestTargetEnvironment,
  resolveTargetEnvironment,
  targetEnvironmentFromBody,
  targetEnvironmentFromLabels,
  targetEnvironmentOverride,
  taskTargetEnvironment,
} from "../src/engines/target-environment.js";

const PIPELINE: DeploymentStageConfig[] = [
  { id: "staging", label: "Staging", hook: "version-endpoint" },
  { id: "pre", label: "Preprod deploy", hook: "version-endpoint" },
  { id: "prod", label: "Production", hook: "version-endpoint" },
];

describe("normalizing a target name (PR Ops' _normalize_env aliases)", () => {
  it.each([
    ["prod", "production"],
    ["Production", "production"],
    ["pre", "pre"],
    ["pre-prod", "pre"],
    ["PreProd", "pre"],
    ["pre prod", "pre"],
    ["stage", "staging"],
    ["staging", "staging"],
    ["non-prod", "staging"],
    ["nonprod", "staging"],
    ["non_prod", "staging"],
    ["none", "none"],
    [" NONE ", "none"],
  ])("%s → %s", (raw, name) => {
    expect(normalizeTargetEnvironment(raw)).toBe(name);
  });

  it("an unknown spelling is no name (PR Ops' regex never matched it)", () => {
    expect(normalizeTargetEnvironment("qa")).toBeUndefined();
    expect(normalizeTargetEnvironment("")).toBeUndefined();
  });
});

describe("the PR body tag", () => {
  it.each([
    ["target-env: staging", "staging"],
    ["Target-Env: prod", "production"],
    ["target_env: pre-prod", "pre"],
    ["target env : production", "production"],
    ["targetenv:none", "none"],
    ["Summary\n\ntarget-env: preprod\n\nmore", "pre"],
    ["target-env: non-prod", "staging"],
  ])("%j → %s", (body, name) => {
    expect(targetEnvironmentFromBody(body)).toBe(name);
  });

  it("the first tag wins; a tag needs a known name and a word boundary", () => {
    expect(
      targetEnvironmentFromBody("target-env: pre\ntarget-env: production"),
    ).toBe("pre");
    expect(targetEnvironmentFromBody("target-env: qa")).toBeUndefined();
    expect(targetEnvironmentFromBody("target-env: prodx")).toBeUndefined();
    expect(targetEnvironmentFromBody("deploys to staging")).toBeUndefined();
    expect(targetEnvironmentFromBody(undefined)).toBeUndefined();
  });
});

describe("labels", () => {
  it("reads target-env:<env>, target-env/<env> and target-env=<env>, normalized", () => {
    expect(targetEnvironmentFromLabels(["bug", "target-env:staging"])).toBe(
      "staging",
    );
    expect(targetEnvironmentFromLabels(["target-env/prod"])).toBe(
      "production",
    );
    expect(targetEnvironmentFromLabels(["Target Env = none"])).toBe("none");
    expect(
      targetEnvironmentFromLabels(["staging", "target-env:qa"]),
    ).toBeUndefined();
    expect(targetEnvironmentFromLabels(undefined)).toBeUndefined();
  });

  it("the body tag wins over a label", () => {
    expect(
      pullRequestTargetEnvironment({
        body: "target-env: pre",
        labels: ["target-env:none"],
      }),
    ).toBe("pre");
    expect(
      pullRequestTargetEnvironment({ body: "", labels: ["target-env:none"] }),
    ).toBe("none");
    expect(pullRequestTargetEnvironment({})).toBeUndefined();
  });
});

describe("resolving to a configured environment", () => {
  it("matches an id, a name the id or label stands for, or none", () => {
    expect(resolveTargetEnvironment("prod", PIPELINE)).toBe("prod");
    expect(resolveTargetEnvironment("production", PIPELINE)).toBe("prod");
    expect(resolveTargetEnvironment("pre-prod", PIPELINE)).toBe("pre");
    expect(resolveTargetEnvironment("non-prod", PIPELINE)).toBe("staging");
    expect(resolveTargetEnvironment("STAGING", PIPELINE)).toBe("staging");
    expect(resolveTargetEnvironment("none", PIPELINE)).toBe("none");
    expect(resolveTargetEnvironment("none", [])).toBe("none");
  });

  it("matches a label's word (`Preprod deploy`) and an id's word (`prod-eu`)", () => {
    const pipeline: DeploymentStageConfig[] = [
      { id: "canary", label: "Preprod deploy" },
      { id: "prod-eu", label: "EU" },
    ];
    expect(resolveTargetEnvironment("pre", pipeline)).toBe("canary");
    expect(resolveTargetEnvironment("production", pipeline)).toBe("prod-eu");
  });

  it("an environment's aliases map a name onto it before the id/label guess", () => {
    const pipeline: DeploymentStageConfig[] = [
      { id: "us", label: "US", aliases: ["staging"] },
      { id: "eu", label: "EU", aliases: ["production", "live"] },
      { id: "production-shadow", label: "Shadow" },
    ];
    expect(resolveTargetEnvironment("stage", pipeline)).toBe("us");
    expect(resolveTargetEnvironment("prod", pipeline)).toBe("eu");
    expect(resolveTargetEnvironment("live", pipeline)).toBe("eu");
  });

  it("matches nothing: undefined (the task then deploys through the whole pipeline)", () => {
    expect(
      resolveTargetEnvironment("pre", [{ id: "prod", label: "Production" }]),
    ).toBeUndefined();
    expect(resolveTargetEnvironment("production", [])).toBeUndefined();
    expect(resolveTargetEnvironment("qa", PIPELINE)).toBeUndefined();
    expect(resolveTargetEnvironment(undefined, PIPELINE)).toBeUndefined();
    expect(resolveTargetEnvironment("  ", PIPELINE)).toBeUndefined();
  });
});

describe("a task's effective target", () => {
  const pr = { number: 1, state: "merged" as const };

  it("the override wins over the PR's tag (PR Ops' manual override)", () => {
    expect(
      taskTargetEnvironment(
        { targetEnvironment: "none", pr: { ...pr, targetEnvironment: "pre" } },
        PIPELINE,
      ),
    ).toBe("none");
    expect(
      taskTargetEnvironment(
        { pr: { ...pr, targetEnvironment: "staging" } },
        PIPELINE,
      ),
    ).toBe("staging");
    expect(
      taskTargetEnvironment(
        { targetEnvironment: "prod", pr: { ...pr, targetEnvironment: "none" } },
        PIPELINE,
      ),
    ).toBe("prod");
  });

  it("none without either, or when nothing matches", () => {
    expect(taskTargetEnvironment({ pr }, PIPELINE)).toBeNull();
    expect(taskTargetEnvironment({}, PIPELINE)).toBeNull();
    expect(
      taskTargetEnvironment({ pr: { ...pr, targetEnvironment: "pre" } }, [
        { id: "prod", label: "Production" },
      ]),
    ).toBeNull();
  });
});

describe("validating an override", () => {
  it("stores the environment id it resolves to, or none", () => {
    expect(targetEnvironmentOverride("Production", PIPELINE)).toBe("prod");
    expect(targetEnvironmentOverride(" pre ", PIPELINE)).toBe("pre");
    expect(targetEnvironmentOverride("none", PIPELINE)).toBe("none");
  });

  it("without a pipeline keeps a known name; rejects anything else, naming the choices", () => {
    expect(targetEnvironmentOverride("prod", [])).toBe("production");
    expect(() => targetEnvironmentOverride("qa", [])).toThrow(
      'Unknown target environment "qa"; expected one of: none',
    );
    expect(() =>
      targetEnvironmentOverride("pre", [{ id: "prod", label: "Production" }]),
    ).toThrow('Unknown target environment "pre"; expected one of: none, prod');
  });
});
