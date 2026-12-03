// Parity proof for the automations engine (docs/release-plan.md "Built-in
// rules (replace the two movers)", docs/automations.md A9): recorded
// sequences of PR / deployment states are fed through BOTH the retired movers
// (kept verbatim under tests/fixtures/legacy-movers/) and the real
// AutomationsRuntime running the shipped default files (the Development type
// file, the Review type file and general.yaml, translated 1:1 from the old
// default rules.yaml) with the built-in sources, one refresh tick at a time,
// and the board moves must be identical tick for tick. A second suite runs
// the whole observePullRequest matrix (every task state × PR shape) as a
// first observation through both. The one deliberate difference, the new
// "PR approved → Approved" automation, is left out of the replayed files and
// has its own test below. The board's task stays in the movers' legacy shape
// (state + awaiting); the automations side sees it through the new model
// (phase / type / stage / environment) and its moves are mapped back.

import { describe, expect, it } from "vitest";
import type {
  AuditEntry,
  AutomationFileText,
  PendingAutomationMove,
  SourceState,
} from "../src/contracts/automations.js";
import type {
  CommitLogEntry,
  PullRequestStatus,
} from "../src/contracts/github.js";
import type {
  AwaitingKind,
  DeploymentPipeline,
  GlobalConfig,
  Task,
  TaskPullRequest,
} from "../src/contracts/model.js";
import { defaultAutomationFiles } from "../src/engines/automations/default-files.js";
import { PRODUCTION_STAGE } from "../src/engines/deployment.js";
import { pullRequestTargetEnvironment } from "../src/engines/target-environment.js";
import { AutomationsRuntime } from "../src/manager/automations-runtime.js";
import { inertAutomationsFiles } from "./fixtures/automations-files.js";
import {
  type BoardMove,
  type TaskMover,
  toLegacyTaskState,
} from "./fixtures/legacy-movers/addons.js";
import {
  arbitrateMove,
  deploymentPipelineMover,
  githubReviewMover,
  versionEndpointHook,
} from "./fixtures/legacy-movers/index.js";

const REPO = "github.com/acme/widgets";
const PRE_URL = "https://pre.example/version";
const PROD_URL = "https://prod.example/version";
const MERGE = "abcdef0123456";

const TWO_STAGES: DeploymentPipeline = {
  stages: [
    {
      id: "pre",
      label: "Preprod",
      hook: "version-endpoint",
      options: { url: PRE_URL },
    },
    {
      id: "prod",
      label: "Production",
      hook: "version-endpoint",
      options: { url: PROD_URL },
    },
  ],
};

/** One recorded observation: what GitHub and the version endpoints said this tick. */
interface Step {
  pr?: Partial<PullRequestStatus>;
  /** Deployed commit per endpoint URL (`v1.0.0+<commit>`). */
  deployed?: Record<string, string>;
  /** Deployed commits that contain the merge commit. */
  contains?: string[];
  /** Commit log reachable from a deployed commit (hotfix scan). */
  log?: Record<string, CommitLogEntry[]>;
  /** Auto-landing is refused this tick (dirty worktree / live pane). */
  landingBlocked?: boolean;
  /** A manual move made before this tick (the user, not automation). */
  manual?: { state: Task["state"]; awaiting?: AwaitingKind };
  /** Config pipeline from this tick on. */
  pipeline?: DeploymentPipeline | null;
}

function status(partial: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    number: 42,
    url: `https://${REPO}/pull/42`,
    state: "OPEN",
    isDraft: false,
    reviewRequested: false,
    reviewSubmitted: false,
    headRefOid: "head1",
    checkedAt: "2026-01-01T00:00:00Z",
    ...partial,
  };
}

