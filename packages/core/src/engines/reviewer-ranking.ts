// Engine: who should review a PR, ported from PR Ops' `pick_reviewer_for_pr`
// (workers.py) and widened from "the one best login" to a ranked list. Each
// login is ranked once, at the strongest signal it has; signals in order
// (lower tier wins; the fallback is strictly a last resort):
//
//   1. already engaged on this PR (a CHANGES_REQUESTED / COMMENTED review,
//      then a conversation comment)
//   2. approved the author's merged PRs touching the same files,
//   3. ... the same 2-level directories (`src/engines`),
//   4. ... the same top-level directories,
//   5. recently authored (weight x2) or approved changes to the files /
//      directories across the repository (4 per exact file, 2 per
//      sub-directory, 1 per top directory, per PR),
//   6. CODEOWNERS names them for changed files (new: PR Ops only used
//      CODEOWNERS to filter incoming requests),
//   7. approved the author's merged PRs anywhere in the repository,
//   8. the configured fallback reviewers.
//
// The author, bots (built-in list, `[bot]` logins, configured extras) and
// configured excludes are never candidates. Pure; the history comes from
// ReviewerAccess.

import type {
  PullRequestReviewEntry,
  ReviewerCandidate,
  ReviewerHistoryPullRequest,
} from "../contracts/reviewers.js";
import { type CodeOwnersRule, codeOwnersFor } from "./codeowners.js";

/** PR Ops' built-in bot logins (`bot_logins` adds to them). */
export const DEFAULT_REVIEWER_BOTS: readonly string[] = [
  "dependabot",
  "renovate",
  "github-actions",
  "copilot",
  "claude",
];

/** Candidates offered by default, and the most a suggestion may list. */
export const DEFAULT_REVIEWER_SUGGESTIONS = 3;
export const MAX_REVIEWER_SUGGESTIONS = 5;

const DEFAULT_HISTORY_PATHS = 4;
const DEFAULT_FILE_LIST_LIMIT = 2;
const DEFAULT_PR_REFS_LIMIT = 2;
const MAX_FORMATTED_DIRS = 2;
const ENGAGED_REVIEW_BASE_SCORE = 1_000;
const OWNER_FILE_WEIGHT = 4;
const OWNER_SUBDIR_WEIGHT = 2;
const OWNER_TOPDIR_WEIGHT = 1;
const OWNER_AUTHOR_MULTIPLIER = 2;

export const REVIEWER_TIER = {
  engaged: 1,
  authorFiles: 2,
  authorSubdirs: 3,
  authorDirs: 4,
  owners: 5,
  codeOwners: 6,
  authorRepo: 7,
  fallback: 8,
} as const;

export interface ReviewerRankingInput {
  /** `github.com/org/repo` (its last segment names the repository in reasons). */
  repository: string;
  /** The PR author: never a candidate; "your" in the reasons. */
  author: string;
  /** The PR's changed paths. */
  files: readonly string[];
  /** Reviews already submitted on this PR, oldest first. */
  reviews?: readonly PullRequestReviewEntry[];
  /** Logins that commented on this PR's conversation. */
  commenters?: readonly string[];
  /** The author's recent merged PRs in this repository. */
  authorHistory?: readonly ReviewerHistoryPullRequest[];
  /** Recent merged PRs in this repository (any author; duplicates by number are merged). */
  repoHistory?: readonly ReviewerHistoryPullRequest[];
  codeOwners?: readonly CodeOwnersRule[];
  /** Extra bot logins (case-insensitive). */
  bots?: readonly string[];
  /** Logins never suggested (case-insensitive). */
  exclude?: readonly string[];
  /** Last-resort logins, used only when nothing else ranks. */
  fallback?: readonly string[];
  /** How many to return (default 3, at most 5). */
  limit?: number;
}

type EligibilityCheck = (login: string | undefined) => login is string;
type OfferCandidate = (candidate: ReviewerCandidate) => void;

