// Built-in source `jira` (docs/pr-ops-port/jira.md): per task whose PR
// title, branch or title names a Jira issue key, the issue's facts
// (subject `task/<id>`, entity `issue` → `jira.issue.*` events) plus the
// proposal facts (`proposeReview` / `proposeDone`, engines/jira.ts) the
// shipped automations turn into approval-gated inbox items. Issues are
// fetched at most every `pollIntervalMs` (the cursor keeps the last poll
// and each task's key); between polls the cached issue facts are reused
// and only the proposal facts are recomputed from the board, so a PR that
// opens or merges proposes on the very next tick. Idle (no facts, no
// warnings) until `siteUrl` is set.

import type {
  AutomationTaskView,
  Snapshot,
  Source,
  SourceContext,
  SourceServices,
} from "../../contracts/automations.js";
import {
  JIRA_KEYCHAIN_SERVICE,
  JiraAuthError,
  type JiraIssue,
  JiraRateLimitError,
  type JiraSite,
} from "../../contracts/jira.js";
import {
  DEFAULT_JIRA_COMMENT_ON_DONE,
  DEFAULT_JIRA_DONE_STATUS,
  DEFAULT_JIRA_POLL_INTERVAL_MS,
  DEFAULT_JIRA_REVIEW_STATUS,
} from "../../contracts/settings.js";
import { forEachConcurrently } from "../../utilities/concurrency.js";
import { isPollDue } from "../../utilities/poll.js";
import { errorMessage } from "../../utilities/timed.js";
import { taskSubject } from "../automations/snapshot-diff.js";
import {
  detectJiraKeys,
  type JiraSourceSettings,
  jiraProposalFacts,
  jiraSettings,
  resolveJiraStatusCategory,
  toJiraStatusCategory,
} from "../jira.js";

export const JIRA_SOURCE_ID = "jira";

const FETCH_CONCURRENCY = 4;

interface JiraCursor {
  lastPollAt?: string;
  /** The key each task resolved to (kept while its PR title is not observed). */
  keys?: Record<string, string>;
  /** The last poll failed as a whole (credentials, rate limit): new keys wait for the next poll. */
  failing?: boolean;
  /** The "no Jira access" warning was given. */
  warnedNoAccess?: boolean;
}

export const jiraSource: Source = {
  id: JIRA_SOURCE_ID,
  title: "Jira",
  interval: 0,
  settingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      siteUrl: {
        type: "string",
        title: "Jira site",
        pattern: "^(https://.+)?$",
        description:
          "Your Jira Cloud site, e.g. https://acme.atlassian.net. Empty = Jira off.",
      },
      email: {
        type: "string",
        title: "Atlassian account email",
        description: `The account the API token belongs to (or HARBORMASTER_JIRA_EMAIL). The token lives in the keychain (service ${JIRA_KEYCHAIN_SERVICE}) or HARBORMASTER_JIRA_TOKEN, never here.`,
      },
      projectKeys: {
        type: "array",
        title: "Project keys",
        items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9]*$" },
        description:
          "Only these projects' keys are detected (SEC, INFRA). Empty = any ABC-123 key.",
      },
      pollIntervalMs: {
        type: "integer",
        title: "Check interval (ms)",
        minimum: 60000,
        default: DEFAULT_JIRA_POLL_INTERVAL_MS,
        description: "Minimum time between Jira issue reads.",
      },
      reviewStatus: {
        type: "string",
        title: "Status when the PR is ready for review",
        default: DEFAULT_JIRA_REVIEW_STATUS,
        description: "Proposed when the task's PR opens. Empty = never.",
      },
      doneStatus: {
        type: "string",
        title: "Status when the work lands",
        default: DEFAULT_JIRA_DONE_STATUS,
        description:
          "Proposed when the PR merges (no deploy pipeline) or the task lands after its deploys. Empty = never.",
      },
      commentOnDone: {
        type: "boolean",
        title: "Comment with the PR link when it lands",
        default: DEFAULT_JIRA_COMMENT_ON_DONE,
      },
    },
  },
  async snapshot(ctx) {
    const settings = jiraSettings(ctx.settings);
    if (!settings.siteUrl) return [];
    const cursor = (ctx.cursor ?? {}) as JiraCursor;
    const jira = ctx.services.jira;
    if (!jira) {
      if (!cursor.warnedNoAccess) {
        ctx.warn(
          "Jira: sources.jira.settings.siteUrl is set, but this Harbormaster host has no Jira access; Jira issues are not read.",
        );
        ctx.setCursor({ ...cursor, warnedNoAccess: true });
      }
      return [];
    }
    const site: JiraSite = {
      siteUrl: settings.siteUrl,
      ...(settings.email ? { email: settings.email } : {}),
    };
    const now = ctx.now();
    const keys = taskKeys(ctx, settings, cursor.keys ?? {});
    const previous = new Map(
      ctx.previous
        .filter((entry) => entry.entity === "issue")
        .map((entry) => [entry.subject, entry.facts]),
    );
    const due =
      jira.consumePollRequest?.() === true ||
      isPollDue(cursor.lastPollAt, now, settings.pollIntervalMs);

    const { issues, wanted } = selectDueTasks(keys, previous, due, cursor);
    const failure = await fetchJiraIssues(
      wanted,
      site,
      jira,
      previous,
      issues,
      (message) => ctx.warn(message),
    );
    if (failure) ctx.warn(`Jira: ${failure}`);

    const byTask = new Map(ctx.tasks.map((task) => [task.id, task]));
    const snapshots: Snapshot[] = [];
    for (const [taskId, facts] of issues) {
      const task = byTask.get(taskId);
      if (!task) continue;
      snapshots.push({
        subject: taskSubject(taskId),
        entity: "issue",
        facts: withProposals(facts, task, ctx, settings),
      });
    }
    ctx.setCursor({
      ...(due
        ? { lastPollAt: now.toISOString() }
        : cursor.lastPollAt
          ? { lastPollAt: cursor.lastPollAt }
          : {}),
      keys: Object.fromEntries(keys),
      ...(failure
        ? { failing: true }
        : !due && cursor.failing
          ? { failing: true }
          : {}),
    } satisfies JiraCursor);
    return snapshots;
  },
};