/** The persisted `task.pr` refresh() derives from a status (as core does). */
function taskPr(s: PullRequestStatus): TaskPullRequest {
  return {
    number: s.number,
    url: s.url,
    state:
      s.state === "MERGED"
        ? "merged"
        : s.state === "CLOSED"
          ? "closed"
          : s.isDraft
            ? "draft"
            : "open",
    ...(s.reviewDecision ? { reviewDecision: s.reviewDecision } : {}),
    ...(s.changesRequestedOnHead === undefined
      ? {}
      : { changesRequestedOnHead: s.changesRequestedOnHead }),
    ...(s.humanFeedbackOnHead === undefined
      ? {}
      : { humanFeedbackOnHead: s.humanFeedbackOnHead }),
    reviewRequested: s.reviewRequested,
    reviewSubmitted: s.reviewSubmitted,
    ...(s.headRefOid ? { headRefOid: s.headRefOid } : {}),
    ...(s.mergeCommit
      ? {
          mergeCommit: {
            oid: s.mergeCommit.oid,
            targetBranch: s.mergeCommit.targetBranch ?? "main",
          },
        }
      : {}),
    ...(pullRequestTargetEnvironment(s)
      ? { targetEnvironment: pullRequestTargetEnvironment(s) }
      : {}),
  };
}

function baseTask(state: Task["state"], awaiting?: AwaitingKind): Task {
  return {
    id: "t1",
    kind: "task",
    state,
    title: "Widget",
    initialPrompt: "",
    repositoryId: REPO,
    branch: "alice/widget",
    ...(awaiting ? { awaiting } : {}),
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
  };
}

/** What a tick left the task as (`null` = it did not move). */
type Outcome = { state: Task["state"]; awaiting?: AwaitingKind } | null;

interface World {
  step: Step;
  pipeline: DeploymentPipeline | undefined;
}

function apply(task: Task, state: Task["state"], awaiting?: AwaitingKind) {
  task.state = state;
  if (awaiting) task.awaiting = awaiting;
  else delete task.awaiting;
}

/** The retired movers, exactly as refresh() ran them. */
class LegacyBoard {
  readonly task: Task;
  constructor(initial: Task) {
    this.task = structuredClone(initial);
  }
  async tick(world: World, observed: PullRequestStatus | undefined) {
    if (observed) this.task.pr = taskPr(observed);
    const helpers = {
      fetchText: async (url: string) => fetchFrom(world, url),
      containsCommit: async (_a: string, d: string) =>
        (world.step.contains ?? []).includes(d),
      commitLog: async (start: string) => world.step.log?.[start] ?? [],
      runHook: async (name: string, input: never) => {
        if (name !== "version-endpoint") throw new Error("unknown hook");
        return versionEndpointHook.check(input, helpers);
      },
    };
    const movers: Array<[string, TaskMover]> = [
      ["github-review", githubReviewMover],
      ["deployment-pipeline", deploymentPipelineMover],
    ];
    const { task } = this;
    const decision = await arbitrateMove(
      {
        task: {
          id: task.id,
          kind: task.kind,
          state: toLegacyTaskState(task.state),
          ...(task.awaiting ? { awaiting: task.awaiting } : {}),
          ...(task.branch ? { branch: task.branch } : {}),
          ...(task.repositoryId ? { repositoryId: task.repositoryId } : {}),
          ...(task.pr ? { pr: task.pr } : {}),
        },
        ...(world.pipeline ? { pipeline: world.pipeline } : {}),
      },
      helpers,
      movers,
    );
    return this.execute(decision.move, world);
  }
  private execute(move: BoardMove, world: World): Outcome {
    switch (move.type) {
      case "stay":
        return null;
      case "dev":
        apply(this.task, "working");
        break;
      case "review":
        apply(this.task, "awaiting", { kind: "review" });
        break;
      case "deploy":
        apply(this.task, "awaiting", {
          kind: "deploy",
          stageId: move.stageId,
          stageLabel: move.stageLabel,
        });
        break;
      case "done":
        if (world.step.landingBlocked) return null;
        apply(this.task, "done");
        break;
    }
    return snapshot(this.task);
  }
}