/** Build an eligibility predicate excluding the author, bots (`[bot]` + defaults + extras), and `exclude`. */
export function buildReviewerEligibility(options: {
  author?: string;
  bots?: readonly string[];
  exclude?: readonly string[];
}): EligibilityCheck {
  const author = (options.author ?? "").toLowerCase();
  const bots = new Set(
    [...DEFAULT_REVIEWER_BOTS, ...(options.bots ?? [])].map((b) =>
      b.toLowerCase(),
    ),
  );
  const excluded = new Set((options.exclude ?? []).map((e) => e.toLowerCase()));
  return (login: string | undefined): login is string => {
    if (!login) return false;
    const lower = login.toLowerCase();
    return (
      lower !== author &&
      !bots.has(lower) &&
      !lower.endsWith("[bot]") &&
      !excluded.has(lower)
    );
  };
}

/** `(sub_dirs_2level, top_dirs_1level)` of some paths (PR Ops `_meaningful_dirs`). */
export function meaningfulDirs(paths: Iterable<string>): {
  subDirs: Set<string>;
  topDirs: Set<string>;
} {
  const subDirs = new Set<string>();
  const topDirs = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    if (parts.length >= 3) {
      subDirs.add(`${parts[0]}/${parts[1]}`);
      topDirs.add(parts[0] as string);
    } else if (parts.length === 2) {
      topDirs.add(parts[0] as string);
    }
  }
  return { subDirs, topDirs };
}

/**
 * The paths worth a path-scoped history lookup for these changed files: the
 * busiest 2-level directories, then top directories, then (for root-level
 * changes) the files themselves; at most `max`.
 */
export function historyPaths(
  files: readonly string[],
  max = DEFAULT_HISTORY_PATHS,
): string[] {
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const subs: string[] = [];
  const tops: string[] = [];
  const roots: string[] = [];
  for (const file of files) {
    const parts = file.split("/").filter(Boolean);
    if (parts.length >= 3) {
      const sub = `${parts[0]}/${parts[1]}`;
      bump(sub);
      if (!subs.includes(sub)) subs.push(sub);
    } else if (parts.length === 2) {
      const top = parts[0] as string;
      bump(top);
      if (!tops.includes(top)) tops.push(top);
    } else if (parts.length === 1) {
      roots.push(file);
    }
  }
  const byCount = (list: string[]) =>
    [...list].sort(
      (a, b) =>
        (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b),
    );
  return [...byCount(subs), ...byCount(tops), ...roots.sort()].slice(0, max);
}

/** Up to `limit` file labels in backticks (last two segments), PR Ops `_fmt_file_list`. */
export function formatFileList(
  paths: readonly string[],
  limit = DEFAULT_FILE_LIST_LIMIT,
): string {
  const unique = [...new Set(paths)].sort();
  if (unique.length === 0) return "";
  const shown = unique.slice(0, limit).map((path) => {
    const parts = path.split("/");
    return `\`${parts.length >= 2 ? parts.slice(-2).join("/") : path}\``;
  });
  if (unique.length > limit) {
    return [...shown, `+${unique.length - limit} more`].join(", ");
  }
  return shown.length === 2 ? `${shown[0]} and ${shown[1]}` : shown.join(", ");
}

/** ` (#12, #9)`: the newest `limit` PR numbers, PR Ops `_fmt_pr_refs`. */
export function formatPullRequestRefs(
  numbers: readonly number[],
  limit = DEFAULT_PR_REFS_LIMIT,
): string {
  const unique = [...new Set(numbers.filter((n) => n > 0))].sort(
    (a, b) => b - a,
  );
  if (unique.length === 0) return "";
  return ` (${unique
    .slice(0, limit)
    .map((n) => `#${n}`)
    .join(", ")})`;
}

function formatDirs(dirs: readonly string[]): string {
  return [...new Set([...dirs].sort())]
    .slice(0, MAX_FORMATTED_DIRS)
    .map((dir) => `\`${dir}/\``)
    .join(", ");
}

