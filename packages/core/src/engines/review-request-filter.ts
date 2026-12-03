// Engine: which incoming review requests the github source keeps
// (`reviewRequest` facts), ported from PR Ops' `review_filter` (pr_ops.py's
// review-queue pass): drafts, PRs you already reviewed at their current
// head, PRs idle for longer than the max age, team / CODEOWNERS-only asks,
// and team asks that another human already approved or reviewed. Pure; the
// settings are `sources.github.settings.reviewRequests*`.

import type { ReviewRequestHit } from "../contracts/reviewers.js";
import {
  DEFAULT_GITHUB_REVIEW_REQUESTS_MAX_AGE_DAYS,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_DRAFTS,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_REVIEWED,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_ONLY,
  DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_WHEN_REVIEWED,
} from "../contracts/settings.js";
import { MS_PER_DAY } from "../utilities/poll.js";

/** The filters, as the github source reads them from its settings. */
export interface ReviewRequestFilterSettings {
  skipDrafts: boolean;
  /** Skip PRs whose current head you already reviewed. */
  skipReviewed: boolean;
  /** Skip asks that reach you only through a team or CODEOWNERS. */
  skipTeamOnly: boolean;
  /** Skip team / CODEOWNERS asks another human already approved or reviewed at the head. */
  skipTeamWhenOthersReviewed: boolean;
  /** Skip PRs with no activity for longer than this; 0 = no limit. */
  maxAgeDays: number;
}

/** PR Ops' `review_filter` defaults (`config.example.json`). */
export const DEFAULT_REVIEW_REQUEST_FILTERS: ReviewRequestFilterSettings = {
  skipDrafts: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_DRAFTS,
  skipReviewed: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_REVIEWED,
  skipTeamOnly: DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_ONLY,
  skipTeamWhenOthersReviewed:
    DEFAULT_GITHUB_REVIEW_REQUESTS_SKIP_TEAM_WHEN_REVIEWED,
  maxAgeDays: DEFAULT_GITHUB_REVIEW_REQUESTS_MAX_AGE_DAYS,
};

/** Why a review request is filtered out, `undefined` when it is kept. */
export type ReviewRequestSkipReason =
  | "draft"
  | "reviewed"
  | "stale"
  | "team-only"
  | "team-already-reviewed";

export function reviewRequestSkipReason(
  hit: ReviewRequestHit,
  settings: ReviewRequestFilterSettings,
  now: Date,
): ReviewRequestSkipReason | undefined {
  if (settings.skipDrafts && hit.isDraft) return "draft";
  if (settings.skipReviewed && hit.viewerReviewedHead) return "reviewed";
  const activity = hit.updatedAt ?? hit.createdAt;
  if (settings.maxAgeDays > 0 && activity) {
    const idleMs = now.getTime() - Date.parse(activity);
    if (idleMs > settings.maxAgeDays * MS_PER_DAY) return "stale";
  }
  if (!hit.requestedDirectly) {
    if (settings.skipTeamOnly) return "team-only";
    if (
      settings.skipTeamWhenOthersReviewed &&
      (hit.approvedByOthers || hit.othersReviewedHead)
    ) {
      return "team-already-reviewed";
    }
  }
  return undefined;
}

/** The filter settings from raw `sources.github.settings` (defaults for absent or mistyped values). */
export function reviewRequestFilterSettings(
  settings: Readonly<Record<string, unknown>>,
): ReviewRequestFilterSettings {
  const flag = (key: string, fallback: boolean) =>
    typeof settings[key] === "boolean" ? (settings[key] as boolean) : fallback;
  const age = settings.reviewRequestsMaxAgeDays;
  return {
    skipDrafts: flag(
      "reviewRequestsSkipDrafts",
      DEFAULT_REVIEW_REQUEST_FILTERS.skipDrafts,
    ),
    skipReviewed: flag(
      "reviewRequestsSkipReviewed",
      DEFAULT_REVIEW_REQUEST_FILTERS.skipReviewed,
    ),
    skipTeamOnly: flag(
      "reviewRequestsSkipTeamOnly",
      DEFAULT_REVIEW_REQUEST_FILTERS.skipTeamOnly,
    ),
    skipTeamWhenOthersReviewed: flag(
      "reviewRequestsSkipTeamWhenReviewed",
      DEFAULT_REVIEW_REQUEST_FILTERS.skipTeamWhenOthersReviewed,
    ),
    maxAgeDays:
      typeof age === "number" && Number.isFinite(age) && age >= 0
        ? age
        : DEFAULT_REVIEW_REQUEST_FILTERS.maxAgeDays,
  };
}
