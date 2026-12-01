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
export function historyPaths(files: readonly string[], max = 4): string[] {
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
export function formatFileList(paths: readonly string[], limit = 2): string {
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
  limit = 2,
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
    .slice(0, 2)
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

/** Ranked reviewer candidates for one PR (best first). */
export function rankReviewers(
  input: ReviewerRankingInput,
): ReviewerCandidate[] {
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? DEFAULT_REVIEWER_SUGGESTIONS), 1),
    MAX_REVIEWER_SUGGESTIONS,
  );
  const author = input.author.toLowerCase();
  const bots = new Set(
    [...DEFAULT_REVIEWER_BOTS, ...(input.bots ?? [])].map((b) =>
      b.toLowerCase(),
    ),
  );
  const excluded = new Set((input.exclude ?? []).map((e) => e.toLowerCase()));
  const eligible = (login: string | undefined): login is string => {
    if (!login) return false;
    const lower = login.toLowerCase();
    return (
      lower !== author &&
      !bots.has(lower) &&
      !lower.endsWith("[bot]") &&
      !excluded.has(lower)
    );
  };

  const fileSet = new Set(input.files.filter(Boolean));
  const { subDirs, topDirs } = meaningfulDirs(fileSet);
  const repoShort = input.repository.split("/").pop() || input.repository;
  const ranked = new Map<string, ReviewerCandidate>();
  const offer = (candidate: ReviewerCandidate) => {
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

  // 1. Already engaged on this PR: the newest review first, then commenters.
  const reviews = [...(input.reviews ?? [])].reverse();
  reviews.forEach((review, index) => {
    if (!eligible(review.login)) return;
    if (review.state !== "CHANGES_REQUESTED" && review.state !== "COMMENTED") {
      return;
    }
    offer({
      login: review.login,
      tier: REVIEWER_TIER.engaged,
      score: 1000 - index,
      reason:
        review.state === "CHANGES_REQUESTED"
          ? "already requested changes on this PR"
          : "already left review comments on this PR",
    });
  });
  for (const login of input.commenters ?? []) {
    if (!eligible(login)) continue;
    offer({
      login,
      tier: REVIEWER_TIER.engaged,
      score: 0,
      reason: "already commented on this PR",
    });
  }

  // 2-4 and 7. Approvers of the author's merged PRs.
  const authorFiles = new Tallies();
  const authorSubs = new Tallies();
  const authorTops = new Tallies();
  const authorRepo = new Tallies();
  for (const pr of input.authorHistory ?? []) {
    const approvers = [...new Set(pr.approvers.filter(eligible))];
    if (approvers.length === 0) continue;
    const prFiles = new Set(pr.files);
    const dirs = meaningfulDirs(prFiles);
    const hitFiles = [...prFiles].filter((file) => fileSet.has(file));
    const hitSubs = [...dirs.subDirs].filter((dir) => subDirs.has(dir));
    const hitTops = [...dirs.topDirs].filter((dir) => topDirs.has(dir));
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

  // 5. Recent owners (authors and approvers) of the files across the repository.
  if (fileSet.size > 0) {
    const owners = new Map<
      string,
      {
        score: number;
        prs: number[];
        authoredFiles: string[];
        approvedFiles: string[];
        authoredDirs: string[];
        approvedDirs: string[];
      }
    >();
    const entry = (login: string) => {
      const existing = owners.get(login);
      if (existing) return existing;
      const created = {
        score: 0,
        prs: [] as number[],
        authoredFiles: [] as string[],
        approvedFiles: [] as string[],
        authoredDirs: [] as string[],
        approvedDirs: [] as string[],
      };
      owners.set(login, created);
      return created;
    };
    const seen = new Set<number>();
    for (const pr of input.repoHistory ?? []) {
      if (seen.has(pr.number)) continue;
      seen.add(pr.number);
      const prFiles = new Set(pr.files);
      const dirs = meaningfulDirs(prFiles);
      const hitFiles = [...prFiles].filter((file) => fileSet.has(file)).sort();
      const hitSubs = [...dirs.subDirs]
        .filter((dir) => subDirs.has(dir))
        .sort();
      const hitTops = [...dirs.topDirs]
        .filter((dir) => topDirs.has(dir))
        .sort();
      if (!hitFiles.length && !hitSubs.length && !hitTops.length) continue;
      const weight = hitFiles.length ? 4 : hitSubs.length ? 2 : 1;
      const dirLabels = hitSubs.length ? hitSubs : hitTops;
      if (eligible(pr.author)) {
        const owner = entry(pr.author);
        owner.score += weight * 2;
        owner.prs.push(pr.number);
        if (hitFiles.length) owner.authoredFiles.push(...hitFiles);
        else owner.authoredDirs.push(...dirLabels);
      }
      for (const login of new Set(pr.approvers)) {
        if (!eligible(login)) continue;
        const owner = entry(login);
        owner.score += weight;
        owner.prs.push(pr.number);
        if (hitFiles.length) owner.approvedFiles.push(...hitFiles);
        else owner.approvedDirs.push(...dirLabels);
      }
    }
    for (const [login, owner] of owners) {
      const refs = formatPullRequestRefs(owner.prs);
      let reason: string;
      if (owner.authoredFiles.length && owner.approvedFiles.length) {
        reason = `recently authored and reviewed changes to ${formatFileList([...owner.authoredFiles, ...owner.approvedFiles])}${refs}`;
      } else if (owner.authoredFiles.length) {
        reason = `recently authored changes to ${formatFileList(owner.authoredFiles)}${refs}`;
      } else if (owner.approvedFiles.length) {
        reason = `recently reviewed changes to ${formatFileList(owner.approvedFiles)}${refs}`;
      } else if (owner.authoredDirs.length && owner.approvedDirs.length) {
        reason = `recently worked on and reviewed ${formatDirs([...owner.authoredDirs, ...owner.approvedDirs])}${refs}`;
      } else if (owner.authoredDirs.length) {
        reason = `recently authored changes in ${formatDirs(owner.authoredDirs)}${refs}`;
      } else {
        reason = `recently reviewed changes in ${formatDirs(owner.approvedDirs)}${refs}`;
      }
      offer({ login, tier: REVIEWER_TIER.owners, score: owner.score, reason });
    }
  }

  // 6. CODEOWNERS.
  if (input.codeOwners?.length) {
    const owned = new Map<string, string[]>();
    for (const file of fileSet) {
      for (const login of codeOwnersFor(input.codeOwners, file).users) {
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

  // 8. Strictly last resort.
  return [...new Set((input.fallback ?? []).filter(eligible))]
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
