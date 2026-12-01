// Built-in source `github`: per task PR facts (subject `task/<id>`, entity
// `pr` → `github.pr.*` events), read from the PR status the refresh tick
// already observed (one batched GraphQL call per repository, see
// GithubPrAccess.statusMany), so the source adds no GitHub round trips of
// its own. Opt-in unbound facts (settings `watchReviewRequests`,
// `watchMentions`): open PRs requesting the viewer's review / mentioning
// the viewer (entities `reviewRequest` / `mention`), searched at most every
// `searchIntervalMs`. Review requests come with how you were asked and are
// filtered by the `reviewRequests*` settings (engines/review-request-filter.ts,
// docs/pr-ops-port/reviewers.md). Auth is `gh`'s.

import type {
  SearchedPullRequest,
  Snapshot,
  Source,
  SourceContext,
  SourcePullRequestFacts,
} from "../../contracts/automations.js";
import type { ReviewRequestHit } from "../../contracts/reviewers.js";
import {
  DEFAULT_GITHUB_REVIEW_REQUESTS_MAX_AGE_DAYS,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_DRAFTS,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_REVIEWED,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_ONLY,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_WHEN_REVIEWED,
  DEFAULT_GITHUB_REVIEWER_BOTS,
  DEFAULT_GITHUB_REVIEWER_EXCLUDE,
  DEFAULT_GITHUB_REVIEWER_FALLBACK,
  DEFAULT_GITHUB_SEARCH_INTERVAL_MS,
  DEFAULT_GITHUB_WATCH_MENTIONS,
  DEFAULT_GITHUB_WATCH_REVIEW_REQUESTS,
} from "../../contracts/settings.js";
import { taskSubject } from "../automations/snapshot-diff.js";
import { blockerLines, DEFAULT_BLOCKER_PATTERNS } from "../pr-care.js";
import {
  reviewRequestFilterSettings,
  reviewRequestSkipReason,
} from "../review-request-filter.js";
import { pullRequestTargetEnvironment } from "../target-environment.js";

export const GITHUB_SOURCE_ID = "github";

const UNBOUND_ENTITIES = {
  reviewRequest: "is:pr is:open review-requested:@me",
  mention: "is:pr is:open mentions:@me",
} as const;

/** The github source's review-request filter and reviewer-suggestion settings. */
const REVIEWER_SETTINGS_SCHEMA = {
  reviewRequestsSkipDrafts: {
    type: "boolean",
    title: "Ignore review requests on drafts",
    default: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_DRAFTS,
  },
  reviewRequestsSkipReviewed: {
    type: "boolean",
    title: "Ignore pull requests I already reviewed",
    default: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_REVIEWED,
    description: "At their latest commit.",
  },
  reviewRequestsSkipTeamOnly: {
    type: "boolean",
    title: "Only direct review requests",
    default: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_ONLY,
    description: "Ignore requests that reach you through a team or CODEOWNERS.",
  },
  reviewRequestsSkipTeamWhenReviewed: {
    type: "boolean",
    title: "Skip team requests someone else reviewed",
    default: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_WHEN_REVIEWED,
  },
  reviewRequestsMaxAgeDays: {
    type: "integer",
    title: "Ignore inactive review requests after (days)",
    minimum: 0,
    maximum: 365,
    default: DEFAULT_GITHUB_REVIEW_REQUESTS_MAX_AGE_DAYS,
    description: "0 keeps them all.",
  },
  reviewerExclude: {
    type: "string",
    title: "Never suggest as reviewers",
    default: DEFAULT_GITHUB_REVIEWER_EXCLUDE,
    description: "Comma-separated GitHub logins.",
  },
  reviewerBots: {
    type: "string",
    title: "Bot accounts",
    default: DEFAULT_GITHUB_REVIEWER_BOTS,
    description: "Comma-separated GitHub logins treated as bots.",
  },
  reviewerFallback: {
    type: "string",
    title: "Fallback reviewers",
    default: DEFAULT_GITHUB_REVIEWER_FALLBACK,
    description:
      "Comma-separated GitHub logins suggested when history names nobody.",
  },
} as const;