/** The shipped default files minus "PR approved" (the one automation the movers never had). */
function shippedFiles(
  exclude = new Set(["pr-approved"]),
): AutomationFileText[] {
  return Object.entries(defaultAutomationFiles({ exclude })).map(
    ([file, text]): AutomationFileText => ({
      file,
      path: `/state/automations/${file}`,
      scope: file.startsWith("types/")
        ? {
            kind: "type",
            typeId: file.replace(/^types\//, "").replace(/\.yaml$/, ""),
          }
        : { kind: "general" },
      text,
    }),
  );
}

const PHASE_OF: Record<Task["state"], NonNullable<Task["phase"]>> = {
  backlog: "backlog",
  working: "in-progress",
  awaiting: "waiting",
  done: "done",
};

/** The movers' legacy task as the automations see it: phase / type / stage / environment. */
function modern(task: Task): Task {
  const { awaiting, ...rest } = task;
  const stage =
    task.state === "awaiting"
      ? awaiting?.kind === "slack"
        ? "waiting-on-reply"
        : awaiting?.kind === "deploy"
          ? "deploying"
          : "in-review"
      : task.state === "working"
        ? "in-progress"
        : task.state;
  return {
    ...rest,
    phase: PHASE_OF[task.state],
    type: "development",
    stage,
    ...(awaiting?.kind === "deploy"
      ? {
          environment: { id: awaiting.stageId, label: awaiting.stageLabel },
        }
      : {}),
    ...(awaiting?.kind === "slack" && awaiting.permalink
      ? { stageInputs: { permalink: awaiting.permalink } }
      : {}),
  };
}

/** The automations engine: the real AutomationsRuntime with in-memory storage and the shipped default files. */
class RulesBoard {
  readonly task: Task;
  private readonly states = new Map<string, SourceState>();
  private pending: PendingAutomationMove[] = [];
  readonly audit: AuditEntry[] = [];
  /** Every stage the automations moved the task to, in order. */
  readonly stages: string[] = [];
  /** Every `suggestReviewers` call (only with `recordSuggestions`). */
  readonly suggested: Array<{ taskId: string; limit: unknown }> = [];
  private world: World | undefined;
  private readonly runtime: AutomationsRuntime;
  constructor(
    initial: Task,
    files = shippedFiles(),
    private readonly recordSuggestions = false,
  ) {
    this.task = structuredClone(initial);
    this.runtime = new AutomationsRuntime({
      automations: inertAutomationsFiles(files),
      state: {
        read: async (id) =>
          structuredClone(this.states.get(id) ?? { subjects: {} }),
        write: async (id, state) => {
          this.states.set(id, structuredClone(state));
        },
        readPending: async () => structuredClone(this.pending),
        writePending: async (pending) => {
          this.pending = structuredClone(pending);
        },
      },
      audit: {
        append: async (entries) => {
          this.audit.push(...entries);
        },
        read: async () => this.audit,
      },
      config: {
        load: async () => ({ automation: true }),
        save: async () => {},
      },
      now: () => new Date("2026-01-01T00:00:00Z"),
      services: {
        github: {
          containsCommit: async (_r, _a, d) =>
            (this.world?.step.contains ?? []).includes(d),
          commitLog: async (_r, start) => this.world?.step.log?.[start] ?? [],
        },
        http: {
          fetchText: async (url) => fetchFrom(this.world as World, url),
        },
      },
    });
  }
  async tick(world: World, observed: PullRequestStatus | undefined) {
    this.world = world;
    if (observed) this.task.pr = taskPr(observed);
    const config: GlobalConfig = {
      automation: true,
      ...(world.pipeline
        ? { repositories: { [REPO]: { deployment: world.pipeline } } }
        : {}),
    };
    let outcome: Outcome = null;
    const result = await this.runtime.tick({
      tasks: [modern(structuredClone(this.task))],
      config,
      observed: new Map(observed ? [[this.task.id, { status: observed }]] : []),
      protectedPaths: [],
      executor: {
        move: async (_task, move) => {
          if (move.phase === "done" && world.step.landingBlocked) {
            return { outcome: "stayed", detail: "dirty" };
          }
          this.stages.push(move.stageId);
          // Map the stage move back onto the movers' legacy shape.
          switch (move.stageId) {
            case "in-progress":
              apply(this.task, "working");
              break;
            case "in-review":
            case "approved":
              apply(this.task, "awaiting", { kind: "review" });
              break;
            case "waiting-on-reply":
              apply(this.task, "awaiting", { kind: "slack" });
              break;
            case "deploying": {
              const environment = world.pipeline?.stages.find(
                (candidate) => candidate.id === move.environmentId,
              );
              apply(this.task, "awaiting", {
                kind: "deploy",
                stageId: move.environmentId ?? PRODUCTION_STAGE.id,
                stageLabel: environment?.label ?? PRODUCTION_STAGE.label,
              });
              break;
            }
            case "done":
              apply(this.task, "done");
              break;
            default:
              throw new Error(`unexpected stage ${move.stageId}`);
          }
          outcome = snapshot(this.task);
          return { outcome: "applied" };
        },
        inbox: async () => ({ outcome: "applied" }),
        createTask: async () => ({ outcome: "applied" }),
        message: async () => ({ outcome: "applied" }),
        ...(this.recordSuggestions
          ? {
              suggestReviewers: async (
                task: Task,
                input: { limit?: unknown },
              ) => {
                this.suggested.push({ taskId: task.id, limit: input.limit });
                return { outcome: "applied" as const };
              },
            }
          : {}),
      },
    });
    expect(result.warnings).toEqual([]);
    expect(result.sourceFailures).toEqual([]);
    return outcome;
  }
}

function fetchFrom(world: World, url: string): string {
  const commit = world.step.deployed?.[url];
  if (!commit) throw new Error(`no fake document for ${url}`);
  return `v1.0.0+${commit}`;
}

function snapshot(task: Task): Outcome {
  return {
    state: task.state,
    ...(task.awaiting ? { awaiting: { ...task.awaiting } } : {}),
  };
}

/** Replay `steps` through both engines; returns each engine's per-tick outcomes. */
async function replay(
  initial: Task,
  steps: Step[],
  pipeline: DeploymentPipeline | undefined,
) {
  const legacy = new LegacyBoard(initial);
  const rules = new RulesBoard(initial);
  const legacyMoves: Outcome[] = [];
  const rulesMoves: Outcome[] = [];
  let current = pipeline;
  let lastPr: Partial<PullRequestStatus> | undefined;
  for (const step of steps) {
    if (step.pipeline !== undefined) current = step.pipeline ?? undefined;
    if (step.manual) {
      apply(legacy.task, step.manual.state, step.manual.awaiting);
      apply(rules.task, step.manual.state, step.manual.awaiting);
    }
    lastPr = step.pr ?? lastPr;
    const observed = lastPr ? status(lastPr) : undefined;
    const world: World = { step, pipeline: current };
    legacyMoves.push(await legacy.tick(world, observed));
    rulesMoves.push(await rules.tick(world, observed));
  }
  return { legacyMoves, rulesMoves, rules };
}

const merged = (extra: Partial<PullRequestStatus> = {}) => ({
  state: "MERGED" as const,
  mergeCommit: { oid: MERGE, targetBranch: "main", url: "https://x/c" },
  reviewDecision: "APPROVED" as const,
  reviewSubmitted: true,
  ...extra,
});

const SEQUENCES: Array<{
  name: string;
  initial: Task;
  pipeline?: DeploymentPipeline;
  steps: Step[];
}> = [
  {
    name: "author happy path: review, changes requested, new head, approval, merge, two stages, refused landing, land",
    initial: baseTask("working"),
    pipeline: TWO_STAGES,
    steps: [
      {},
      { pr: {} },
      { pr: { reviewRequested: true } },
      {
        pr: {
          reviewRequested: false,
          reviewSubmitted: true,
          reviewDecision: "CHANGES_REQUESTED",
          changesRequestedOnHead: true,
        },
      },
      {},
      {
        pr: {
          reviewSubmitted: true,
          reviewDecision: "CHANGES_REQUESTED",
          changesRequestedOnHead: false,
          headRefOid: "head2",
          reviewRequested: true,
        },
      },
      {
        pr: {
          reviewSubmitted: true,
          reviewDecision: "APPROVED",
          headRefOid: "head2",
        },
      },
      {
        pr: merged(),
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
      },
      { deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" } },
      {
        deployed: { [PRE_URL]: "3333333", [PROD_URL]: "2222222" },
        contains: ["3333333"],
      },
      {
        deployed: { [PRE_URL]: "3333333", [PROD_URL]: "2222222" },
        contains: ["3333333"],
      },
      {
        deployed: { [PRE_URL]: "3333333", [PROD_URL]: "4444444" },
        contains: ["3333333", "4444444"],
        landingBlocked: true,
      },
      {
        deployed: { [PRE_URL]: "3333333", [PROD_URL]: "4444444" },
        contains: ["3333333", "4444444"],
        landingBlocked: true,
      },
      {
        deployed: { [PRE_URL]: "3333333", [PROD_URL]: "4444444" },
        contains: ["3333333", "4444444"],
      },
    ],
  },
  {
    name: "draft flips, human COMMENTED feedback, closed-without-merge quirk",
    initial: baseTask("working"),
    steps: [
      { pr: { reviewRequested: true } },
      { pr: { reviewRequested: true, isDraft: true } },
      { pr: { reviewRequested: true, isDraft: false } },
      {
        pr: {
          reviewRequested: false,
          reviewSubmitted: true,
          humanFeedbackOnHead: true,
        },
      },
      {
        pr: {
          reviewRequested: true,
          reviewSubmitted: true,
          humanFeedbackOnHead: true,
        },
      },
      {
        pr: {
          reviewRequested: true,
          reviewSubmitted: true,
          humanFeedbackOnHead: false,
          headRefOid: "head2",
        },
      },
      { pr: { state: "CLOSED", reviewRequested: true } },
      { manual: { state: "working" } },
    ],
  },
  {
    name: "no pipeline: merged parks in the stage-less production wait forever; a later pipeline is adopted",
    initial: baseTask("awaiting", { kind: "review" }),
    steps: [
      { pr: merged() },
      {},
      {},
      {
        pipeline: TWO_STAGES,
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
      },
      {
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
        contains: ["2222222"],
      },
      {
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
        contains: ["2222222"],
      },
    ],
  },
  {
    name: "a later stage deployed first jumps the scan; hotfix cherry-picks are recognized",
    initial: baseTask("working"),
    pipeline: TWO_STAGES,
    steps: [
      { pr: merged() },
      {
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "5555555" },
        log: {
          "5555555": [
            { oid: "9999999", subject: "[Hotfix] alice/widget (#42)" },
          ],
        },
      },
    ],
  },
  {
    name: "a manual (hookless) stage is a gate the scan never crosses",
    initial: baseTask("working"),
    pipeline: {
      stages: [
        TWO_STAGES.stages[0] as never,
        { id: "qa", label: "QA sign-off" },
        TWO_STAGES.stages[1] as never,
      ],
    },
    steps: [
      { pr: merged() },
      {
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
        contains: ["1111111", "2222222"],
      },
      {
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
        contains: ["1111111", "2222222"],
      },
      {
        manual: {
          state: "awaiting",
          awaiting: {
            kind: "deploy",
            stageId: "prod",
            stageLabel: "Production",
          },
        },
        deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" },
        contains: ["1111111", "2222222"],
      },
    ],
  },
  {
    name: "level-triggered re-evaluation: a manual move into a state the PR contradicts is undone next tick",
    initial: baseTask("awaiting", { kind: "slack" }),
    steps: [
      { pr: merged() },
      {},
      { manual: { state: "working" } },
      {
        pr: {
          reviewDecision: "CHANGES_REQUESTED",
          changesRequestedOnHead: true,
          reviewSubmitted: true,
        },
      },
      { manual: { state: "awaiting", awaiting: { kind: "review" } } },
    ],
  },
];

describe("automations engine ↔ retired movers parity (recorded sequences)", () => {
  for (const sequence of SEQUENCES) {
    it(sequence.name, async () => {
      const { legacyMoves, rulesMoves } = await replay(
        sequence.initial,
        sequence.steps,
        sequence.pipeline,
      );
      expect(rulesMoves).toEqual(legacyMoves);
      // Each sequence really moves the task (guards against a vacuous pass).
      expect(legacyMoves.some((move) => move !== null)).toBe(true);
    });
  }

  it("the audit log names the automation, file and line behind each move", async () => {
    const { rules } = await replay(
      baseTask("working"),
      [{ pr: { reviewRequested: true } }],
      undefined,
    );
    const applied = rules.audit.filter(
      (entry) => entry.kind === "action" && entry.outcome === "applied",
    );
    expect(applied).toEqual([
      expect.objectContaining({
        ruleId: "review-requested-enter-review",
        file: "types/development.yaml",
        line: expect.any(Number),
        taskId: "t1",
        action: "move",
      }),
    ]);
  });
});

describe("the new PR approved automation (not in the movers)", () => {
  const approved = {
    reviewDecision: "APPROVED" as const,
    reviewSubmitted: true,
  };

  async function run(initial: Task, pr: Partial<PullRequestStatus>, ticks = 1) {
    const board = new RulesBoard(initial, shippedFiles(new Set()));
    for (let tick = 0; tick < ticks; tick += 1) {
      await board.tick({ step: { pr }, pipeline: undefined }, status(pr));
    }
    return board;
  }

  it("moves an In review author task to Approved once the PR is approved", async () => {
    const board = await run(baseTask("awaiting", { kind: "review" }), approved);
    expect(board.stages).toEqual(["approved"]);
    expect(board.audit).toContainEqual(
      expect.objectContaining({
        kind: "action",
        ruleId: "pr-approved",
        file: "types/development.yaml",
        outcome: "applied",
      }),
    );
  });

  it("an In progress task with a submitted review enters In review first (Review requested runs before PR approved), then Approved", async () => {
    const board = await run(baseTask("working"), approved, 2);
    expect(board.stages).toEqual(["in-review", "approved"]);
  });

  it("not for a draft, a merged or a changes-requested PR, nor a task that waits elsewhere", async () => {
    for (const [initial, pr] of [
      [baseTask("working"), { ...approved, isDraft: true }],
      [
        baseTask("awaiting", { kind: "review" }),
        {
          ...approved,
          state: "MERGED" as const,
          mergeCommit: { oid: MERGE, targetBranch: "main", url: "x" },
        },
      ],
      [baseTask("awaiting", { kind: "slack" }), approved],
      [baseTask("backlog"), approved],
    ] as Array<[Task, Partial<PullRequestStatus>]>) {
      const board = await run(initial, pr);
      expect(
        board.audit.filter(
          (entry) => entry.kind === "action" && entry.ruleId === "pr-approved",
        ),
      ).toEqual([]);
    }
  });

  it("Needs changes sends an Approved task back to In progress", async () => {
    // Approved (stage) is modeled in the movers' shape as awaiting review; the
    // automations see In review, from where Needs changes also fires.
    const board = await run(baseTask("awaiting", { kind: "review" }), {
      reviewDecision: "CHANGES_REQUESTED",
      changesRequestedOnHead: true,
      reviewSubmitted: true,
    });
    expect(board.stages).toEqual(["in-progress"]);
  });
});

describe("the suggest-reviewers automation (not in the movers)", () => {
  async function run(initial: Task, prs: Array<Partial<PullRequestStatus>>) {
    const board = new RulesBoard(initial, shippedFiles(new Set()), true);
    for (const pr of prs) {
      await board.tick({ step: { pr }, pipeline: undefined }, status(pr));
    }
    return board;
  }

  it("suggests once for an open author PR nobody is asked to review, with limit 3", async () => {
    const board = await run(baseTask("working"), [{}, {}]);
    expect(board.suggested).toEqual([{ taskId: "t1", limit: 3 }]);
    expect(board.stages).toEqual([]);
  });

  it("a bot-only review still counts as nobody asked", async () => {
    const board = await run(baseTask("working"), [
      { reviewSubmitted: true, humanReviewSubmitted: false },
    ]);
    expect(board.suggested).toHaveLength(1);
  });

  it("a draft marked ready gets its suggestion then", async () => {
    const board = await run(baseTask("working"), [{ isDraft: true }, {}]);
    expect(board.suggested).toHaveLength(1);
  });

  it("not for drafts, merged PRs, requested reviewers or a human review", async () => {
    for (const pr of [
      { isDraft: true },
      {
        state: "MERGED" as const,
        mergeCommit: { oid: MERGE, targetBranch: "main", url: "x" },
      },
      { reviewRequested: true },
      { reviewSubmitted: true, humanReviewSubmitted: true },
    ] as Array<Partial<PullRequestStatus>>) {
      const board = await run(baseTask("working"), [pr]);
      expect(board.suggested).toEqual([]);
    }
  });
});

describe("automations engine ↔ retired movers parity (observePullRequest matrix, first observation)", () => {
  const taskStates: Array<[Task["state"], AwaitingKind?]> = [
    ["working"],
    ["awaiting", { kind: "review" }],
    ["awaiting", { kind: "slack" }],
    ["awaiting", { kind: "deploy", stageId: "pre", stageLabel: "Preprod" }],
  ];
  const prs: Array<Partial<PullRequestStatus>> = [];
  for (const state of ["OPEN", "MERGED", "CLOSED"] as const) {
    for (const isDraft of [false, true]) {
      for (const reviewDecision of [
        undefined,
        "APPROVED",
        "CHANGES_REQUESTED",
      ] as const) {
        for (const changesRequestedOnHead of [undefined, true, false]) {
          for (const humanFeedbackOnHead of [undefined, true, false]) {
            for (const reviewRequested of [false, true]) {
              for (const reviewSubmitted of [false, true]) {
                prs.push({
                  state,
                  isDraft,
                  ...(reviewDecision ? { reviewDecision } : {}),
                  ...(changesRequestedOnHead === undefined
                    ? {}
                    : { changesRequestedOnHead }),
                  ...(humanFeedbackOnHead === undefined
                    ? {}
                    : { humanFeedbackOnHead }),
                  reviewRequested,
                  reviewSubmitted,
                  ...(state === "MERGED"
                    ? {
                        mergeCommit: {
                          oid: MERGE,
                          targetBranch: "main",
                          url: "https://x/c",
                        },
                      }
                    : {}),
                });
              }
            }
          }
        }
      }
    }
  }

  it(`matches on all ${taskStates.length * prs.length} combinations`, async () => {
    const mismatches: string[] = [];
    let moved = 0;
    for (const [state, awaiting] of taskStates) {
      for (const pr of prs) {
        const { legacyMoves, rulesMoves } = await replay(
          baseTask(state, awaiting),
          [{ pr, deployed: { [PRE_URL]: "1111111", [PROD_URL]: "2222222" } }],
          TWO_STAGES,
        );
        if (legacyMoves[0] !== null) moved += 1;
        if (JSON.stringify(legacyMoves) !== JSON.stringify(rulesMoves)) {
          mismatches.push(
            `${state}/${awaiting?.kind ?? "-"} ${JSON.stringify(pr)}: movers ${JSON.stringify(legacyMoves)} rules ${JSON.stringify(rulesMoves)}`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(moved).toBeGreaterThan(100);
  }, 120_000);
});

describe("the target environment automations (PR Ops port, not in the movers)", () => {
  const PRE_DEPLOYED = {
    deployed: { [PRE_URL]: "3333333", [PROD_URL]: "2222222" },
    contains: ["3333333"],
  };
  const ALL_DEPLOYED = {
    deployed: { [PRE_URL]: "3333333", [PROD_URL]: "4444444" },
    contains: ["3333333", "4444444"],
  };

  async function run(
    initial: Task,
    pr: Partial<PullRequestStatus>,
    steps: Step[],
    pipeline: DeploymentPipeline | undefined = TWO_STAGES,
  ) {
    const board = new RulesBoard(initial, shippedFiles(new Set()));
    for (const step of steps) {
      if (step.manual)
        apply(board.task, step.manual.state, step.manual.awaiting);
      await board.tick({ step, pipeline }, status(pr));
    }
    return board;
  }

  const appliedBy = (board: RulesBoard) =>
    board.audit.flatMap((entry) =>
      entry.kind === "action" && entry.outcome === "applied"
        ? [entry.ruleId]
        : [],
    );

  it("target-env: pre in the PR body lands the task once pre has the merge, without entering prod", async () => {
    const board = await run(
      baseTask("awaiting", { kind: "review" }),
      merged({ body: "Fix the widget\n\ntarget-env: pre-prod" }),
      [PRE_DEPLOYED, PRE_DEPLOYED, PRE_DEPLOYED],
    );
    expect(board.stages).toEqual(["deploying", "done"]);
    expect(board.task.state).toBe("done");
    expect(appliedBy(board)).toEqual([
      "pr-merged-enter-deploy",
      "deploy-land-target",
    ]);
  });

  it("a target-env label works the same; a target later in the pipeline still advances through it", async () => {
    const board = await run(
      baseTask("awaiting", { kind: "review" }),
      merged({ labels: ["target-env:production"] }),
      [PRE_DEPLOYED, PRE_DEPLOYED, ALL_DEPLOYED],
    );
    expect(board.stages).toEqual(["deploying", "deploying", "done"]);
    expect(appliedBy(board)).toEqual([
      "pr-merged-enter-deploy",
      "deploy-advance-stage",
      "deploy-land-target",
    ]);
  });

  it("target none (the task's override wins over the PR's tag): straight to Done after merge, never Deploying; a refused landing retries", async () => {
    const initial = {
      ...baseTask("awaiting", { kind: "review" }),
      targetEnvironment: "none",
    };
    const board = await run(
      initial,
      merged({ body: "target-env: production" }),
      [
        { ...ALL_DEPLOYED, landingBlocked: true },
        { ...ALL_DEPLOYED, landingBlocked: true },
        ALL_DEPLOYED,
      ],
    );
    expect(board.stages).toEqual(["done"]);
    expect(appliedBy(board)).toEqual(["pr-merged-no-deploy"]);
    expect(
      board.audit.some(
        (entry) =>
          entry.kind === "action" && entry.ruleId === "pr-merged-enter-deploy",
      ),
    ).toBe(false);
  });

  it("target none in a repository without a pipeline: Done, not the production wait", async () => {
    const board = await run(
      baseTask("working"),
      merged({ body: "docs only\ntarget-env: none" }),
      [{}],
      undefined,
    );
    expect(board.stages).toEqual(["done"]);
  });

  it("target none set while Deploying lands the task on the next tick", async () => {
    const board = await run(
      baseTask("awaiting", {
        kind: "deploy",
        stageId: "prod",
        stageLabel: "Production",
      }),
      merged(),
      [PRE_DEPLOYED],
    );
    expect(board.stages).toEqual([]);
    board.task.targetEnvironment = "none";
    await board.tick(
      { step: PRE_DEPLOYED, pipeline: TWO_STAGES },
      status(merged()),
    );
    expect(board.stages).toEqual(["done"]);
  });

  it("a target already behind the environment the task waits at (override set late) lands it", async () => {
    const board = await run(
      baseTask("awaiting", {
        kind: "deploy",
        stageId: "prod",
        stageLabel: "Production",
      }),
      merged(),
      [PRE_DEPLOYED],
    );
    board.task.targetEnvironment = "pre";
    await board.tick(
      { step: PRE_DEPLOYED, pipeline: TWO_STAGES },
      status(merged()),
    );
    expect(board.stages).toEqual(["done"]);
    expect(appliedBy(board)).toEqual(["deploy-land-target"]);
  });

  it("the scan still stops at a manual gate: a target past it is never reached automatically", async () => {
    const gated: DeploymentPipeline = {
      stages: [
        ...(TWO_STAGES.stages.slice(0, 1) as DeploymentPipeline["stages"]),
        { id: "approval", label: "Release approval" },
        ...(TWO_STAGES.stages.slice(1) as DeploymentPipeline["stages"]),
      ],
    } as DeploymentPipeline;
    const board = await run(
      baseTask("awaiting", { kind: "review" }),
      merged({ body: "target-env: prod" }),
      [ALL_DEPLOYED, ALL_DEPLOYED, ALL_DEPLOYED, ALL_DEPLOYED],
      gated,
    );
    expect(board.stages).toEqual(["deploying", "deploying"]);
    expect(board.task.awaiting).toMatchObject({ stageId: "approval" });
    expect(appliedBy(board)).not.toContain("deploy-land-target");
  });

  it("a target no environment matches deploys through the whole pipeline, as without one", async () => {
    const board = await run(
      baseTask("awaiting", { kind: "review" }),
      merged({ body: "target-env: staging" }),
      [PRE_DEPLOYED, PRE_DEPLOYED, ALL_DEPLOYED, ALL_DEPLOYED],
    );
    expect(board.stages).toEqual(["deploying", "deploying", "done"]);
    expect(appliedBy(board)).toEqual([
      "pr-merged-enter-deploy",
      "deploy-advance-stage",
      "deploy-land",
    ]);
  });
});
