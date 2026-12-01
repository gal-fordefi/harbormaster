// Reviewer suggestion contracts (docs/pr-ops-port/reviewers.md): who to
// ask for a review of an author task's PR, ranked from the repository's
// history (ported from PR Ops' `pick_reviewer_for_pr`), and the enriched
// review-request search behind the github source's `reviewRequest` facts.
// Plain types; the ranking lives in engines/reviewer-ranking.ts, the gh I/O
// in access/github-reviewer-access.ts, the workflow in
// manager/reviewers-runtime.ts.

import type { PullRequestSearchHit } from "./github.js";

/** One submitted review on a PR. */
export interface PullRequestReviewEntry {
  login: string;
  /** `APPROVED` | `CHANGES_REQUESTED` | `COMMENTED` | `DISMISSED` | `PENDING`. */
  state: string;
  /** ISO time it was submitted, when GitHub reported it. */
  submittedAt?: string;
}

/** Who is already involved in one PR (fresh enough for the suggestion flow). */
export interface PullRequestReviewersState {
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  author?: string;
  /** Users whose review is currently requested. */
  requestedUsers: string[];
  /** Team slugs whose review is currently requested. */
  requestedTeams: string[];
  /** Submitted reviews, oldest first (bots included; the ranking filters). */
  reviews: PullRequestReviewEntry[];
  /** Logins that commented on the PR conversation (bots included). */
  commenters: string[];
}

/** One merged PR as reviewer history sees it. */
export interface ReviewerHistoryPullRequest {
  number: number;
  author?: string;
  /** Changed paths (the first 100). */
  files: string[];
  /** Logins that approved it. */
  approvers: string[];
  mergedAt?: string;
}

/** An open PR requesting the viewer's review, with what the filters need. */
export interface ReviewRequestHit extends PullRequestSearchHit {
  isDraft: boolean;
  createdAt?: string;
  /** The viewer is requested as a user, not through a team and not as a CODEOWNERS owner. */
  requestedDirectly: boolean;
  /** The viewer is requested as a user because CODEOWNERS names them. */
  requestedAsCodeOwner: boolean;
  /** Slugs of the teams whose review is requested (sorted). */
  teamSlugs: string[];
  /** The viewer submitted any review on it. */
  viewerHasReviewed: boolean;
  /** The viewer reviewed the current head commit. */
  viewerReviewedHead: boolean;
  /** A human other than the viewer and the author approved it. */
  approvedByOthers: boolean;
  /** A human other than the viewer and the author reviewed the current head. */
  othersReviewedHead: boolean;
}

/** Who to request reviews from (`requestReviewers`). */
export interface ReviewerRequest {
  users?: string[];
  teams?: string[];
}

/**
 * Resource Access: GitHub reads behind reviewer suggestions and the
 * review-request filters, plus the one write (`requestReviewers`, only ever
 * run from an inbox click). All reads are bounded (fixed page sizes) and
 * memoized for a few minutes; no unbounded history scans.
 */
export interface ReviewerAccess {
  /** The PR's changed paths (the first 100). */
  changedFiles(repositoryId: string, pullRequest: number): Promise<string[]>;
  /** Requested reviewers, submitted reviews and commenters of one PR. */
  pullRequestReviewers(
    repositoryId: string,
    pullRequest: number,
  ): Promise<PullRequestReviewersState>;
  /** The newest merged PRs (≤ `limit`, capped at 30), optionally only `author`'s: the repository's approval history. */
  mergedPullRequests(
    repositoryId: string,
    options: { author?: string; limit: number },
  ): Promise<ReviewerHistoryPullRequest[]>;
  /** Merged PRs behind the newest default-branch commits touching each path (≤ 6 paths × `perPath` commits, capped at 10). */
  mergedPullRequestsTouching(
    repositoryId: string,
    paths: readonly string[],
    perPath: number,
  ): Promise<ReviewerHistoryPullRequest[]>;
  /** The CODEOWNERS text on the default branch (`.github/`, root, `docs/`), `undefined` without one. */
  codeOwners(repositoryId: string): Promise<string | undefined>;
  /** Open PRs requesting the viewer's review (directly or through a team), first 50. */
  searchReviewRequests(): Promise<ReviewRequestHit[]>;
  /** Request reviews (the only write). */
  requestReviewers(
    repositoryId: string,
    pullRequest: number,
    request: ReviewerRequest,
  ): Promise<void>;
}

/** One ranked candidate reviewer. */
export interface ReviewerCandidate {
  login: string;
  /** Which signal ranked them (lower = stronger, see engines/reviewer-ranking.ts). */
  tier: number;
  /** Strength within the tier. */
  score: number;
  /** Plain words: why this person ("approved 2 of your recent PRs touching `a/b.ts` (#12, #9)"). */
  reason: string;
}

/** `suggestReviewers` automation action input. */
export interface SuggestReviewersActionInput {
  /** Candidates offered (default 3, at most 5). */
  limit?: number;
}

/** `with` of a `requestReviewers` inbox button. */
export interface RequestReviewersButtonInput {
  /** `github.com/org/repo` */
  repository: string;
  pullRequest: number;
  reviewers?: string[];
  teams?: string[];
}