function selectDueTasks(
  keys: ReadonlyMap<string, string>,
  previous: ReadonlyMap<string, Record<string, unknown>>,
  due: boolean,
  cursor: JiraCursor,
): {
  issues: Map<string, Record<string, unknown>>;
  wanted: Array<{ taskId: string; key: string }>;
} {
  const issues = new Map<string, Record<string, unknown>>();
  const wanted: Array<{ taskId: string; key: string }> = [];
  for (const [taskId, key] of keys) {
    const cached = previous.get(taskSubject(taskId));
    if (!due && cached?.key === key) {
      issues.set(taskId, cached);
    } else if (due || !cursor.failing) {
      wanted.push({ taskId, key });
    } else if (cached?.key === key) {
      issues.set(taskId, cached);
    }
  }
  return { issues, wanted };
}

async function fetchJiraIssues(
  wanted: ReadonlyArray<{ taskId: string; key: string }>,
  site: JiraSite,
  jira: NonNullable<SourceServices["jira"]>,
  previous: ReadonlyMap<string, Record<string, unknown>>,
  issues: Map<string, Record<string, unknown>>,
  warn: (message: string) => void,
): Promise<string | undefined> {
  let failure: string | undefined;
  await forEachConcurrently(
    wanted,
    FETCH_CONCURRENCY,
    async ({ taskId, key }) => {
      const cached = previous.get(taskSubject(taskId));
      if (failure) {
        if (cached?.key === key) issues.set(taskId, cached);
        return;
      }
      try {
        const issue = await jira.issue(site, key);
        if (issue) issues.set(taskId, issueFacts(issue));
      } catch (error) {
        const message = errorMessage(error);
        if (cached?.key === key) issues.set(taskId, cached);
        if (isWholePollFailure(error)) {
          failure ??= message;
        } else {
          warn(`Jira ${key}: ${message}`);
        }
      }
    },
  );
  return failure;
}

/**
 * Each task's issue key: detected from its PR title (when this tick
 * observed it), branch and title; a task whose PR title is not observed
 * keeps the key it resolved to before, so the key never flickers.
 */
function taskKeys(
  ctx: SourceContext,
  settings: JiraSourceSettings,
  previous: Readonly<Record<string, string>>,
): Map<string, string> {
  const keys = new Map<string, string>();
  for (const task of ctx.tasks) {
    const prTitle = ctx.services.github.observed(task.id)?.status?.title;
    const detected = detectJiraKeys(
      { prTitle, branch: task.branch, taskTitle: task.title },
      settings.projectKeys,
    ).primary;
    const key =
      prTitle === undefined ? (previous[task.id] ?? detected) : detected;
    if (key) keys.set(task.id, key);
  }
  return keys;
}

/** Credentials and rate limits fail every key alike: stop the poll, warn once. */
function isWholePollFailure(error: unknown): boolean {
  return error instanceof JiraAuthError || error instanceof JiraRateLimitError;
}

/** The diffable facts of one issue (absent values are `null`, never missing). */
export function issueFacts(issue: JiraIssue): Record<string, unknown> {
  return {
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    statusCategory: resolveJiraStatusCategory(issue),
    priority: issue.priority ?? null,
    assignee: issue.assignee ?? null,
    issueType: issue.issueType ?? null,
    parentKey: issue.parent?.key ?? null,
    parentSummary: issue.parent?.summary ?? null,
    labels: issue.labels,
    url: issue.url,
  };
}

function withProposals(
  facts: Record<string, unknown>,
  task: AutomationTaskView,
  ctx: SourceContext,
  settings: JiraSourceSettings,
): Record<string, unknown> {
  const environments = task.repository
    ? (ctx.repositories.find((repo) => repo.id === task.repository)?.deployment
        .environments.length ?? 0)
    : 0;
  const proposals = jiraProposalFacts(
    task,
    environments,
    {
      status: typeof facts.status === "string" ? facts.status : "",
      statusCategory: toJiraStatusCategory(facts.statusCategory),
    },
    settings,
  );
  return {
    ...facts,
    reviewStatus: settings.reviewStatus,
    doneStatus: settings.doneStatus,
    commentOnDone: settings.commentOnDone,
    ...proposals,
  };
}