export const githubSource: Source = {
  id: GITHUB_SOURCE_ID,
  title: "GitHub",
  interval: 0,
  settingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      watchReviewRequests: {
        type: "boolean",
        title: "Create a task when someone requests my review",
        default: DEFAULT_GITHUB_WATCH_REVIEW_REQUESTS,
        description:
          "Emit github.reviewRequest.* for open PRs requesting your review.",
      },
      watchMentions: {
        type: "boolean",
        title: "Create a task when a pull request mentions me",
        default: DEFAULT_GITHUB_WATCH_MENTIONS,
        description: "Emit github.mention.* for open PRs that mention you.",
      },
      searchIntervalMs: {
        type: "integer",
        title: "Check interval (ms)",
        minimum: 60000,
        default: DEFAULT_GITHUB_SEARCH_INTERVAL_MS,
        description: "Minimum time between review-request/mention searches.",
      },
      ...REVIEWER_SETTINGS_SCHEMA,
      blockerPatterns: {
        type: "array",
        items: { type: "string" },
        title: "Blocker patterns",
        default: [...DEFAULT_BLOCKER_PATTERNS],
        description:
          "Case-insensitive regular expressions; a PR whose title or a body line matches one is `blocked` (PR care never touches it).",
      },
    },
  },
  async snapshot(ctx) {
    const snapshots: Snapshot[] = [];
    const previousSubjects = new Set(
      ctx.previous.map((entry) => entry.subject),
    );
    for (const task of ctx.tasks) {
      const subject = taskSubject(task.id);
      const observed = ctx.services.github.observed(task.id);
      if (!observed) {
        // Not observed this tick (lookup failed, done task, ...): a known
        // subject keeps its facts; nothing new appears.
        if (previousSubjects.has(subject) && task.phase !== "done") {
          snapshots.push({ subject, entity: "pr", facts: {}, stale: true });
        }
        continue;
      }
      if (!observed.status) continue;
      snapshots.push({
        subject,
        entity: "pr",
        facts: pullRequestFacts(observed.status, blockerPatterns(ctx)),
      });
    }
    snapshots.push(...(await unboundSnapshots(ctx)));
    return snapshots;
  },
};

/** `settings.blockerPatterns` when it is a list of strings, else PR Ops' defaults. */
function blockerPatterns(ctx: SourceContext): readonly string[] {
  const configured = ctx.settings.blockerPatterns;
  return Array.isArray(configured) &&
    configured.every((pattern) => typeof pattern === "string")
    ? configured
    : DEFAULT_BLOCKER_PATTERNS;
}

/** The diffable facts of one PR (absent values are `null`, never missing). */
export function pullRequestFacts(
  status: SourcePullRequestFacts,
  patterns: readonly string[] = DEFAULT_BLOCKER_PATTERNS,
): Record<string, unknown> {
  const blockers =
    status.title !== undefined || status.body !== undefined
      ? blockerLines(status.title, status.body, patterns)
      : undefined;
  const state =
    status.state === "MERGED"
      ? "merged"
      : status.state === "CLOSED"
        ? "closed"
        : status.isDraft
          ? "draft"
          : "open";
  return {
    number: status.number,
    url: status.url,
    state,
    reviewDecision: status.reviewDecision
      ? status.reviewDecision.toLowerCase()
      : null,
    changesRequestedOnHead: status.changesRequestedOnHead ?? null,
    humanFeedbackOnHead: status.humanFeedbackOnHead ?? null,
    reviewRequested: status.reviewRequested,
    reviewSubmitted: status.reviewSubmitted,
    headSha: status.headRefOid ?? null,
    merged: status.state === "MERGED",
    mergedAt: status.mergedAt ?? null,
    mergeCommit: status.mergeCommit?.oid ?? null,
    closed: status.closed ?? status.state !== "OPEN",
    isDraft: status.isDraft,
    checks: status.checks ?? null,
    unresolvedThreads: status.unresolvedThreads ?? null,
    lastAuthorActivityAt: status.lastAuthorActivityAt ?? null,
    lastReviewerActivityAt: status.lastReviewerActivityAt ?? null,
    author: status.author ?? null,
    viewerIsAuthor: status.viewerIsAuthor ?? null,
    targetEnvironment: pullRequestTargetEnvironment(status) ?? null,
    reviewersRequested:
      status.reviewRequested ||
      (status.humanReviewSubmitted ?? status.reviewSubmitted),
    // PR care (docs/pr-ops-port/pr-care.md).
    mergeable: status.mergeable ?? null,
    failingChecks: status.failingChecks ?? null,
    failingRunIds: status.failingRunIds ?? null,
    unresolvedThreadsUntouched: status.unresolvedThreadsUntouched ?? null,
    blocked: blockers ? blockers.length > 0 : null,
  };
}