function yourPrs(count: number): string {
  return count === 1 ? "your recent PR" : `${count} of your recent PRs`;
}

interface Tally {
  count: number;
  prs: number[];
  labels: string[];
}

class Tallies {
  readonly byLogin = new Map<string, Tally>();
  add(login: string, weight: number, pr: number, labels: readonly string[]) {
    const tally = this.byLogin.get(login) ?? { count: 0, prs: [], labels: [] };
    tally.count += weight;
    if (pr) tally.prs.push(pr);
    tally.labels.push(...labels);
    this.byLogin.set(login, tally);
  }
}

interface OwnerRecord {
  score: number;
  prs: number[];
  authoredFiles: string[];
  approvedFiles: string[];
  authoredDirs: string[];
  approvedDirs: string[];
}

/** Ranked reviewer candidates for one PR (best first). */
export function rankReviewers(
  input: ReviewerRankingInput,
): ReviewerCandidate[] {
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? DEFAULT_REVIEWER_SUGGESTIONS), 1),
    MAX_REVIEWER_SUGGESTIONS,
  );
  const eligible = buildReviewerEligibility({
    author: input.author,
    ...(input.bots ? { bots: input.bots } : {}),
    ...(input.exclude ? { exclude: input.exclude } : {}),
  });
  const fileSet = new Set(input.files.filter(Boolean));
  const targetDirs = meaningfulDirs(fileSet);
  const repoShort = input.repository.split("/").pop() || input.repository;
  const ranked = new Map<string, ReviewerCandidate>();
  const offer: OfferCandidate = (candidate) => {
    const key = candidate.login.toLowerCase();
    const existing = ranked.get(key);
    if (
      !existing ||
      candidate.tier < existing.tier ||
      (candidate.tier === existing.tier && candidate.score > existing.score)
    ) {
      ranked.set(key, candidate);
    }
  };

  rankEngaged(input.reviews, input.commenters, eligible, offer);
  const authorRepo = rankAuthorHistory(
    input.authorHistory ?? [],
    fileSet,
    targetDirs,
    eligible,
    offer,
  );
  rankRepoOwners(input.repoHistory ?? [], fileSet, targetDirs, eligible, offer);
  rankCodeOwners(input.codeOwners, fileSet, eligible, offer);
  for (const [login, tally] of authorRepo.byLogin) {
    offer({
      login,
      tier: REVIEWER_TIER.authorRepo,
      score: tally.count,
      reason: `approved ${yourPrs(tally.count)} in \`${repoShort}\`${formatPullRequestRefs(tally.prs)}`,
    });
  }

  const list = [...ranked.values()].sort(
    (a, b) =>
      a.tier - b.tier ||
      b.score - a.score ||
      a.login.toLowerCase().localeCompare(b.login.toLowerCase()),
  );
  if (list.length > 0) return list.slice(0, limit);
  return rankFallback(input.fallback ?? [], repoShort, limit, eligible);
}

/** Tier 1: reviewers already engaged on this PR (newest review first, then commenters). */
function rankEngaged(
  reviews: readonly PullRequestReviewEntry[] | undefined,
  commenters: readonly string[] | undefined,
  eligible: EligibilityCheck,
  offer: OfferCandidate,
): void {
  [...(reviews ?? [])].reverse().forEach((review, index) => {
    if (!eligible(review.login)) return;
    if (review.state !== "CHANGES_REQUESTED" && review.state !== "COMMENTED") {
      return;
    }
    offer({
      login: review.login,
      tier: REVIEWER_TIER.engaged,
      score: ENGAGED_REVIEW_BASE_SCORE - index,
      reason:
        review.state === "CHANGES_REQUESTED"
          ? "already requested changes on this PR"
          : "already left review comments on this PR",
    });
  });
  for (const login of commenters ?? []) {
    if (!eligible(login)) continue;
    offer({
      login,
      tier: REVIEWER_TIER.engaged,
      score: 0,
      reason: "already commented on this PR",
    });
  }
}

