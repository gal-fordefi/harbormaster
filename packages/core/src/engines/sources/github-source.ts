// Built-in source `github`: per task PR facts (subject `task/<id>`, entity
// `pr` → `github.pr.*` events), read from the PR status the refresh tick
// already observed (one batched GraphQL call per repository, see
// GithubPrAccess.statusMany), so the source adds no GitHub round trips of
// its own. Opt-in unbound facts (settings `watchReviewRequests`,
// `watchAuthoredPrs`, `watchMentions`): open PRs you authored / requesting
// the viewer's review / mentioning
// the viewer (entities `reviewRequest` / `mention`), searched at most every
// `searchIntervalMs`. Review requests come with how you were asked and are
// filtered by the `reviewRequests*` settings (engines/review-request-filter.ts,
// docs/pr-ops-port/reviewers.md). Auth is `gh`'s.

import type {
  JsonSchema,
  SearchedPullRequest,
  Snapshot,
  Source,
  SourceContext,
  SourcePullRequestFacts,
} from "../../contracts/automations.js";
import type { ReviewRequestHit } from "../../contracts/reviewers.js";
import {
  DEFAULT_GITHUB_SEARCH_INTERVAL_MS,
  DEFAULT_GITHUB_WATCH_AUTHORED_PRS,
  DEFAULT_GITHUB_WATCH_MENTIONS,
  DEFAULT_GITHUB_WATCH_REVIEW_REQUESTS,
  SETTINGS_DESCRIPTION,
} from "../../contracts/settings.js";
import { isPollDue } from "../../utilities/poll.js";
import { errorMessage } from "../../utilities/timed.js";
import { taskSubject } from "../automations/snapshot-diff.js";
import {
  blockerLines,
  DEFAULT_BLOCKER_PATTERNS,
  summarizeFailingChecks,
} from "../pr-care.js";
import { authoredPrFacts } from "../pr-intake.js";
import {
  reviewRequestFilterSettings,
  reviewRequestSkipReason,
} from "../review-request-filter.js";
import { pullRequestTargetEnvironment } from "../target-environment.js";

export const GITHUB_SOURCE_ID = "github";

const UNBOUND_ENTITIES = {
  reviewRequest: "is:pr is:open review-requested:@me",
  authoredPr: "is:pr is:open author:@me",
  mention: "is:pr is:open mentions:@me",
} as const;

const GITHUB_SETTINGS_PREFIX = "sources.github.settings.";

/** Derive the reviewer/filter properties of `githubSource.settingsSchema` from `SETTINGS_DESCRIPTION` (single source of truth). */
function reviewerSettingsSchema(): Record<string, JsonSchema> {
  const properties: Record<string, JsonSchema> = {};
  for (const setting of SETTINGS_DESCRIPTION) {
    if (!setting.key.startsWith(GITHUB_SETTINGS_PREFIX)) continue;
    const prop = setting.key.slice(GITHUB_SETTINGS_PREFIX.length);
    if (!prop.startsWith("reviewRequests") && !prop.startsWith("reviewer")) {
      continue;
    }
    properties[prop] = {
      type: setting.type,
      title: setting.title,
      ...(setting.min !== undefined ? { minimum: setting.min } : {}),
      ...(setting.max !== undefined ? { maximum: setting.max } : {}),
      ...(setting.default !== null ? { default: setting.default } : {}),
      description: setting.help,
    };
  }
  return properties;
}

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
      watchAuthoredPrs: {
        type: "boolean",
        title: "Create a task for each open PR I authored",
        default: DEFAULT_GITHUB_WATCH_AUTHORED_PRS,
        description:
          "Emit github.authoredPr.* for open pull requests you authored.",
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
        description:
          "Minimum time between review-request, authored-PR, and mention searches.",
      },
      ...reviewerSettingsSchema(),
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
  const failing =
    status.checkContexts !== undefined
      ? summarizeFailingChecks(status.checkContexts)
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
    failingChecks: failing?.names ?? status.failingChecks ?? null,
    failingRunIds: failing?.runIds ?? status.failingRunIds ?? null,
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
  ).filter((entity) => {
    if (entity === "reviewRequest") {
      return typeof ctx.settings.watchReviewRequests === "boolean"
        ? ctx.settings.watchReviewRequests
        : DEFAULT_GITHUB_WATCH_REVIEW_REQUESTS;
    }
    if (entity === "authoredPr") {
      return typeof ctx.settings.watchAuthoredPrs === "boolean"
        ? ctx.settings.watchAuthoredPrs
        : DEFAULT_GITHUB_WATCH_AUTHORED_PRS;
    }
    return typeof ctx.settings.watchMentions === "boolean"
      ? ctx.settings.watchMentions
      : DEFAULT_GITHUB_WATCH_MENTIONS;
  });
  const search = ctx.services.github.searchPullRequests;
  if (wanted.length === 0 || !search) return [];
  const cursor = (ctx.cursor ?? {}) as GithubCursor;
  const interval =
    typeof ctx.settings.searchIntervalMs === "number"
      ? ctx.settings.searchIntervalMs
      : DEFAULT_GITHUB_SEARCH_INTERVAL_MS;
  const now = ctx.now();
  const keep = (entity: string): Snapshot[] =>
    ctx.previous
      .filter((entry) => entry.entity === entity)
      .map((entry) => ({ ...entry, stale: true }));
  if (!isPollDue(cursor.lastSearchAt, now, interval)) {
    return wanted.flatMap(keep);
  }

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
          facts:
            entity === "authoredPr" ? authoredPrFacts(hit) : searchFacts(hit),
        });
      }
    } catch (error) {
      const label =
        entity === "reviewRequest"
          ? "review-request"
          : entity === "authoredPr"
            ? "authored-PR"
            : "mention";
      ctx.warn(`GitHub ${label} search failed: ${errorMessage(error)}`);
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
