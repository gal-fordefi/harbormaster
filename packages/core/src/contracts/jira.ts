// Jira bridge contracts (docs/pr-ops-port/jira.md): the built-in `jira`
// source's issue facts, the task's cached issue (the board chip), the
// approval-gated `jiraApply` inbox button, and the Jira Cloud REST access
// boundary. Plain types only; the REST client is access/jira-rest-access.ts,
// key detection and proposal logic engines/jira.ts, the apply flow
// manager/jira-runtime.ts.

/** Where an issue lives: the Jira Cloud site and the account that reads it. */
export const JIRA_KEYCHAIN_SERVICE = "harbormaster-jira";

/** The Jira credentials were missing or rejected (HTTP 401 / 403). */
export class JiraAuthError extends Error {
  override readonly name = "JiraAuthError";
}

/** Jira answered 429 and asked for a longer wait than we hold a refresh for. */
export class JiraRateLimitError extends Error {
  override readonly name = "JiraRateLimitError";
}

export interface JiraSite {
  /** `https://acme.atlassian.net` (no trailing slash). */
  siteUrl: string;
  /** Atlassian account email; falls back to `HARBORMASTER_JIRA_EMAIL`. */
  email?: string;
}

/** A status bucket, normalized from Jira's status category. */
export type JiraStatusCategory = "todo" | "in-progress" | "done" | "unknown";

/** One issue as the access layer reads it (Jira Cloud REST v3). */
export interface JiraIssue {
  key: string;
  summary: string;
  status: string;
  statusCategory: JiraStatusCategory;
  priority?: string;
  assignee?: string;
  issueType?: string;
  /** Parent issue (the epic, on team-managed and modern company-managed projects). */
  parent?: { key: string; summary?: string };
  labels: string[];
  /** `<siteUrl>/browse/<key>`. */
  url: string;
  /** Issue `fields.updated` when the row came from search (omitted on single-issue reads). */
  updatedAt?: string;
}

/** Bounded JQL search (`POST /rest/api/3/search/jql`). */
export interface JiraSearchRequest {
  jql: string;
  maxResults: number;
}

export const DEFAULT_JIRA_LIST_ASSIGNED_JQL =
  "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
export const DEFAULT_JIRA_LIST_MAX_RESULTS = 100;
/** In-memory cache for `listJiraTickets` (the Jira page refresh bypasses it). */
export const DEFAULT_JIRA_LIST_CACHE_TTL_MS = 180_000;

/** One Harbormaster task that names this Jira key. */
export interface JiraListTaskLink {
  taskId: string;
  title: string;
}

/** A pull request on a task that names this Jira key. */
export interface JiraListPullRequestLink {
  number: number;
  url?: string;
}

/** One row on the Jira page / `harbormaster jira list`. */
export interface JiraListRow {
  key: string;
  summary: string;
  status: string;
  statusCategory: JiraStatusCategory;
  url: string;
  updatedAt: string;
  priority?: string;
  assignee?: string;
  issueType?: string;
  parent?: { key: string; summary?: string };
  assignedToMe: boolean;
  linkedFromTask: boolean;
  tasks: JiraListTaskLink[];
  pullRequests: JiraListPullRequestLink[];
}

export interface ListJiraTicketsOptions {
  /** Bypass the in-memory cache and read Jira again. */
  refresh?: boolean;
}

export type JiraListErrorKind = "auth" | "rate_limit" | "other";

export interface ListJiraTicketsResult {
  status: "ok" | "unconfigured" | "error";
  rows?: JiraListRow[];
  fetchedAt?: string;
  cached?: boolean;
  cacheTtlMs?: number;
  message?: string;
  errorKind?: JiraListErrorKind;
}

/** One workflow transition available from the issue's current status. */
export interface JiraTransition {
  id: string;
  /** The transition's own name ("Start review"). */
  name: string;
  /** The status it leads to ("In Review"). */
  to: { name: string; statusCategory: JiraStatusCategory };
}

/** An Atlassian Document Format document (opaque at the type level). */
export interface JiraAdfDocument {
  type: "doc";
  version: 1;
  content: unknown[];
}

/**
 * Resource Access: Jira Cloud REST v3. Credentials (email + API token) come
 * from the macOS keychain (service `harbormaster-jira`, account = email) or
 * `HARBORMASTER_JIRA_EMAIL` / `HARBORMASTER_JIRA_TOKEN`; they never appear in
 * config, errors, or logs.
 */
export interface JiraAccess {
  /** The issue, or `undefined` when it does not exist (or is not visible). */
  issue(site: JiraSite, key: string): Promise<JiraIssue | undefined>;
  /** JQL search; issues are mapped like `issue`, newest-first when the JQL orders that way. */
  search(site: JiraSite, request: JiraSearchRequest): Promise<JiraIssue[]>;
  transitions(site: JiraSite, key: string): Promise<JiraTransition[]>;
  /** Run a transition by id (resolved by `pickJiraTransition` in `engines/jira.ts`). */
  transition(site: JiraSite, key: string, transitionId: string): Promise<void>;
  /** Add a comment (markdown-ish text, converted to ADF by the access layer). */
  comment(site: JiraSite, key: string, body: string): Promise<{ id: string }>;
}

/** The task's issue as the board shows it (`Task.jira`, synced from the `jira` source's facts). */
export interface TaskJiraIssue {
  key: string;
  summary?: string;
  status: string;
  statusCategory: JiraStatusCategory;
  url: string;
}

/**
 * `jiraApply` inbox button input (`InboxButton.with`). Nothing is written
 * to Jira until the button is pressed.
 */
export interface JiraApplyInput {
  key: string;
  /** Target status name; absent / empty = comment only. */
  status?: string;
  /**
   * `true`: post the default progress comment (built from `pr*`); a string:
   * that text (markdown links, bold, code); absent / `false` / empty: none.
   */
  comment?: boolean | string;
  prUrl?: string;
  prNumber?: number;
  /** `github.com/org/repo`. */
  repository?: string;
  prTitle?: string;
  /** What happened: `merged` (default) or `landed` (fully deployed). */
  event?: "merged" | "landed";
}

/** What pressing `jiraApply` did (`ResolveInboxItemResult.jira`). */
export interface JiraApplyResult {
  key: string;
  /** The status moved to; absent when no transition ran. */
  transitionedTo?: string;
  commented: boolean;
  /** One line for a toast / the audit log. */
  detail: string;
}