/** Tiers 2–4 (same files / subdirs / top dirs) plus Tier 7 tallies (repo-wide approvers). */
function rankAuthorHistory(
  history: readonly ReviewerHistoryPullRequest[],
  fileSet: ReadonlySet<string>,
  targetDirs: { subDirs: ReadonlySet<string>; topDirs: ReadonlySet<string> },
  eligible: EligibilityCheck,
  offer: OfferCandidate,
): Tallies {
  const authorFiles = new Tallies();
  const authorSubs = new Tallies();
  const authorTops = new Tallies();
  const authorRepo = new Tallies();
  for (const pr of history) {
    const approvers = [...new Set(pr.approvers.filter(eligible))];
    if (approvers.length === 0) continue;
    const prFiles = new Set(pr.files);
    const dirs = meaningfulDirs(prFiles);
    const hitFiles = [...prFiles].filter((file) => fileSet.has(file));
    const hitSubs = [...dirs.subDirs].filter((dir) =>
      targetDirs.subDirs.has(dir),
    );
    const hitTops = [...dirs.topDirs].filter((dir) =>
      targetDirs.topDirs.has(dir),
    );
    for (const login of approvers) {
      authorRepo.add(login, 1, pr.number, []);
      if (hitFiles.length) authorFiles.add(login, 1, pr.number, hitFiles);
      if (hitSubs.length) authorSubs.add(login, 1, pr.number, hitSubs);
      if (hitTops.length) authorTops.add(login, 1, pr.number, hitTops);
    }
  }
  for (const [login, tally] of authorFiles.byLogin) {
    offer({
      login,
      tier: REVIEWER_TIER.authorFiles,
      score: tally.count,
      reason: `approved ${yourPrs(tally.count)} touching ${formatFileList(tally.labels)}${formatPullRequestRefs(tally.prs)}`,
    });
  }
  for (const [tallies, tier] of [
    [authorSubs, REVIEWER_TIER.authorSubdirs],
    [authorTops, REVIEWER_TIER.authorDirs],
  ] as const) {
    for (const [login, tally] of tallies.byLogin) {
      offer({
        login,
        tier,
        score: tally.count,
        reason: `approved ${yourPrs(tally.count)} in ${formatDirs(tally.labels)}${formatPullRequestRefs(tally.prs)}`,
      });
    }
  }
  return authorRepo;
}

/** Tier 5: recent owners (authors x2, approvers x1) of touched files or directories across the repo. */
function rankRepoOwners(
  history: readonly ReviewerHistoryPullRequest[],
  fileSet: ReadonlySet<string>,
  targetDirs: { subDirs: ReadonlySet<string>; topDirs: ReadonlySet<string> },
  eligible: EligibilityCheck,
  offer: OfferCandidate,
): void {
  if (fileSet.size === 0) return;
  const owners = new Map<string, OwnerRecord>();
  const getOrCreate = (login: string): OwnerRecord => {
    const existing = owners.get(login);
    if (existing) return existing;
    const created: OwnerRecord = {
      score: 0,
      prs: [],
      authoredFiles: [],
      approvedFiles: [],
      authoredDirs: [],
      approvedDirs: [],
    };
    owners.set(login, created);
    return created;
  };
  const seen = new Set<number>();
  for (const pr of history) {
    if (seen.has(pr.number)) continue;
    seen.add(pr.number);
    const prFiles = new Set(pr.files);
    const dirs = meaningfulDirs(prFiles);
    const hitFiles = [...prFiles].filter((file) => fileSet.has(file)).sort();
    const hitSubs = [...dirs.subDirs]
      .filter((dir) => targetDirs.subDirs.has(dir))
      .sort();
    const hitTops = [...dirs.topDirs]
      .filter((dir) => targetDirs.topDirs.has(dir))
      .sort();
    if (!hitFiles.length && !hitSubs.length && !hitTops.length) continue;
    const weight = hitFiles.length
      ? OWNER_FILE_WEIGHT
      : hitSubs.length
        ? OWNER_SUBDIR_WEIGHT
        : OWNER_TOPDIR_WEIGHT;
    const dirLabels = hitSubs.length ? hitSubs : hitTops;
    if (eligible(pr.author)) {
      const owner = getOrCreate(pr.author);
      owner.score += weight * OWNER_AUTHOR_MULTIPLIER;
      owner.prs.push(pr.number);
      if (hitFiles.length) owner.authoredFiles.push(...hitFiles);
      else owner.authoredDirs.push(...dirLabels);
    }
    for (const login of new Set(pr.approvers)) {
      if (!eligible(login)) continue;
      const owner = getOrCreate(login);
      owner.score += weight;
      owner.prs.push(pr.number);
      if (hitFiles.length) owner.approvedFiles.push(...hitFiles);
      else owner.approvedDirs.push(...dirLabels);
    }
  }
  for (const [login, owner] of owners) {
    offer({
      login,
      tier: REVIEWER_TIER.owners,
      score: owner.score,
      reason: formatOwnerReason(owner),
    });
  }
}

