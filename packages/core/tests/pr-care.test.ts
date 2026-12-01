// PR care (docs/pr-ops-port/pr-care.md): the pure engine (edges, attempt
// caps, retries, hold / blocked eligibility), blocker matching, the
// `prcare` source over this tick's github / harbormaster facts, and the
// shipped automations evaluated against synthetic `prcare` events.

import { describe, expect, it } from "vitest";
import type {
  AutomationFile,
  CloudEvent,
  Snapshot,
  SourceContext,
} from "../src/contracts/automations.js";
import type { Task } from "../src/contracts/model.js";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import { defaultAutomationFiles } from "../src/engines/automations/default-files.js";
import {
  type EvaluationContext,
  matchAutomations,
  planActions,
} from "../src/engines/automations/evaluation.js";
import { resolveTaskTypes } from "../src/engines/automations/type-registry.js";
import { toAutomationTaskView } from "../src/engines/automations/views.js";
import {
  blockerLines,
  type PrCareObservation,
  type PrCareTaskState,
  prCareSettings,
  stepPrCare,
} from "../src/engines/pr-care.js";
import {
  prCareObservation,
  prCareSource,
} from "../src/engines/sources/pr-care-source.js";

const settings = prCareSettings({});
const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes, 0));

const observation = (
  overrides: Partial<PrCareObservation> = {},
): PrCareObservation => ({
  eligible: true,
  headSha: "h1",
  failingChecks: [],
  checks: "success",
  mergeable: "mergeable",
  untouchedThreads: 0,
  agent: "idle",
  ...overrides,
});

/** Steps through observations (one per minute), returning every step. */
function run(observations: PrCareObservation[], minutesApart = 1) {
  let state: PrCareTaskState | undefined;
  return observations.map((entry, index) => {
    const step = stepPrCare(state, entry, settings, at(index * minutesApart));
    state = step.state;
    return step;
  });
}

const failing = (overrides: Partial<PrCareObservation> = {}) =>
  observation({ failingChecks: ["test"], checks: "failure", ...overrides });

describe("PR care settings and blockers", () => {
  it("fills in defaults (2 nudges, 10 minutes) and takes valid overrides", () => {
    expect(prCareSettings({})).toEqual({
      maxAttemptsPerHead: 2,
      retryAfterMs: 600_000,
    });
    expect(
      prCareSettings({ maxAttemptsPerHead: 0, retryAfterMinutes: 1 }),
    ).toEqual({ maxAttemptsPerHead: 0, retryAfterMs: 60_000 });
    expect(prCareSettings({ maxAttemptsPerHead: -1 }).maxAttemptsPerHead).toBe(
      2,
    );
  });

  it("matches PR Ops' blocker lines in the title and body, case-insensitively", () => {
    expect(
      blockerLines(
        "WIP: widgets",
        "Intro\n  Blocked on #12 landing\nDo **not** merge before Friday\r\nDraft until review\nfine",
      ),
    ).toEqual([
      "Blocked on #12 landing",
      "Do **not** merge before Friday",
      "Draft until review",
    ]);
    expect(blockerLines("DO NOT MERGE", "")).toEqual(["DO NOT MERGE"]);
    expect(blockerLines("Unblocked online", "do merge this")).toEqual([]);
    // A user pattern that is not a valid regex matches as plain text.
    expect(blockerLines("hold (", "", ["hold ("])).toEqual(["hold ("]);
    expect(
      blockerLines(
        "",
        "blocked on a\nblocked on b\nblocked on c\nblocked on d\nblocked on e",
      ),
    ).toHaveLength(4);
  });
});

