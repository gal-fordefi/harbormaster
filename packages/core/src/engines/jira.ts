// Engine: the Jira bridge's pure rules, ported from PR Ops' jira_bridge.py
// (extract_jira_keys, classify_status_category, propose_jira_updates,
// build_progress_comment). Issue-key detection from a task's PR title,
// branch and title; status buckets; which update to propose at which PR
// lifecycle moment (never a write: proposals become inbox items, and only
// the `jiraApply` button writes); matching a target status to a transition.

import type { AutomationTaskView } from "../contracts/automations.js";
import type {
  JiraApplyInput,
  JiraStatusCategory,
  JiraTransition,
} from "../contracts/jira.js";
import {
  DEFAULT_JIRA_COMMENT_ON_DONE,
  DEFAULT_JIRA_DONE_STATUS,
  DEFAULT_JIRA_POLL_INTERVAL_MS,
  DEFAULT_JIRA_REVIEW_STATUS,
} from "../contracts/settings.js";
import { parsePullRequestUrl } from "./pull-request-url.js";

// --- Settings -----------------------------------------------------------

/** `sources.jira.settings` with defaults applied. */
export interface JiraSourceSettings {
  /** Normalized (`https://acme.atlassian.net`), `undefined` = Jira not configured. */
  siteUrl?: string;
  email?: string;
  /** Upper-cased project keys; empty = any `[A-Z][A-Z0-9]+-\d+` key. */
  projectKeys: string[];
  pollIntervalMs: number;
  /** Status to propose when the PR opens / is ready for review; empty = never. */
  reviewStatus: string;
  /** Status to propose when the PR merges / the task lands; empty = never. */
  doneStatus: string;
  commentOnDone: boolean;
}

/** Read the (schema-validated) settings, applying the defaults. */
export function jiraSettings(
  raw: Readonly<Record<string, unknown>>,
): JiraSourceSettings {
  const siteUrl = normalizeSiteUrl(raw.siteUrl);
  const email =
    typeof raw.email === "string" && raw.email.trim()
      ? raw.email.trim()
      : undefined;
  const keys = Array.isArray(raw.projectKeys)
    ? raw.projectKeys
    : typeof raw.projectKeys === "string"
      ? raw.projectKeys.split(/[,\s]+/)
      : [];
  return {
    ...(siteUrl ? { siteUrl } : {}),
    ...(email ? { email } : {}),
    projectKeys: [
      ...new Set(
        keys
          .map((key) => String(key).trim().toUpperCase())
          .filter((key) => /^[A-Z][A-Z0-9]*$/.test(key)),
      ),
    ],
    pollIntervalMs:
      typeof raw.pollIntervalMs === "number" && raw.pollIntervalMs > 0
        ? raw.pollIntervalMs
        : DEFAULT_JIRA_POLL_INTERVAL_MS,
    reviewStatus:
      typeof raw.reviewStatus === "string"
        ? raw.reviewStatus.trim()
        : DEFAULT_JIRA_REVIEW_STATUS,
    doneStatus:
      typeof raw.doneStatus === "string"
        ? raw.doneStatus.trim()
        : DEFAULT_JIRA_DONE_STATUS,
    commentOnDone:
      typeof raw.commentOnDone === "boolean"
        ? raw.commentOnDone
        : DEFAULT_JIRA_COMMENT_ON_DONE,
  };
}

/** `https://host[/path]` without a trailing slash; anything else is `undefined`. */
export function normalizeSiteUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** `<siteUrl>/browse/<KEY>`. */
export function jiraBrowseUrl(siteUrl: string, key: string): string {
  return `${siteUrl}/browse/${encodeURIComponent(key)}`;
}

// --- Issue-key detection ------------------------------------------------

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The key matcher (global): the project keys when given, else any `[A-Z][A-Z0-9]+-\d+`. */
export function jiraKeyPattern(
  projectKeys: readonly string[],
  ignoreCase = false,
): RegExp {
  const flags = ignoreCase ? "gi" : "g";
  const keys = projectKeys.filter(Boolean).map(escapeRegExp);
  const body =
    keys.length > 0 ? `(?:${keys.join("|")})-\\d+` : "[A-Z][A-Z0-9]+-\\d+";
  return new RegExp(`(?<![A-Za-z0-9])(${body})(?![A-Za-z0-9])`, flags);
}

const LEADING_KEY =
  /^\s*(?:\[\s*)?([A-Za-z][A-Za-z0-9]+-\d+)(?:\s*\]|\s*[:\-–—\s]|$)/;

export interface JiraKeySources {
  prTitle?: string | null | undefined;
  branch?: string | null | undefined;
  taskTitle?: string | null | undefined;
}

/**
 * Issue keys in priority order (PR Ops' `extract_jira_keys`, plus the task
 * title): (1) a key leading the PR title (`[SEC-16] …`, `SEC-82: …`),
 * (2) keys in the branch (case-insensitive only with configured project
 * keys: `gal/in-2589-fix`), (3) the PR title's other keys, (4) the task
 * title the same way (leading key first). Keys are upper-cased and
 * deduplicated; `primary` is the first.
 */
export function detectJiraKeys(
  sources: JiraKeySources,
  projectKeys: readonly string[] = [],
): { primary?: string; keys: string[] } {
  const strict = jiraKeyPattern(projectKeys);
  const branchPattern = jiraKeyPattern(projectKeys, projectKeys.length > 0);
  const keys: string[] = [];
  const add = (raw: string): void => {
    const key = raw.toUpperCase();
    if (!keys.includes(key)) keys.push(key);
  };
  // A title's leading key is also its first match, so order holds.
  const fromTitle = (title: string): void => {
    for (const match of title.matchAll(strict)) {
      if (match[1]) add(match[1]);
    }
  };
  const prTitle = sources.prTitle ?? "";
  const lead = LEADING_KEY.exec(prTitle)?.[1];
  if (lead && fullMatch(strict, lead)) add(lead);
  for (const match of (sources.branch ?? "").matchAll(branchPattern)) {
    if (match[1]) add(match[1]);
  }
  fromTitle(prTitle);
  fromTitle(sources.taskTitle ?? "");
  return { ...(keys[0] ? { primary: keys[0] } : {}), keys };
}

function fullMatch(pattern: RegExp, text: string): boolean {
  return new RegExp(
    `^(?:${pattern.source})$`,
    pattern.flags.replace("g", ""),
  ).test(text);
}

// --- Status buckets -----------------------------------------------------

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

// --- Proposals ----------------------------------------------------------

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

// --- Applying -----------------------------------------------------------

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