interface GithubCursor {
  lastSearchAt?: string;
}

async function unboundSnapshots(ctx: SourceContext): Promise<Snapshot[]> {
  const wanted = (
    Object.keys(UNBOUND_ENTITIES) as Array<keyof typeof UNBOUND_ENTITIES>
  ).filter((entity) =>
    entity === "reviewRequest"
      ? typeof ctx.settings.watchReviewRequests === "boolean"
        ? ctx.settings.watchReviewRequests
        : DEFAULT_GITHUB_WATCH_REVIEW_REQUESTS
      : typeof ctx.settings.watchMentions === "boolean"
        ? ctx.settings.watchMentions
        : DEFAULT_GITHUB_WATCH_MENTIONS,
  );
  const search = ctx.services.github.searchPullRequests;
  if (wanted.length === 0 || !search) return [];
  const cursor = (ctx.cursor ?? {}) as GithubCursor;
  const interval =
    typeof ctx.settings.searchIntervalMs === "number"
      ? ctx.settings.searchIntervalMs
      : DEFAULT_GITHUB_SEARCH_INTERVAL_MS;
  const now = ctx.now();
  const due =
    !cursor.lastSearchAt ||
    now.getTime() - Date.parse(cursor.lastSearchAt) >= interval;
  const keep = (entity: string): Snapshot[] =>
    ctx.previous
      .filter((entry) => entry.entity === entity)
      .map((entry) => ({ ...entry, stale: true }));
  if (!due) return wanted.flatMap(keep);

  const snapshots: Snapshot[] = [];
  let searched = false;
  const searchReviewRequests = ctx.services.github.searchReviewRequests;
  for (const entity of wanted) {
    try {
      if (entity === "reviewRequest" && searchReviewRequests) {
        // Filtered requests are left out, so one that stops being filtered
        // (a draft marked ready, new activity) appears then.
        const filters = reviewRequestFilterSettings(ctx.settings);
        const hits = await searchReviewRequests();
        searched = true;
        for (const hit of hits) {
          if (reviewRequestSkipReason(hit, filters, now)) continue;
          snapshots.push({
            subject: `github/${entity}/${hit.repository}#${hit.number}`,
            entity,
            facts: reviewRequestFacts(hit),
          });
        }
        continue;
      }
      const hits = await search(UNBOUND_ENTITIES[entity]);
      searched = true;
      for (const hit of hits) {
        snapshots.push({
          subject: `github/${entity}/${hit.repository}#${hit.number}`,
          entity,
          facts: searchFacts(hit),
        });
      }
    } catch (error) {
      ctx.warn(
        `GitHub ${entity === "reviewRequest" ? "review-request" : "mention"} search failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      snapshots.push(...keep(entity));
    }
  }
  if (searched) ctx.setCursor({ lastSearchAt: now.toISOString() });
  return snapshots;
}

function searchFacts(hit: SearchedPullRequest): Record<string, unknown> {
  return {
    repository: hit.repository,
    number: hit.number,
    url: hit.url,
    title: hit.title,
    author: hit.author ?? null,
  };
}

/**
 * A review request's facts: the search facts plus how you were asked. No
 * age: a time-varying fact would diff (and emit an event) every tick; CEL
 * can compare `createdAt` with `event.time`.
 */
export function reviewRequestFacts(
  hit: ReviewRequestHit,
): Record<string, unknown> {
  return {
    ...searchFacts(hit),
    isDraft: hit.isDraft,
    createdAt: hit.createdAt ?? null,
    requestedDirectly: hit.requestedDirectly,
    requestedAsCodeOwner: hit.requestedAsCodeOwner,
    teamSlugs: hit.teamSlugs,
    viewerHasReviewed: hit.viewerHasReviewed,
    viewerReviewedHead: hit.viewerReviewedHead,
  };
}