describe("stepPrCare", () => {
  it("records a baseline on first sight, then nudges on the edge (CI)", () => {
    const [first, second, third] = run([failing(), failing(), failing()]);
    expect(first?.nudged).toEqual([]);
    expect(first?.facts).toMatchObject({
      ciFailing: false,
      ciAttempts: 0,
      ciNudgedAt: null,
    });
    expect(second?.nudged).toEqual(["ci"]);
    expect(second?.facts).toMatchObject({
      ciFailing: true,
      ciAttempts: 1,
      ciNudgedAt: at(1).toISOString(),
      cap: 2,
      headSha: "h1",
    });
    // Still failing, but the agent never took the nudge: no pile-up.
    expect(third?.nudged).toEqual([]);
  });

  it("retries only after the agent worked and stopped, past retryAfter; past the cap it gives up once", () => {
    const steps = run(
      [
        failing(), // 0: baseline
        failing(), // 10: nudge 1
        failing({ agent: "working" }), // 20: took it
        failing({ agent: "idle" }), // 30: idle, 20 min since nudge: nudge 2
        failing({ agent: "working" }), // 40
        failing({ agent: "your-move" }), // 50: cap reached: gave up
        failing({ agent: "working" }), // 60
        failing({ agent: "idle" }), // 70: nothing more on this head
      ],
      10,
    );
    expect(steps.map((step) => step.nudged)).toEqual([
      [],
      ["ci"],
      [],
      ["ci"],
      [],
      [],
      [],
      [],
    ]);
    expect(steps.map((step) => step.gaveUp)).toEqual([
      [],
      [],
      [],
      [],
      [],
      ["ci"],
      [],
      [],
    ]);
    expect(steps.at(-1)?.facts).toMatchObject({
      ciAttempts: 2,
      ciGaveUp: true,
    });
  });

  it("waits retryAfter before a retry", () => {
    const steps = run([
      failing(),
      failing(), // 1: nudge
      failing({ agent: "working" }),
      failing({ agent: "idle" }), // 3: only 2 minutes after the nudge
    ]);
    expect(steps[3]?.nudged).toEqual([]);
  });

  it("a new head resets the counts; a cap of 0 gives up on the first edge", () => {
    const steps = run([
      failing(),
      failing(), // nudge 1 on h1
      failing({ headSha: "h2", failingChecks: [], checks: "pending" }),
      failing({ headSha: "h2" }), // fails again on h2: edge, attempt 1 again
    ]);
    expect(steps[3]?.nudged).toEqual(["ci"]);
    expect(steps[3]?.facts).toMatchObject({ headSha: "h2", ciAttempts: 1 });

    let state = stepPrCare(
      undefined,
      failing(),
      { ...settings, maxAttemptsPerHead: 0 },
      at(0),
    ).state;
    const capped = stepPrCare(
      state,
      failing(),
      { ...settings, maxAttemptsPerHead: 0 },
      at(1),
    );
    state = capped.state;
    expect(capped.nudged).toEqual([]);
    expect(capped.gaveUp).toEqual(["ci"]);
  });

  it("a held or blocked (ineligible) task is never nudged; releasing it is an edge", () => {
    const steps = run([
      failing({ eligible: false }),
      failing({ eligible: false }),
      failing({ eligible: true }),
    ]);
    expect(steps[1]?.nudged).toEqual([]);
    expect(steps[1]?.facts).toMatchObject({
      eligible: false,
      ciFailing: false,
    });
    expect(steps[2]?.nudged).toEqual(["ci"]);
  });

  it("conflicts suppress CI (GitHub runs no checks); more untouched threads nudge again", () => {
    const conflicted = run([
      failing({ mergeable: "conflicting" }),
      failing({ mergeable: "conflicting" }),
    ]);
    expect(conflicted[1]?.nudged).toEqual(["conflict"]);
    expect(conflicted[1]?.facts).toMatchObject({
      conflicting: true,
      ciFailing: false,
    });

    const threads = run([
      observation({ untouchedThreads: 1 }),
      observation({ untouchedThreads: 1 }), // edge
      observation({ untouchedThreads: 1 }),
      observation({ untouchedThreads: 3 }), // a reviewer added two
    ]);
    expect(threads.map((step) => step.nudged)).toEqual([
      [],
      ["threads"],
      [],
      ["threads"],
    ]);
    expect(threads[3]?.facts).toMatchObject({
      threadsUntouched: 3,
      threadsAttempts: 2,
    });
  });
});

const REPO = "github.com/acme/widgets";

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
    repositoryId: REPO,
    branch: "widget",
    pr: {
      number: 7,
      url: `https://${REPO}/pull/7`,
      state: "open",
      role: "author",
    },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const githubFacts = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  url: `https://${REPO}/pull/7`,
  state: "open",
  reviewDecision: null,
  changesRequestedOnHead: null,
  humanFeedbackOnHead: null,
  reviewRequested: false,
  reviewSubmitted: false,
  headSha: "h1",
  checks: "failure",
  viewerIsAuthor: true,
  mergeable: "mergeable",
  failingChecks: ["lint", "test"],
  failingRunIds: ["42"],
  unresolvedThreadsUntouched: 0,
  blocked: false,
  ...overrides,
});

