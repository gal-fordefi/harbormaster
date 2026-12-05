// The structure-only CEL outline (engines/automations/outline.ts) and the automation
// condition view parseAutomationFile computes from it (docs/rules-page.md
// decision 5): ALL / ANY-OF groups split by the parser, leaves that are
// verbatim source slices (whitespace collapsed), never a re-print.

import { describe, expect, it } from "vitest";
import type { CelOutline } from "../src/contracts/automations.js";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import { defaultAutomationFiles } from "../src/engines/automations/default-files.js";
import {
  automationConditionView,
  outlineCel,
} from "../src/engines/automations/outline.js";

const all = (...items: Array<CelOutline | string>): CelOutline => ({
  kind: "all",
  items: items.map(node),
});
const any = (...items: Array<CelOutline | string>): CelOutline => ({
  kind: "any",
  items: items.map(node),
});
const node = (item: CelOutline | string): CelOutline =>
  typeof item === "string" ? { kind: "leaf", text: item } : item;

/** Every leaf's text, depth first. */
function leaves(outline: CelOutline): string[] {
  return outline.kind === "leaf"
    ? [outline.text]
    : outline.items.flatMap(leaves);
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** Each leaf is a slice of the (whitespace-collapsed) source, in source order. */
function expectVerbatimLeaves(source: string, outline: CelOutline): void {
  const flat = collapse(source);
  let from = 0;
  for (const text of leaves(outline)) {
    const at = flat.indexOf(text, from);
    expect(
      at,
      `leaf ${JSON.stringify(text)} is a slice of the source`,
    ).toBeGreaterThanOrEqual(0);
    from = at + text.length;
  }
}

describe("outlineCel", () => {
  const cases: Array<[string, string, CelOutline]> = [
    [
      "a single comparison is one leaf",
      'task.state == "working"',
      node('task.state == "working"'),
    ],
    [
      "an && chain is flattened into one ALL",
      "a && b && c",
      all("a", "b", "c"),
    ],
    [
      "an || chain is flattened into one ANY",
      "a || b || c",
      any("a", "b", "c"),
    ],
    [
      "a parenthesised || inside an && is a nested ANY",
      "a && (b || c) && d",
      all("a", any("b", "c"), "d"),
    ],
    [
      "&& binds tighter than || without parentheses",
      "a && b || c && d",
      any(all("a", "b"), all("c", "d")),
    ],
    [
      "nested groups three deep",
      "a || (b && (c || (d && e)))",
      any("a", all("b", any("c", all("d", "e")))),
    ],
    [
      "a parenthesised same-operator group stays its own group",
      "(a && b) && c",
      all(all("a", "b"), "c"),
    ],
    [
      "parentheses around single operands do not form groups",
      "(a) && (b) && c",
      all("a", "b", "c"),
    ],
    [
      "wrapping parentheses around the whole expression are dropped",
      "((a || b))",
      any("a", "b"),
    ],
    [
      "leaves keep their own parentheses (ranges widened to balance)",
      "(a + b) * c == 1 && !(x || y) && (p).q",
      all("(a + b) * c == 1", "!(x || y)", "(p).q"),
    ],
    [
      "calls, macros and ternaries are leaves",
      'size(xs) > 0 && xs.exists(x, x == "a && b") || (p ? q : r)',
      any(all("size(xs) > 0", 'xs.exists(x, x == "a && b")'), "p ? q : r"),
    ],
    [
      "parentheses inside string literals are not counted",
      'a == ")(" && (b || c == "(")',
      all('a == ")("', any("b", 'c == "("')),
    ],
    [
      "whitespace is collapsed outside strings, kept inside",
      'a  ==\n  "x  y"\n  &&\tb',
      all('a == "x  y"', "b"),
    ],
    [
      "parentheses inside comments are not counted",
      "a && // why (\n (b || c)",
      all("a", any("b", "c")),
    ],
    [
      "optional chaining is verbatim",
      'facts["v"].?stageId.orValue("") == task.awaiting.stageId && x',
      all('facts["v"].?stageId.orValue("") == task.awaiting.stageId', "x"),
    ],
  ];

  it.each(cases)("%s", (_name, source, expected) => {
    const outline = outlineCel(source);
    expect(outline).toEqual(expected);
    // Verbatim: ignoring whitespace, every leaf is a slice of the source, in order.
    const bare = (text: string) => text.replace(/\s+/g, "");
    let from = 0;
    for (const text of leaves(outline)) {
      const at = bare(source).indexOf(bare(text), from);
      expect(at).toBeGreaterThanOrEqual(0);
      from = at + bare(text).length;
    }
  });

  it("throws the parser's error for invalid CEL", () => {
    expect(() => outlineCel("task.state ==")).toThrow();
  });
});

describe("automationConditionView", () => {
  it("maps absent, js:, valid and invalid conditions", () => {
    expect(automationConditionView(undefined)).toEqual({ kind: "always" });
    expect(automationConditionView("js:./checks.mjs#isScratch")).toEqual({
      kind: "js",
      ref: "js:./checks.mjs#isScratch",
    });
    expect(automationConditionView("a || b")).toEqual({
      kind: "cel",
      source: "a || b",
      outline: any("a", "b"),
    });
    const invalid = automationConditionView("a && (b");
    expect(invalid).toMatchObject({ kind: "cel-invalid", source: "a && (b" });
    expect(invalid.kind === "cel-invalid" && invalid.error).toMatch(/\S/);
    expect(invalid.kind === "cel-invalid" && invalid.error).not.toContain("\n");
  });

  it("parseAutomationFile computes each automation's condition", () => {
    const file = parseAutomationFile({
      file: "general.yaml",
      path: "/state/automations/general.yaml",
      scope: { kind: "general" },
      text: `automations:
  - id: cel
    label: CEL
    on: a
    if: a && (b || c)
    do: [{ action: move, with: { to: in-progress } }]
  - id: js
    label: JS
    on: a
    if: "js:./checks.mjs#fn"
    do: [{ action: move, with: { to: in-progress } }]
  - id: always
    label: Always
    on: a
    do: [{ action: move, with: { to: in-progress } }]
`,
    });
    expect(file.problems).toEqual([]);
    expect(file.automations.map((automation) => automation.condition)).toEqual([
      {
        kind: "cel",
        source: "a && (b || c)",
        outline: all("a", any("b", "c")),
      },
      { kind: "js", ref: "js:./checks.mjs#fn" },
      { kind: "always" },
    ]);
  });

  it("an unparsable condition is cel-invalid (and the file reports it)", () => {
    const file = parseAutomationFile({
      file: "general.yaml",
      path: "/state/automations/general.yaml",
      scope: { kind: "general" },
      text: "automations:\n  - id: x\n    label: X\n    on: a\n    if: task.phase ==\n    do: [{ action: move, with: { to: in-progress } }]\n",
    });
    expect(file.automations).toEqual([]);
    expect(file.problems).toEqual([
      expect.stringMatching(
        /^general\.yaml:2: automation "x" has an invalid condition: \S/,
      ),
    ]);
  });
});

describe("the shipped default automations", () => {
  const prCareGuard = [
    "task.pr != null",
    'task.pr.role == "author"',
    "!task.hold",
    "facts.github.?blocked.orValue(false) != true",
  ];
  const expected: Record<string, CelOutline | undefined> = {
    "pr-merged-no-deploy": all(
      'task.targetEnvironment == "none"',
      "task.pr != null",
      'task.pr.role == "author"',
      '"state" in facts.github',
      'facts.github.state == "merged"',
      any(
        'task.phase == "in-progress"',
        'task.stage == "in-review"',
        'task.stage == "approved"',
        'task.stage == "deploying"',
      ),
    ),
    "pr-merged-enter-deploy": all(
      "task.pr != null",
      'task.pr.role == "author"',
      '"state" in facts.github',
      'facts.github.state == "merged"',
      'task.targetEnvironment != "none"',
      any(
        'task.phase == "in-progress"',
        'task.stage == "in-review"',
        'task.stage == "approved"',
      ),
    ),
    "review-changes-requested": all(
      any('task.stage == "in-review"', 'task.stage == "approved"'),
      "task.pr != null",
      'task.pr.role == "author"',
      '"state" in facts.github',
      'facts.github.state != "merged"',
      any(
        'facts.github.state == "draft"',
        all(
          'facts.github.reviewDecision == "changes_requested"',
          "facts.github.changesRequestedOnHead != false",
        ),
        "facts.github.humanFeedbackOnHead == true",
      ),
    ),
    "review-requested-enter-review": all(
      'task.phase == "in-progress"',
      "task.pr != null",
      'task.pr.role == "author"',
      '"state" in facts.github',
      'facts.github.state != "merged"',
      'facts.github.state != "draft"',
      '!(facts.github.reviewDecision == "changes_requested" && facts.github.changesRequestedOnHead != false)',
      "facts.github.humanFeedbackOnHead != true",
      "facts.prcare.?ciFailing.orValue(false) != true",
      any(
        "facts.github.reviewRequested == true",
        "facts.github.reviewSubmitted == true",
      ),
    ),
    "pr-approved": all(
      any('task.stage == "in-progress"', 'task.stage == "in-review"'),
      "task.pr != null",
      'task.pr.role == "author"',
      '"state" in facts.github',
      'facts.github.state != "merged"',
      'facts.github.state != "draft"',
      "facts.prcare.?ciFailing.orValue(false) != true",
      'facts.github.reviewDecision == "approved"',
    ),
    "suggest-reviewers": all(
      "task.pr != null",
      'task.pr.role == "author"',
      '"state" in facts.github',
      'facts.github.state == "open"',
      "facts.github.?reviewersRequested.orValue(true) == false",
    ),
    "pr-care-fix-ci": all("event.data.to != null", ...prCareGuard),
    "pr-care-resolve-conflicts": all("event.data.to != null", ...prCareGuard),
    "pr-care-review-threads": all("event.data.to != null", ...prCareGuard),
    "pr-care-ci-back-to-work": all(
      'task.phase == "waiting"',
      'task.stage != "deploying"',
      "facts.prcare.?ciFailing.orValue(false) == true",
      ...prCareGuard,
    ),
    "pr-care-ci-gave-up": all("event.data.to == true", "task != null"),
    "pr-care-conflicts-gave-up": all("event.data.to == true", "task != null"),
    "pr-care-threads-gave-up": all("event.data.to == true", "task != null"),
    "deploy-adopt-first-stage": all(
      'task.stage == "deploying"',
      any("task.environment == null", 'task.environment.id == "__production"'),
      "repo != null",
      "size(repo.deployment.environments) > 0",
    ),
    "deploy-land-target": all(
      'task.stage == "deploying"',
      "task.environment != null",
      'facts["version-endpoint"].?stageId.orValue("") == task.environment.id',
      'facts["version-endpoint"].?targetReached.orValue(false) == true',
    ),
    "deploy-advance-stage": all(
      'task.stage == "deploying"',
      "task.environment != null",
      'facts["version-endpoint"].?stageId.orValue("") == task.environment.id',
      'facts["version-endpoint"].?next.orValue(null) != null',
      'facts["version-endpoint"].?targetReached.orValue(false) != true',
    ),
    "deploy-land": all(
      'task.stage == "deploying"',
      "task.environment != null",
      'facts["version-endpoint"].?stageId.orValue("") == task.environment.id',
      'facts["version-endpoint"].?land.orValue(false) == true',
    ),
    "reviewer-author-activity": all(
      "task.pr != null",
      'task.pr.role == "reviewer"',
      'task.stage == "waiting-on-author"',
    ),
    "reviewer-pr-closed": all(
      "task.pr != null",
      'task.pr.role == "reviewer"',
      "event.data.to == true",
    ),
    "authored-pr-intake": undefined,
    "review-request-intake": undefined,
    "slack-reply-resume": all(
      'task.stage == "waiting-on-reply"',
      "event.data.to != null",
      '"latestReplyIsViewer" in facts.slack',
      "facts.slack.latestReplyIsViewer == false",
    ),
    "harbormaster-error-inbox": undefined,
    "jira-propose-review": {
      kind: "leaf",
      text: "facts.jira.?proposeReview.orValue(false) == true",
    },
    "jira-propose-done": {
      kind: "leaf",
      text: "facts.jira.?proposeDone.orValue(false) == true",
    },
  };

  const automations = Object.entries(defaultAutomationFiles()).flatMap(
    ([name, text]) =>
      parseAutomationFile({
        file: name,
        path: `/state/automations/${name}`,
        scope: name.startsWith("types/")
          ? {
              kind: "type",
              typeId: name.replace(/^types\//, "").replace(/\.yaml$/, ""),
            }
          : { kind: "general" },
        text,
      }).automations,
  );

  it("the table covers every shipped automation", () => {
    expect(automations.map((automation) => automation.id).sort()).toEqual(
      Object.keys(expected).sort(),
    );
  });

  it.each(
    automations.map((automation) => [automation.id, automation] as const),
  )(
    "%s outlines its condition from verbatim source slices",
    (id, automation) => {
      const outline = expected[id];
      if (outline === undefined) {
        expect(automation.if).toBeUndefined();
        expect(automation.condition).toEqual({ kind: "always" });
        return;
      }
      expect(automation.if).toBeDefined();
      expect(automation.condition).toEqual({
        kind: "cel",
        source: automation.if,
        outline,
      });
      expectVerbatimLeaves(automation.if ?? "", outline);
    },
  );
});
