// Engine: PR care (ported from PR Ops' `run_tick`, docs/pr-ops-port/pr-care.md).
// Pure: decides, per task and tick, whether an open author PR needs its
// agent nudged about failing CI, a merge conflict or unanswered review
// threads, summarizes failing checks from raw check contexts, and keeps PR
// Ops' guardrails: a held or blocked PR is never touched, at most
// `maxAttemptsPerHead` nudges per (task, head commit, kind), then one
// "gave up" signal for the inbox. The `prcare` source
// (engines/sources/pr-care-source.ts) persists the state in its cursor and
// publishes the facts; the shipped automations turn them into actions.

import type { PullRequestCheckContext } from "../contracts/github.js";
import { compileLoosePattern } from "../utilities/patterns.js";

/** What PR care nudges an agent about. */
export type PrCareKind = "ci" | "conflict" | "threads";

export const PR_CARE_KINDS: readonly PrCareKind[] = [
  "conflict",
  "threads",
  "ci",
];

/** `sources.prcare.settings` defaults. */
export const DEFAULT_PR_CARE_MAX_ATTEMPTS = 2;
export const DEFAULT_PR_CARE_RETRY_AFTER_MINUTES = 10;

/** Maximum blocker lines returned per PR. */
const MAX_BLOCKER_LINES = 4;

/**
 * PR Ops' draft-blocker lines ("Blocked on …", "Do not merge", "Draft
 * until …"), as case-insensitive regular expressions matched against the
 * title and every line of the body.
 */
export const DEFAULT_BLOCKER_PATTERNS: readonly string[] = [
  "\\bblocked\\s+on\\b",
  "\\bdo\\s+\\*{0,2}not\\*{0,2}\\s+merge\\b",
  "\\bdraft\\s+until\\b",
];

const DEFAULT_BLOCKER_MATCHERS: readonly RegExp[] =
  DEFAULT_BLOCKER_PATTERNS.map((pattern) => compileLoosePattern(pattern));

/** Check-run conclusions and status states PR Ops counts as failing. */
const FAILING_CHECK_STATES = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "CANCELLED",
]);

/**
 * The failing checks of a head commit's rollup (PR Ops'
 * `dedupe_status_checks` + `ci_failed`): one entry per check name, the
 * newest run winning (a re-run that passed clears an earlier failure), and
 * unexpanded matrix placeholders (`${{ matrix.x }}`) that were cancelled
 * dropped. Names sorted; the GitHub Actions run ids parsed from the
 * failing checks' URLs, deduplicated and sorted.
 */
export function summarizeFailingChecks(
  contexts: readonly PullRequestCheckContext[],
): { names: string[]; runIds: string[] } {
  const newest = new Map<
    string,
    { failing: boolean; runId?: string; at: string }
  >();
  for (const context of contexts) {
    if (!context.name) continue;
    const verdict = context.verdict.toUpperCase();
    if (verdict === "CANCELLED" && context.name.includes("${{")) continue;
    const runId = context.url
      ? /\/actions\/runs\/(\d+)/.exec(context.url)?.[1]
      : undefined;
    const entry = {
      failing: FAILING_CHECK_STATES.has(verdict),
      ...(runId ? { runId } : {}),
      at: context.at ?? "",
    };
    const previous = newest.get(context.name);
    if (!previous || isNewerCheck(entry, previous)) {
      newest.set(context.name, entry);
    }
  }
  const failing = [...newest].filter(([, entry]) => entry.failing);
  return {
    names: failing.map(([name]) => name).sort(),
    runIds: [
      ...new Set(failing.flatMap(([, entry]) => entry.runId ?? [])),
    ].sort((a, b) => Number(a) - Number(b)),
  };
}

function isNewerCheck(
  candidate: { runId?: string; at: string },
  current: { runId?: string; at: string },
): boolean {
  if (candidate.runId && current.runId && candidate.runId !== current.runId) {
    return Number(candidate.runId) > Number(current.runId);
  }
  return candidate.at >= current.at;
}

export interface PrCareSettings {
  maxAttemptsPerHead: number;
  /** A later nudge on the same head waits at least this long after the previous one. */
  retryAfterMs: number;
}

/** Settings as configured (`sources.prcare.settings`), defaults filled in. */
export function prCareSettings(
  settings: Readonly<Record<string, unknown>>,
): PrCareSettings {
  const attempts = settings.maxAttemptsPerHead;
  const minutes = settings.retryAfterMinutes;
  return {
    maxAttemptsPerHead:
      typeof attempts === "number" &&
      Number.isInteger(attempts) &&
      attempts >= 0
        ? attempts
        : DEFAULT_PR_CARE_MAX_ATTEMPTS,
    retryAfterMs:
      (typeof minutes === "number" && minutes >= 0
        ? minutes
        : DEFAULT_PR_CARE_RETRY_AFTER_MINUTES) * 60_000,
  };
}

/**
 * The PR title / body lines that match a blocker pattern (at most
 * `MAX_BLOCKER_LINES`, trimmed). An invalid or over-long regular expression
 * matches as plain text.
 */
export function blockerLines(
  title: string | undefined,
  body: string | undefined,
  patterns: readonly string[] = DEFAULT_BLOCKER_PATTERNS,
): string[] {
  const matchers =
    patterns === DEFAULT_BLOCKER_PATTERNS
      ? DEFAULT_BLOCKER_MATCHERS
      : patterns.map((pattern) => compileLoosePattern(pattern));
  const lines = [title ?? "", ...(body ?? "").split(/\r?\n/)]
    .map((line) => line.trim())
    .filter(Boolean);
  return lines
    .filter((line) => matchers.some((matcher) => matcher.test(line)))
    .slice(0, MAX_BLOCKER_LINES);
}