function formatOwnerReason(owner: OwnerRecord): string {
  const refs = formatPullRequestRefs(owner.prs);
  if (owner.authoredFiles.length && owner.approvedFiles.length) {
    return `recently authored and reviewed changes to ${formatFileList([...owner.authoredFiles, ...owner.approvedFiles])}${refs}`;
  }
  if (owner.authoredFiles.length) {
    return `recently authored changes to ${formatFileList(owner.authoredFiles)}${refs}`;
  }
  if (owner.approvedFiles.length) {
    return `recently reviewed changes to ${formatFileList(owner.approvedFiles)}${refs}`;
  }
  if (owner.authoredDirs.length && owner.approvedDirs.length) {
    return `recently worked on and reviewed ${formatDirs([...owner.authoredDirs, ...owner.approvedDirs])}${refs}`;
  }
  if (owner.authoredDirs.length) {
    return `recently authored changes in ${formatDirs(owner.authoredDirs)}${refs}`;
  }
  return `recently reviewed changes in ${formatDirs(owner.approvedDirs)}${refs}`;
}

/** Tier 6: CODEOWNERS for the changed files. */
function rankCodeOwners(
  rules: readonly CodeOwnersRule[] | undefined,
  fileSet: ReadonlySet<string>,
  eligible: EligibilityCheck,
  offer: OfferCandidate,
): void {
  if (!rules?.length) return;
  const owned = new Map<string, string[]>();
  for (const file of fileSet) {
    for (const login of codeOwnersFor(rules, file).users) {
      if (!eligible(login)) continue;
      owned.set(login, [...(owned.get(login) ?? []), file]);
    }
  }
  for (const [login, files] of owned) {
    offer({
      login,
      tier: REVIEWER_TIER.codeOwners,
      score: files.length,
      reason: `code owner of ${formatFileList(files)}`,
    });
  }
}

/** Tier 8: configured fallback reviewers, strictly when nothing else ranked. */
function rankFallback(
  fallback: readonly string[],
  repoShort: string,
  limit: number,
  eligible: EligibilityCheck,
): ReviewerCandidate[] {
  return [...new Set(fallback.filter(eligible))]
    .slice(0, limit)
    .map((login, index) => ({
      login,
      tier: REVIEWER_TIER.fallback,
      score: -index,
      reason: `no clear file owner in recent \`${repoShort}\` history (your fallback reviewer)`,
    }));
}

/** A comma/space separated login list (a setting's value) as logins, `@` stripped. */
export function parseLoginList(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(/[\s,]+/)
    .map((entry) => entry.trim().replace(/^@/, ""))
    .filter(Boolean);
}
