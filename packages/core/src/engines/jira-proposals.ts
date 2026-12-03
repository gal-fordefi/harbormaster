// Engine: Jira status buckets, lifecycle proposals, transition matching, and
// progress comments (ported from PR Ops' `classify_status_category`,
// `propose_jira_updates`, `build_progress_comment`; docs/pr-ops-port/jira.md).
// Pure.

import type { AutomationTaskView } from "../contracts/automations.js";
import type {
  JiraApplyInput,
  JiraStatusCategory,
  JiraTransition,
} from "../contracts/jira.js";
import type { JiraSourceSettings } from "./jira-keys.js";
import { parsePullRequestUrl } from "./pull-request-url.js";

const TODO_STATUSES = new Set([
  "to do",
  "todo",
  "backlog",
  "open",
  "new",
  "selected for development",
  "planned",
]);
const DONE_STATUSES = new Set([
  "done",
  "closed",
  "resolved",
  "won't do",
  "wont do",
  "canceled",
  "cancelled",
]);

/**
 * Jira's status category (`statusCategory.key`: `new` / `indeterminate` /
 * `done`, or its name) as a bucket, falling back to the status name
 * (PR Ops' `classify_status_category`).
 */
export function jiraStatusCategory(
  category: string | undefined,
  status: string | undefined,
): JiraStatusCategory {
  const cat = (category ?? "").trim().toLowerCase();
  const name = (status ?? "").trim().toLowerCase();
  if (cat === "done" || cat === "complete" || DONE_STATUSES.has(name)) {
    return "done";
  }
  if (
    cat === "new" ||
    cat === "to do" ||
    cat === "todo" ||
    TODO_STATUSES.has(name)
  ) {
    return "todo";
  }
  if (
    cat === "indeterminate" ||
    cat === "in progress" ||
    name.includes("progress") ||
    name.includes("review")
  ) {
    return "in-progress";
  }
  return "unknown";
}

/** Narrow an untrusted fact value to a `JiraStatusCategory`. */
export function toJiraStatusCategory(value: unknown): JiraStatusCategory {
  return value === "todo" || value === "in-progress" || value === "done"
    ? value
    : "unknown";
}

/** Resolve an issue's status category, falling back to its status name when `unknown`. */
export function resolveJiraStatusCategory(issue: {
  status: string;
  statusCategory: JiraStatusCategory;
}): JiraStatusCategory {
  return issue.statusCategory === "unknown"
    ? jiraStatusCategory(undefined, issue.status)
    : issue.statusCategory;
}

const RANK: Record<JiraStatusCategory, number> = {
  todo: 0,
  "in-progress": 1,
  done: 2,
  unknown: -1,
};

/**
 * Whether an issue already is in `target` (case-insensitive) or in a later
 * status category than `target`'s, i.e. proposing `target` would move it
 * back. A done target is reached by any done status. A target whose bucket
 * cannot be told counts as in progress; an issue whose bucket cannot be
 * told is never past it.
 */
export function jiraStatusAtOrPast(
  issue: { status: string; statusCategory: JiraStatusCategory },
  target: string,
  targetCategory?: JiraStatusCategory,
): boolean {
  if (issue.status.trim().toLowerCase() === target.trim().toLowerCase()) {
    return true;
  }
  const guessed = targetCategory ?? jiraStatusCategory(undefined, target);
  // Done is terminal: any done status counts as there (PR Ops never re-closes).
  if (guessed === "done") return issue.statusCategory === "done";
  const targetRank = RANK[guessed === "unknown" ? "in-progress" : guessed];
  return RANK[issue.statusCategory] > targetRank;
}

/** The proposal facts the `jira` source adds to a task's issue. */
export interface JiraProposalFacts {
  /** The PR is open (not draft) and the issue is short of `reviewStatus`. */
  proposeReview: boolean;
  /** The PR merged (no deploy pipeline) or the task landed, and the issue is short of `doneStatus`. */
  proposeDone: boolean;
  /** Which moment `proposeDone` is about (`null` while it is not). */
  doneTrigger: "merged" | "landed" | null;
}

/**
 * PR Ops' `propose_jira_updates`, per task: only the task's own PR (author
 * role) counts. Review: the PR is open and ready for review. Done: the PR
 * merged and the repository has no deploy environments (nothing to wait
 * for), or the task landed (Done, completed) after its deploys. Skipped when
 * the issue is already in that status or a later status category.
 */