describe("prcare source", () => {
  it("eligibility: an open author PR on a started task, not held, not blocked", () => {
    const view = (overrides: Partial<Task> = {}) =>
      toAutomationTaskView(task(overrides));
    expect(prCareObservation(view(), githubFacts()).eligible).toBe(true);
    expect(
      prCareObservation(
        view({ phase: "waiting", stage: "in-review" }),
        githubFacts({ state: "draft" }),
      ).eligible,
    ).toBe(true);
    expect(
      prCareObservation(view({ hold: true }), githubFacts()).eligible,
    ).toBe(false);
    expect(
      prCareObservation(view(), githubFacts({ blocked: true })).eligible,
    ).toBe(false);
    expect(
      prCareObservation(view(), githubFacts({ state: "merged" })).eligible,
    ).toBe(false);
    expect(
      prCareObservation(view(), githubFacts({ viewerIsAuthor: false }))
        .eligible,
    ).toBe(false);
    expect(
      prCareObservation(
        view({ pr: { number: 7, role: "reviewer" } }),
        githubFacts(),
      ).eligible,
    ).toBe(false);
    expect(
      prCareObservation(
        view({ phase: "backlog", stage: "backlog", state: "backlog" }),
        githubFacts(),
      ).eligible,
    ).toBe(false);
    expect(
      prCareObservation(view(), githubFacts(), { agent: "working" }).agent,
    ).toBe("working");
  });

  function sourceContext(
    tasks: Task[],
    facts: Record<string, Record<string, Record<string, unknown>>>,
    overrides: Partial<SourceContext> = {},
  ) {
    const cursors: unknown[] = [];
    const ctx: SourceContext = {
      now: () => at(0),
      tasks: tasks.map(toAutomationTaskView),
      repositories: [],
      settings: {},
      previous: [],
      cursor: undefined,
      setCursor: (cursor) => cursors.push(cursor),
      services: {
        github: {
          observed: (id) =>
            facts.github?.[`task/${id}`]
              ? { status: { number: 7 } as never }
              : undefined,
          containsCommit: async () => false,
          commitLog: async () => [],
        },
        http: { fetchText: async () => "" },
      },
      warn: () => {},
      factsOf: (source, subject) => facts[source]?.[subject],
      ...overrides,
    };
    return { ctx, cursors };
  }

  it("steps each observed task from this tick's facts and keeps its state in the cursor", async () => {
    const facts = {
      github: { "task/t1": githubFacts() },
      harbormaster: { "task/t1": { agent: "idle" } },
    };
    const first = sourceContext([task()], facts);
    const baseline = (await prCareSource.snapshot?.(first.ctx)) ?? [];
    expect(baseline).toEqual([
      {
        subject: "task/t1",
        entity: "pr",
        facts: expect.objectContaining({ ciFailing: false, ciAttempts: 0 }),
      },
    ]);
    const cursor = first.cursors.at(-1);
    const second = sourceContext([task()], facts, {
      cursor,
      previous: baseline,
      now: () => at(1),
    });
    const snapshots = (await prCareSource.snapshot?.(second.ctx)) ?? [];
    expect(snapshots[0]?.facts).toMatchObject({
      ciFailing: true,
      ciAttempts: 1,
      ciNudgedAt: at(1).toISOString(),
    });

    // Not observed this tick (lookup failed): stale, the cursor keeps its state.
    const third = sourceContext(
      [task()],
      {},
      {
        cursor: second.cursors.at(-1),
        previous: snapshots as Snapshot[],
      },
    );
    expect(await prCareSource.snapshot?.(third.ctx)).toEqual([
      { subject: "task/t1", entity: "pr", facts: {}, stale: true },
    ]);
    expect(third.cursors.at(-1)).toEqual(second.cursors.at(-1));
  });
});

