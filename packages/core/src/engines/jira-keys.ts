// Engine: Jira settings normalization and issue-key detection (ported from PR
// Ops' `extract_jira_keys`; docs/pr-ops-port/jira.md). Pure.

import {
  DEFAULT_JIRA_COMMENT_ON_DONE,
  DEFAULT_JIRA_DONE_STATUS,
  DEFAULT_JIRA_POLL_INTERVAL_MS,
  DEFAULT_JIRA_REVIEW_STATUS,
} from "../contracts/settings.js";
import { escapeRegExp } from "../utilities/patterns.js";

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

/**
 * `https://<tenant>.atlassian.net[/path]` without a trailing slash; anything
 * else is `undefined`. Restricting to Jira Cloud (`*.atlassian.net`, default
 * HTTPS port, no userinfo) ensures Basic-auth API tokens are never sent to an
 * arbitrary host.
 */
export function normalizeSiteUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !host.endsWith(".atlassian.net") ||
    host === ".atlassian.net"
  ) {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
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