export function jiraProposalFacts(
  task: Pick<AutomationTaskView, "phase" | "outcome" | "pr">,
  environments: number,
  issue: { status: string; statusCategory: JiraStatusCategory },
  settings: Pick<JiraSourceSettings, "reviewStatus" | "doneStatus">,
): JiraProposalFacts {
  const pr = task.pr && task.pr.role === "author" ? task.pr : null;
  const proposeReview =
    !!settings.reviewStatus &&
    pr?.state === "open" &&
    task.phase !== "done" &&
    !jiraStatusAtOrPast(issue, settings.reviewStatus);
  const landed = task.phase === "done" && task.outcome === "completed";
  const doneTrigger =
    pr?.state === "merged" && (environments === 0 || landed)
      ? environments === 0
        ? "merged"
        : "landed"
      : null;
  const proposeDone =
    !!settings.doneStatus &&
    doneTrigger !== null &&
    !jiraStatusAtOrPast(issue, settings.doneStatus, "done");
  return {
    proposeReview,
    proposeDone,
    doneTrigger: proposeDone ? doneTrigger : null,
  };
}

/** The transition leading to `target`: by target status name, else by transition name (case-insensitive). */
export function pickJiraTransition(
  transitions: readonly JiraTransition[],
  target: string,
): JiraTransition | undefined {
  const wanted = target.trim().toLowerCase();
  return (
    transitions.find((t) => t.to.name.trim().toLowerCase() === wanted) ??
    transitions.find((t) => t.name.trim().toLowerCase() === wanted)
  );
}

/** A `jiraApply` button's `with`, validated. */
export function parseJiraApplyInput(value: unknown): JiraApplyInput {
  const input = (value ?? {}) as Record<string, unknown>;
  const key =
    typeof input.key === "string" ? input.key.trim().toUpperCase() : "";
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(key)) {
    throw new Error(
      `jiraApply needs an issue key (got ${JSON.stringify(input.key)})`,
    );
  }
  const status =
    typeof input.status === "string" && input.status.trim()
      ? input.status.trim()
      : undefined;
  const comment =
    input.comment === true || input.comment === "true"
      ? true
      : typeof input.comment === "string" &&
          input.comment.trim() &&
          input.comment !== "false"
        ? input.comment.trim()
        : undefined;
  if (!status && !comment) {
    throw new Error("jiraApply needs a status or a comment");
  }
  const prNumber = Number(input.prNumber);
  return {
    key,
    ...(status ? { status } : {}),
    ...(comment !== undefined ? { comment } : {}),
    ...(typeof input.prUrl === "string" && input.prUrl
      ? { prUrl: input.prUrl }
      : {}),
    ...(Number.isInteger(prNumber) && prNumber > 0 ? { prNumber } : {}),
    ...(typeof input.repository === "string" && input.repository
      ? { repository: input.repository }
      : {}),
    ...(typeof input.prTitle === "string" && input.prTitle
      ? { prTitle: input.prTitle }
      : {}),
    ...(input.event === "landed" || input.event === "merged"
      ? { event: input.event }
      : {}),
  };
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * PR Ops' `build_progress_comment`, trimmed: `**PR merged, 1 Dec.**
 * [acme/widgets#12](url) merged — Title.` (or `**Deployed, 1 Dec.** …
 * merged and deployed.` for a landed task).
 */
export function jiraProgressComment(input: JiraApplyInput, now: Date): string {
  const day = `${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]}`;
  const fromUrl = input.prUrl ? parsePullRequestUrl(input.prUrl) : undefined;
  const repositoryId = fromUrl?.repositoryId ?? input.repository ?? "";
  const segments = repositoryId.split("/");
  const repo = segments.length === 3 ? segments.slice(1).join("/") : "";
  const number = fromUrl?.number ?? input.prNumber;
  const label = number ? `${repo}#${number}` : "the pull request";
  const link = input.prUrl ? `[${label}](${input.prUrl})` : label;
  if (input.event === "landed") {
    return `**Deployed, ${day}.** ${link} merged and deployed.`;
  }
  const title = input.prTitle?.trim();
  return `**PR merged, ${day}.** ${link} merged${title ? ` — ${title}` : ""}.`;
}