/** Per kind: what happened on the current head. */
export interface PrCareKindState {
  /** Nudges sent on the current head. */
  attempts: number;
  /** The cap was hit and another nudge was due: handed to the user. */
  gaveUp: boolean;
  /** The condition held last tick (edges fire on false → true). */
  active: boolean;
  /** ISO time of the last nudge on this head. */
  nudgedAt?: string;
  /** The agent was seen working since the last nudge (it took the attempt). */
  worked?: boolean;
}

/** Everything PR care remembers about one task (persisted in the source cursor). */
export interface PrCareTaskState {
  head: string | null;
  /** Last tick's untouched-threads count (new threads fire on an increase). */
  untouched: number;
  kinds: Partial<Record<PrCareKind, PrCareKindState>>;
}

/** What PR care sees of one task this tick. */
export interface PrCareObservation {
  /** An open author PR on a started, not held, not blocked task. */
  eligible: boolean;
  headSha: string | null;
  failingChecks: readonly string[];
  /** Overall rollup (`failure` / `error` count as failing when no names came back). */
  checks: string | null;
  mergeable: string | null;
  /** Unresolved review threads the viewer has not commented in. */
  untouchedThreads: number;
  /** The harbormaster `agent` fact (`working`, `idle`, …), `null` when unknown. */
  agent: string | null;
}

export interface PrCareStep {
  state: PrCareTaskState;
  /** The `prcare` facts for the task. */
  facts: Record<string, unknown>;
  /** Kinds nudged this tick. */
  nudged: PrCareKind[];
  /** Kinds that gave up this tick. */
  gaveUp: PrCareKind[];
}

/** Whether a kind's condition holds this tick (CI waits while the PR conflicts: GitHub runs no checks then). */
export function prCareActive(
  kind: PrCareKind,
  observation: PrCareObservation,
): boolean {
  if (!observation.eligible) return false;
  const conflicting = observation.mergeable === "conflicting";
  switch (kind) {
    case "conflict":
      return conflicting;
    case "threads":
      return observation.untouchedThreads > 0;
    case "ci":
      return (
        !conflicting &&
        (observation.failingChecks.length > 0 ||
          observation.checks === "failure" ||
          observation.checks === "error")
      );
  }
}

const IDLE_AGENT = new Set(["idle", "your-move", "stopped", "error"]);

/**
 * One tick for one task. A nudge is due on an edge (the condition starts
 * holding, or more untouched threads appear) or as a retry: the agent took
 * the last nudge (was seen working), is idle again, the condition still
 * holds on the same head and `retryAfterMs` passed. A due nudge past the
 * cap gives up instead (once per head). A new head resets every count.
 * The first sight of a task only records a baseline (nothing active,
 * nothing due): a new subject emits only `appeared`, so an existing
 * problem is nudged on the next tick, as a field change.
 */
export function stepPrCare(
  previous: PrCareTaskState | undefined,
  observation: PrCareObservation,
  settings: PrCareSettings,
  now: Date,
): PrCareStep {
  const time = now.toISOString();
  const nudged: PrCareKind[] = [];
  const gaveUp: PrCareKind[] = [];
  const sameHead =
    previous !== undefined && previous.head === observation.headSha;
  const kinds: PrCareTaskState["kinds"] = {};
  for (const kind of PR_CARE_KINDS) {
    const before: PrCareKindState = (sameHead
      ? previous.kinds[kind]
      : undefined) ?? { attempts: 0, gaveUp: false, active: false };
    // The baseline records nothing as active, so the next tick sees the edge.
    const active = previous !== undefined && prCareActive(kind, observation);
    const next: PrCareKindState = { ...before, active };
    if (previous && active) {
      const worked =
        before.attempts > 0 &&
        (before.worked === true || observation.agent === "working");
      const edge =
        !before.active ||
        (kind === "threads" &&
          observation.untouchedThreads > previous.untouched);
      const retry =
        before.attempts > 0 &&
        worked &&
        observation.agent !== null &&
        IDLE_AGENT.has(observation.agent) &&
        before.nudgedAt !== undefined &&
        now.getTime() - Date.parse(before.nudgedAt) >= settings.retryAfterMs;
      if (worked) next.worked = true;
      if ((edge || retry) && !before.gaveUp) {
        if (before.attempts < settings.maxAttemptsPerHead) {
          next.attempts = before.attempts + 1;
          next.nudgedAt = time;
          next.worked = false;
          nudged.push(kind);
        } else {
          next.gaveUp = true;
          gaveUp.push(kind);
        }
      }
    }
    kinds[kind] = next;
  }
  const state: PrCareTaskState = {
    head: observation.headSha,
    untouched:
      previous !== undefined && observation.eligible
        ? observation.untouchedThreads
        : 0,
    kinds,
  };
  return {
    state,
    facts: prCareFacts(state, observation, settings),
    nudged,
    gaveUp,
  };
}

/** The diffable `prcare` facts (`prcare.pr.<fact>Changed`). */
function prCareFacts(
  state: PrCareTaskState,
  observation: PrCareObservation,
  settings: PrCareSettings,
): Record<string, unknown> {
  const kind = (id: PrCareKind) => state.kinds[id];
  return {
    eligible: observation.eligible,
    headSha: state.head,
    cap: settings.maxAttemptsPerHead,
    ciFailing: kind("ci")?.active === true,
    conflicting: kind("conflict")?.active === true,
    threadsUntouched: state.untouched,
    ...Object.fromEntries(
      PR_CARE_KINDS.flatMap((id) => [
        [`${id}Attempts`, kind(id)?.attempts ?? 0],
        [`${id}NudgedAt`, kind(id)?.nudgedAt ?? null],
        [`${id}GaveUp`, kind(id)?.gaveUp === true],
      ]),
    ),
  };
}
