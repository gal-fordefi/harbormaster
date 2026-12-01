// Built-in source `prcare`: PR Ops' care loop as facts (subject
// `task/<id>`, entity `pr` → `prcare.pr.*`, docs/pr-ops-port/pr-care.md).
// It reads what the `github` and `harbormaster` sources observed this tick
// (`ctx.factsOf`; it runs after them) and steps engines/pr-care.ts per task,
// persisting each task's attempt counts in its cursor. The shipped
// automations act on `prcare.pr.<kind>NudgedAtChanged` (message the agent)
// and `prcare.pr.<kind>GaveUpChanged` (an inbox item). No I/O of its own.

import type {
  AutomationTaskView,
  Snapshot,
  Source,
} from "../../contracts/automations.js";
import { taskSubject } from "../automations/snapshot-diff.js";
import {
  DEFAULT_PR_CARE_MAX_ATTEMPTS,
  DEFAULT_PR_CARE_RETRY_AFTER_MINUTES,
  type PrCareObservation,
  type PrCareTaskState,
  prCareSettings,
  stepPrCare,
} from "../pr-care.js";
import { GITHUB_SOURCE_ID } from "./github-source.js";
import { HARBORMASTER_SOURCE_ID } from "./harbormaster-source.js";

export const PR_CARE_SOURCE_ID = "prcare";

interface PrCareCursor {
  tasks?: Record<string, PrCareTaskState>;
}

export const prCareSource: Source = {
  id: PR_CARE_SOURCE_ID,
  title: "PR care",
  interval: 0,
  settingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      maxAttemptsPerHead: {
        type: "integer",
        title: "Automated nudges per commit",
        minimum: 0,
        maximum: 10,
        default: DEFAULT_PR_CARE_MAX_ATTEMPTS,
        description:
          "How many times PR care messages a task's agent about the same problem (failing CI, conflict, review threads) on one head commit before it asks you in the inbox.",
      },
      retryAfterMinutes: {
        type: "integer",
        title: "Minutes before nudging again",
        minimum: 1,
        maximum: 24 * 60,
        default: DEFAULT_PR_CARE_RETRY_AFTER_MINUTES,
        description:
          "After the agent worked on a nudge and stopped with the problem still there on the same commit, wait this long before the next one.",
      },
    },
  },
  async snapshot(ctx) {
    const settings = prCareSettings(ctx.settings);
    const cursor = (ctx.cursor ?? {}) as PrCareCursor;
    const previousTasks = cursor.tasks ?? {};
    const previousSubjects = new Set(
      ctx.previous.map((entry) => entry.subject),
    );
    const nextTasks: Record<string, PrCareTaskState> = {};
    const snapshots: Snapshot[] = [];
    for (const task of ctx.tasks) {
      const subject = taskSubject(task.id);
      const observed = ctx.services.github.observed(task.id);
      const github = ctx.factsOf?.(GITHUB_SOURCE_ID, subject);
      if (!observed || !github) {
        // Not observed this tick: keep what we know, decide nothing.
        const kept = previousTasks[task.id];
        if (kept) nextTasks[task.id] = kept;
        if (previousSubjects.has(subject) && task.phase !== "done") {
          snapshots.push({ subject, entity: "pr", facts: {}, stale: true });
        }
        continue;
      }
      if (!observed.status) continue;
      const harbormaster = ctx.factsOf?.(HARBORMASTER_SOURCE_ID, subject);
      const step = stepPrCare(
        previousTasks[task.id],
        prCareObservation(task, github, harbormaster),
        settings,
        ctx.now(),
      );
      nextTasks[task.id] = step.state;
      snapshots.push({ subject, entity: "pr", facts: step.facts });
    }
    ctx.setCursor({ tasks: nextTasks } satisfies PrCareCursor);
    return snapshots;
  },
};

/** One task's observation from its task view and this tick's github / harbormaster facts. */
export function prCareObservation(
  task: AutomationTaskView,
  github: Readonly<Record<string, unknown>>,
  harbormaster?: Readonly<Record<string, unknown>>,
): PrCareObservation {
  const open = github.state === "open" || github.state === "draft";
  const author =
    task.pr !== null &&
    task.pr.role === "author" &&
    github.viewerIsAuthor !== false;
  const started = task.phase === "in-progress" || task.phase === "waiting";
  return {
    eligible:
      open && author && started && !task.hold && github.blocked !== true,
    headSha: typeof github.headSha === "string" ? github.headSha : null,
    failingChecks: Array.isArray(github.failingChecks)
      ? github.failingChecks.filter(
          (name): name is string => typeof name === "string",
        )
      : [],
    checks: typeof github.checks === "string" ? github.checks : null,
    mergeable: typeof github.mergeable === "string" ? github.mergeable : null,
    untouchedThreads:
      typeof github.unresolvedThreadsUntouched === "number"
        ? github.unresolvedThreadsUntouched
        : 0,
    agent: typeof harbormaster?.agent === "string" ? harbormaster.agent : null,
  };
}