describe("the shipped PR care automations", () => {
  const files: AutomationFile[] = Object.entries(defaultAutomationFiles()).map(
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
      }),
  );
  const TYPES = resolveTaskTypes([]);

  const prcare = (overrides: Record<string, unknown> = {}) => ({
    eligible: true,
    headSha: "h1",
    cap: 2,
    ciFailing: true,
    conflicting: false,
    threadsUntouched: 0,
    ciAttempts: 1,
    ciNudgedAt: "2026-01-01T00:01:00Z",
    ciGaveUp: false,
    conflictAttempts: 0,
    conflictNudgedAt: null,
    conflictGaveUp: false,
    threadsAttempts: 0,
    threadsNudgedAt: null,
    threadsGaveUp: false,
    ...overrides,
  });

  async function plan(
    type: string,
    data: { from: unknown; to: unknown },
    subject: Task,
    facts: {
      github?: Record<string, unknown>;
      prcare?: Record<string, unknown>;
    } = {},
  ) {
    const context: EvaluationContext = {
      files,
      task: (id) => (id === subject.id ? subject : undefined),
      variables: (event, entry) => ({
        event,
        task: entry ? toAutomationTaskView(entry) : null,
        facts: {
          github: facts.github ?? githubFacts(),
          prcare: facts.prcare ?? prcare(),
        },
        repo: null,
      }),
      environments: () => [],
      type: (id) => TYPES.find((entry) => entry.id === id),
      callJs: async () => {
        throw new Error("no js");
      },
    };
    const event: CloudEvent = {
      specversion: "1.0",
      id: "e1",
      source: type.split(".")[0] ?? "",
      type,
      subject: `task/${subject.id}`,
      time: "2026-01-01T00:01:00Z",
      data,
    };
    const matched = await matchAutomations([event], [], context);
    expect(matched.warnings).toEqual([]);
    const planned = await planActions(matched.candidates, context);
    return planned.actions.map((action) => ({
      id: action.candidate.automation.id,
      action: action.action,
      status: action.status,
      with: action.with,
    }));
  }

  const nudged = { from: null, to: "2026-01-01T00:01:00Z" };

  it("CI: messages the agent with the failing checks and how to read their logs", async () => {
    const actions = await plan("prcare.pr.ciNudgedAtChanged", nudged, task());
    expect(
      actions.map(({ id, action, status }) => [id, action, status]),
    ).toEqual([["pr-care-fix-ci", "message", "run"]]);
    const text = String(actions[0]?.with.text);
    expect(text).toContain("Failing checks: lint, test.");
    expect(text).toContain("gh run view <run id> --log-failed");
    expect(text).toContain("failing runs: 42");
    expect(text).toContain("gh pr checks 7");
    expect(text).toContain("nudge 1 of 2");
    expect(actions[0]?.with.mode).toBe("followUp");
  });

  it("CI on a waiting task also moves it back to In progress", async () => {
    const waiting = task({
      state: "awaiting",
      phase: "waiting",
      stage: "in-review",
      awaiting: { kind: "review" },
    });
    const actions = await plan("prcare.pr.ciNudgedAtChanged", nudged, waiting);
    expect(
      actions.map(({ id, action, status }) => [id, action, status]),
    ).toEqual([
      ["pr-care-fix-ci", "message", "run"],
      ["pr-care-ci-back-to-work", "move", "run"],
    ]);
    expect(
      await plan(
        "prcare.pr.ciFailingChanged",
        { from: false, to: true },
        waiting,
      ),
    ).toMatchObject([
      { id: "pr-care-ci-back-to-work", action: "move", status: "run" },
    ]);
  });

  it("a held task or a blocked PR gets nothing", async () => {
    expect(
      await plan("prcare.pr.ciNudgedAtChanged", nudged, task({ hold: true })),
    ).toEqual([]);
    expect(
      await plan("prcare.pr.ciNudgedAtChanged", nudged, task(), {
        github: githubFacts({ blocked: true }),
      }),
    ).toEqual([]);
    // A nudge timestamp clearing (a new head) is not a nudge.
    expect(
      await plan(
        "prcare.pr.ciNudgedAtChanged",
        { from: nudged.to, to: null },
        task(),
      ),
    ).toEqual([]);
  });

  it("conflicts and review threads message the agent", async () => {
    const conflict = await plan(
      "prcare.pr.conflictNudgedAtChanged",
      nudged,
      task(),
      {
        prcare: prcare({
          ciFailing: false,
          conflicting: true,
          conflictAttempts: 1,
        }),
      },
    );
    expect(conflict).toMatchObject([
      { id: "pr-care-resolve-conflicts", action: "message" },
    ]);
    expect(String(conflict[0]?.with.text)).toContain("merge conflicts");

    const threads = await plan(
      "prcare.pr.threadsNudgedAtChanged",
      nudged,
      task(),
      {
        prcare: prcare({
          ciFailing: false,
          threadsUntouched: 2,
          threadsAttempts: 1,
        }),
      },
    );
    expect(threads).toMatchObject([
      { id: "pr-care-review-threads", action: "message" },
    ]);
    const text = String(threads[0]?.with.text);
    expect(text).toContain("2 unresolved review");
    expect(text).toContain(
      "Leave alone every thread the user already replied to",
    );
    expect(text).toContain("Never resolve a human reviewer's thread");
  });

  it("past the cap: an inbox item names the task and the attempts", async () => {
    const actions = await plan(
      "prcare.pr.ciGaveUpChanged",
      { from: false, to: true },
      task(),
      { prcare: prcare({ ciAttempts: 2, ciGaveUp: true }) },
    );
    expect(actions).toMatchObject([
      {
        id: "pr-care-ci-gave-up",
        action: "inbox",
        status: "run",
        with: { title: "CI still failing on Widget after 2 attempts" },
      },
    ]);
  });

  it("an approved or review-requested PR does not leave In progress while CI fails", async () => {
    const approved = githubFacts({
      reviewDecision: "approved",
      reviewRequested: true,
    });
    expect(
      await plan(
        "github.pr.reviewDecisionChanged",
        { from: null, to: "approved" },
        task(),
        {
          github: approved,
        },
      ),
    ).toEqual([]);
    expect(
      await plan(
        "github.pr.reviewDecisionChanged",
        { from: null, to: "approved" },
        task(),
        {
          github: approved,
          prcare: prcare({ ciFailing: false }),
        },
      ),
    ).toMatchObject([
      { id: "review-requested-enter-review", action: "move", status: "run" },
      { id: "pr-approved" },
    ]);
  });
});
