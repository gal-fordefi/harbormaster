// Resource Access: gh-CLI-shelling-out implementation of PullRequestAccess.
// Ported from pi-home's src/access/github-pr-access.ts, reshaped around
// Harbormaster's normalized repository id ("github.com/org/repo") instead of
// a RepositoryRef with a raw remote URL — `apiPath`/`--repo` both derive
// straight from the id, so this access service needs no repository lookup of
// its own. Execute is injectable so tests fake `gh`/`git` without touching a
// network or a real remote.

import type {
  CommitLogEntry,
  PullRequestAccess,
  PullRequestSearchHit,
  PullRequestStatus,
} from "../contracts/github.js";
import { LruMap } from "../utilities/lru-map.js";
import { LONG_RUN_TIMEOUT_MS, type RunOptions, run } from "../utilities/run.js";

interface GhReview {
  state?: string;
  commit?: { oid?: string } | null;
  author?: { login?: string } | null;
  authorAssociation?: string;
  submittedAt?: string;
}
interface GhComment {
  author?: { login?: string } | null;
  authorAssociation?: string;
  createdAt?: string;
}
interface GhPr {
  number: number;
  url: string;
  author?: { login?: string } | null;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft?: boolean;
  reviewDecision?: PullRequestStatus["reviewDecision"];
  reviewRequests?: unknown[];
  reviews?: GhReview[];
  headRefOid?: string;
  mergeCommit?: { oid?: string } | null;
  baseRefName?: string;
  headRefName?: string;
  mergedAt?: string | null;
  closed?: boolean;
  body?: string | null;
  labels?: Array<{ name?: string }> | null;
  /** GraphQL only (gh's `--json` has no equivalent). */
  viewerDidAuthor?: boolean;
  /** Derived from GraphQL connections (see `fromGraphql`). */
  derived?: {
    checks?: string;
    unresolvedThreads?: number;
    lastAuthorActivityAt?: string;
    lastReviewerActivityAt?: string;
  };
}

/** A PR node from the batched GraphQL lookup (connections instead of gh's flattened lists). */
interface GqlPr
  extends Omit<GhPr, "reviewRequests" | "reviews" | "labels" | "derived"> {
  /** Asked for by `view` only. */
  title?: string;
  labels?: { nodes?: Array<{ name?: string }> | null } | null;
  reviewRequests?: { totalCount?: number } | null;
  reviews?: { nodes?: GhReview[] | null } | null;
  reviewThreads?: { nodes?: Array<{ isResolved?: boolean }> | null } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        committedDate?: string;
        statusCheckRollup?: { state?: string } | null;
      } | null;
    }> | null;
  } | null;
  comments?: { nodes?: GhComment[] | null } | null;
}

export type Execute = (
  command: string,
  args: string[],
  cwd?: string,
  options?: RunOptions,
) => Promise<string>;

/** Overrides the `gh` binary (and only `gh`) for e2e: a tiny fake CLI stands in for a real GitHub login. Mirrors `HARBORMASTER_PI_COMMAND` (see `harness/pi-adapter.ts`). */
const GH_COMMAND_ENV = "HARBORMASTER_GH_COMMAND";

/** Branches per batched GraphQL lookup: keeps one query's node budget small. */
const STATUS_BATCH_SIZE = 20;

/**
 * Wall-clock limit for the refresh tick's batched PR lookup. GitHub ends
 * any request it spends more than ~10s on with an error of its own, so a
 * `gh` call still silent at 20s is a stalled connection, not slow work;
 * waiting longer only holds the single-flight refresh (a healthy batch
 * answers in ~2s). The next tick (~30s later) is the retry.
 */
export const STATUS_LOOKUP_TIMEOUT_MS = 20_000;

/** The PR fields `find` asks `gh pr list --json` for, as a GraphQL selection (same order). */
const PR_GRAPHQL_FIELDS = `number url state isDraft author { login } reviewDecision
reviewRequests { totalCount }
reviews(last: 100) { nodes { state commit { oid } author { login } authorAssociation submittedAt } }
headRefOid mergeCommit { oid } baseRefName headRefName mergedAt closed viewerDidAuthor
reviewThreads(first: 100) { nodes { isResolved } }
commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
comments(last: 50) { nodes { author { login } authorAssociation createdAt } }
body labels(first: 20) { nodes { name } }`;

/** Entries kept per memo cache: far above one refresh's working set (one per deploy-stage SHA pair). */
const MEMO_CAPACITY = 200;

/** `gh`-CLI-shelling-out implementation of {@link PullRequestAccess}. */
export class GithubPrAccess implements PullRequestAccess {
  /** Ancestry between two fixed commits never changes, so results never go stale (LRU-capped only to bound memory). */
  private readonly ancestry = new LruMap<string, boolean>(MEMO_CAPACITY);
  /** History reachable from a fixed commit is immutable; LRU-capped too. */
  private readonly commitLogs = new LruMap<string, CommitLogEntry[]>(
    MEMO_CAPACITY,
  );

  constructor(
    private readonly execute: Execute = (command, args, cwd, options) =>
      run(
        command === "gh" ? process.env[GH_COMMAND_ENV] || "gh" : command,
        args,
        cwd,
        // A push runs the user's pre-push hooks: allow it the long limit.
        command === "git" && args[0] === "push"
          ? { timeoutMs: LONG_RUN_TIMEOUT_MS }
          : options,
      ),
  ) {}

  async containsCommit(
    repositoryId: string,
    ancestorOid: string,
    descendantOid: string,
  ): Promise<boolean> {
    if (
      !/^[0-9a-f]{7,40}$/i.test(ancestorOid) ||
      !/^[0-9a-f]{7,40}$/i.test(descendantOid)
    ) {
      throw new Error("Commit comparison requires hexadecimal OIDs");
    }
    const key = `${repositoryId}:${ancestorOid.toLowerCase()}:${descendantOid.toLowerCase()}`;
    const cached = this.ancestry.get(key);
    if (cached !== undefined) return cached;
    // status describes head relative to base: base...head being "ahead" or
    // "identical" means the ancestor commit is contained in the descendant.
    const output = await this.execute("gh", [
      "api",
      `repos/${this.apiPath(repositoryId)}/compare/${ancestorOid}...${descendantOid}`,
      "--jq",
      ".status",
      ...this.hostnameArgs(repositoryId),
    ]);
    const status = output.trim();
    if (!["ahead", "behind", "identical", "diverged"].includes(status)) {
      throw new Error(
        `Unexpected GitHub compare status: ${status || "(empty)"}`,
      );
    }
    const contained = status === "ahead" || status === "identical";
    this.ancestry.set(key, contained);
    return contained;
  }

  async commitLog(
    repositoryId: string,
    startOid: string,
    limit: number,
  ): Promise<CommitLogEntry[]> {
    if (!/^[0-9a-f]{7,40}$/i.test(startOid)) {
      throw new Error("Commit log requires a hexadecimal OID");
    }
    const capped = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const key = `${repositoryId}:${startOid.toLowerCase()}:${capped}`;
    const cached = this.commitLogs.get(key);
    if (cached) return cached;
    const output = await this.execute("gh", [
      "api",
      `repos/${this.apiPath(repositoryId)}/commits?sha=${startOid}&per_page=${capped}`,
      "--jq",
      '[.[] | {oid: .sha, subject: (.commit.message | split("\n")[0])}]',
      ...this.hostnameArgs(repositoryId),
    ]);
    const parsed: unknown = JSON.parse(output);
    if (
      !Array.isArray(parsed) ||
      parsed.some(
        (entry) =>
          !entry ||
          typeof entry.oid !== "string" ||
          typeof entry.subject !== "string",
      )
    ) {
      throw new Error("Unexpected GitHub commit log payload");
    }
    const entries = parsed as CommitLogEntry[];
    this.commitLogs.set(key, entries);
    return entries;
  }

  async status(
    repositoryId: string,
    branch: string,
  ): Promise<PullRequestStatus | undefined> {
    return this.find(repositoryId, branch, "all");
  }

  async ensureOpen(
    repositoryId: string,
    branch: string,
    worktreePath: string,
    title: string,
    body: string,
    baseBranch: string,
  ): Promise<PullRequestStatus> {
    const existing = await this.find(repositoryId, branch, "open");
    if (existing) return this.markReady(repositoryId, branch, existing);

    await this.execute(
      "git",
      ["push", "--set-upstream", "origin", branch],
      worktreePath,
    );
    const createOutput = await this.execute(
      "gh",
      [
        "pr",
        "create",
        "--repo",
        this.ghRepo(repositoryId),
        "--base",
        baseBranch,
        "--head",
        branch,
        "--title",
        title,
        "--body",
        body,
      ],
      worktreePath,
    );
    const created = await this.find(repositoryId, branch, "open");
    if (created) return this.markReady(repositoryId, branch, created);

    // GitHub's list endpoint can briefly lag behind a successful creation. gh
    // prints the canonical PR URL, so use it rather than failing the transition.
    const url = createOutput
      .trim()
      .split(/\s+/)
      .find((part) => /^https?:\/\//.test(part));
    const number = url?.match(/\/pull\/(\d+)\/?$/)?.[1];
    if (!url || !number) {
      throw new Error("Pull request was created but could not be found");
    }
    return {
      number: Number(number),
      url,
      state: "OPEN",
      isDraft: false,
      reviewRequested: false,
      reviewSubmitted: false,
      checkedAt: new Date().toISOString(),
    };
  }

  async squashMerge(
    repositoryId: string,
    pullRequestNumber: number,
    branch: string,
  ): Promise<PullRequestStatus> {
    await this.execute("gh", [
      "pr",
      "merge",
      String(pullRequestNumber),
      "--repo",
      this.ghRepo(repositoryId),
      "--squash",
    ]);
    const merged = await this.find(repositoryId, branch, "all");
    if (merged?.state !== "MERGED") {
      throw new Error("Pull request squash merge did not complete");
    }
    return merged;
  }

  private async markReady(
    repositoryId: string,
    branch: string,
    pullRequest: PullRequestStatus,
  ): Promise<PullRequestStatus> {
    if (!pullRequest.isDraft) return pullRequest;
    await this.execute("gh", [
      "pr",
      "ready",
      String(pullRequest.number),
      "--repo",
      this.ghRepo(repositoryId),
    ]);
    const refreshed = await this.find(repositoryId, branch, "open");
    return {
      ...(refreshed ?? pullRequest),
      isDraft: false,
      checkedAt: new Date().toISOString(),
    };
  }

  private async find(
    repositoryId: string,
    branch: string,
    state: "all" | "open",
  ): Promise<PullRequestStatus | undefined> {
    const output = await this.execute("gh", [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      state,
      "--limit",
      "1",
      "--repo",
      this.ghRepo(repositoryId),
      "--json",
      "number,url,state,isDraft,author,reviewDecision,reviewRequests,reviews,headRefOid,mergeCommit,baseRefName,headRefName,mergedAt,closed,body,labels",
    ]);
    const parsed: unknown = JSON.parse(output);
    const pr = (parsed as GhPr[])[0];
    return pr
      ? this.toStatus(repositoryId, pr, pr.reviewRequests?.length ?? 0)
      : undefined;
  }

  /**
   * One `gh api graphql` call per {@link STATUS_BATCH_SIZE} branches instead
   * of a `gh pr list` per branch: each alias asks for exactly what `find`'s
   * `--head <branch> --state all --limit 1` does (newest PR first, any
   * state). Branch names travel as GraphQL variables, never spliced into
   * the query text.
   */
  async statusMany(
    repositoryId: string,
    branches: readonly string[],
  ): Promise<Map<string, PullRequestStatus | undefined>> {
    const { owner, name } = this.ownerAndName(repositoryId);
    const unique = [...new Set(branches)];
    const statuses = new Map<string, PullRequestStatus | undefined>();
    for (let start = 0; start < unique.length; start += STATUS_BATCH_SIZE) {
      const chunk = unique.slice(start, start + STATUS_BATCH_SIZE);
      const variables = chunk.map((_, index) => `$h${index}: String!`);
      const aliases = chunk.map(
        (_, index) =>
          `b${index}: pullRequests(headRefName: $h${index}, first: 1, states: [OPEN, CLOSED, MERGED], orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...pr } }`,
      );
      const query = [
        `query($owner: String!, $name: String!, ${variables.join(", ")}) {`,
        "  repository(owner: $owner, name: $name) {",
        ...aliases.map((alias) => `    ${alias}`),
        "  }",
        "}",
        `fragment pr on PullRequest { title ${PR_GRAPHQL_FIELDS.replace(/\n/g, " ")} }`,
      ].join("\n");
      const output = await this.execute(
        "gh",
        [
          "api",
          "graphql",
          "-f",
          `query=${query}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          ...chunk.flatMap((branch, index) => ["-f", `h${index}=${branch}`]),
          ...this.hostnameArgs(repositoryId),
        ],
        undefined,
        { timeoutMs: STATUS_LOOKUP_TIMEOUT_MS },
      );
      const repository = (
        JSON.parse(output) as {
          data?: { repository?: Record<string, { nodes?: GqlPr[] } | null> };
        }
      ).data?.repository;
      if (!repository) {
        throw new Error("Unexpected GitHub GraphQL payload: no repository");
      }
      chunk.forEach((branch, index) => {
        const connection = repository[`b${index}`];
        if (!connection || !Array.isArray(connection.nodes)) {
          throw new Error(
            `Unexpected GitHub GraphQL payload: no pull request list for ${branch}`,
          );
        }
        const node = connection.nodes[0];
        if (!node) {
          statuses.set(branch, undefined);
          return;
        }
        statuses.set(branch, {
          ...this.fromGraphql(repositoryId, node),
          ...(node.title ? { title: node.title } : {}),
        });
      });
    }
    return statuses;
  }

  async view(
    repositoryId: string,
    pullRequestNumber: number,
  ): Promise<PullRequestStatus> {
    const { owner, name } = this.ownerAndName(repositoryId);
    const query = [
      "query($owner: String!, $name: String!, $number: Int!) {",
      "  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ...pr } }",
      "}",
      `fragment pr on PullRequest { title ${PR_GRAPHQL_FIELDS.replace(/\n/g, " ")} }`,
    ].join("\n");
    const output = await this.execute("gh", [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${pullRequestNumber}`,
      ...this.hostnameArgs(repositoryId),
    ]);
    const node = (
      JSON.parse(output) as {
        data?: { repository?: { pullRequest?: GqlPr | null } | null };
      }
    ).data?.repository?.pullRequest;
    if (!node) {
      throw new Error(
        `Pull request #${pullRequestNumber} not found in ${repositoryId}`,
      );
    }
    return {
      ...this.fromGraphql(repositoryId, node),
      ...(node.title ? { title: node.title } : {}),
      ...(node.baseRefName ? { baseRefName: node.baseRefName } : {}),
    };
  }

  async searchPullRequests(query: string): Promise<PullRequestSearchHit[]> {
    const graphql = [
      "query($q: String!) {",
      "  search(query: $q, type: ISSUE, first: 50) {",
      "    nodes { ... on PullRequest { number url title updatedAt author { login } repository { url } } }",
      "  }",
      "}",
    ].join("\n");
    const output = await this.execute("gh", [
      "api",
      "graphql",
      "-f",
      `query=${graphql}`,
      "-f",
      `q=${query}`,
    ]);
    const nodes =
      (
        JSON.parse(output) as {
          data?: {
            search?: {
              nodes?: Array<{
                number?: number;
                url?: string;
                title?: string;
                updatedAt?: string;
                author?: { login?: string } | null;
                repository?: { url?: string } | null;
              } | null>;
            };
          };
        }
      ).data?.search?.nodes ?? [];
    const hits: PullRequestSearchHit[] = [];
    for (const node of nodes) {
      if (!node?.number || !node.url || !node.repository?.url) continue;
      hits.push({
        repository: node.repository.url
          .replace(/^[a-z]+:\/\//i, "")
          .replace(/\/$/, "")
          .toLowerCase(),
        number: node.number,
        url: node.url,
        title: node.title ?? "",
        ...(node.author?.login ? { author: node.author.login } : {}),
        ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
      });
    }
    return hits;
  }

  /** A GraphQL PR node → status, deriving the rules-engine facts from its connections. */
  private fromGraphql(repositoryId: string, node: GqlPr): PullRequestStatus {
    const {
      reviewRequests,
      reviews,
      reviewThreads,
      commits,
      comments,
      labels,
      ...fields
    } = node;
    const reviewList = reviews?.nodes ?? [];
    const head = commits?.nodes?.[0]?.commit ?? undefined;
    const authorLogin = node.author?.login;
    const human = (entry: {
      author?: { login?: string } | null;
      authorAssociation?: string;
    }) => !isBotReview(entry);
    const byAuthor = (entry: { author?: { login?: string } | null }) =>
      Boolean(authorLogin) && entry.author?.login === authorLogin;
    const authorTimes = [
      head?.committedDate,
      ...reviewList.filter(byAuthor).map((review) => review.submittedAt),
      ...(comments?.nodes ?? []).filter(byAuthor).map((c) => c.createdAt),
    ];
    const reviewerTimes = [
      ...reviewList
        .filter((review) => human(review) && !byAuthor(review))
        .map((review) => review.submittedAt),
      ...(comments?.nodes ?? [])
        .filter((comment) => human(comment) && !byAuthor(comment))
        .map((comment) => comment.createdAt),
    ];
    const lastAuthorActivityAt = latest(authorTimes);
    const lastReviewerActivityAt = latest(reviewerTimes);
    const rollup = head?.statusCheckRollup?.state;
    return this.toStatus(
      repositoryId,
      {
        ...fields,
        reviews: reviewList,
        ...(labels?.nodes ? { labels: labels.nodes } : {}),
        derived: {
          ...(head ? { checks: rollup ? rollup.toLowerCase() : "none" } : {}),
          ...(reviewThreads?.nodes
            ? {
                unresolvedThreads: reviewThreads.nodes.filter(
                  (thread) => thread.isResolved === false,
                ).length,
              }
            : {}),
          ...(lastAuthorActivityAt ? { lastAuthorActivityAt } : {}),
          ...(lastReviewerActivityAt ? { lastReviewerActivityAt } : {}),
        },
      },
      reviewRequests?.totalCount ?? 0,
    );
  }

  private toStatus(
    repositoryId: string,
    pr: GhPr,
    reviewRequestCount: number,
  ): PullRequestStatus {
    const changesRequestedOnHead = currentHeadChangesRequested(pr);
    const humanFeedbackOnHead = currentHeadHumanFeedback(pr);
    return {
      number: pr.number,
      url: pr.url,
      state: pr.state,
      isDraft: Boolean(pr.isDraft),
      ...(pr.reviewDecision ? { reviewDecision: pr.reviewDecision } : {}),
      ...(changesRequestedOnHead === undefined
        ? {}
        : { changesRequestedOnHead }),
      ...(humanFeedbackOnHead === undefined ? {} : { humanFeedbackOnHead }),
      reviewRequested: reviewRequestCount > 0,
      reviewSubmitted: (pr.reviews?.length ?? 0) > 0,
      humanReviewSubmitted: (pr.reviews ?? []).some(
        (review) => !isBotReview(review) && !isAuthorReview(pr, review),
      ),
      ...(pr.headRefOid ? { headRefOid: pr.headRefOid } : {}),
      ...(pr.state === "MERGED" && pr.mergeCommit?.oid
        ? {
            mergeCommit: {
              oid: pr.mergeCommit.oid,
              // Absent base: the manager falls back to the repository's
              // default branch (it owns the repository lookup).
              ...(pr.baseRefName ? { targetBranch: pr.baseRefName } : {}),
              url: this.commitUrl(repositoryId, pr.url, pr.mergeCommit.oid),
            },
          }
        : {}),
      checkedAt: new Date().toISOString(),
      ...(pr.headRefName ? { headRefName: pr.headRefName } : {}),
      ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
      ...(typeof pr.closed === "boolean" ? { closed: pr.closed } : {}),
      ...(pr.author?.login ? { author: pr.author.login } : {}),
      ...(typeof pr.viewerDidAuthor === "boolean"
        ? { viewerIsAuthor: pr.viewerDidAuthor }
        : {}),
      ...(pr.body ? { body: pr.body } : {}),
      ...(pr.labels
        ? {
            labels: pr.labels.flatMap((label) =>
              label.name ? [label.name] : [],
            ),
          }
        : {}),
      ...(pr.derived ?? {}),
    };
  }

  /** Derive the squash-commit URL from the canonical PR URL, falling back to the normalized repository id. */
  private commitUrl(
    repositoryId: string,
    pullRequestUrl: string,
    oid: string,
  ): string {
    const base = pullRequestUrl.replace(/\/pull\/\d+\/?$/, "");
    if (base !== pullRequestUrl && /^https?:\/\//.test(base)) {
      return `${base}/commit/${oid}`;
    }
    return `https://${repositoryId}/commit/${oid}`;
  }

  /** `owner/repo`, derived from a normalized `host/owner/repo` repository id. */
  private apiPath(repositoryId: string): string {
    return this.repoParts(repositoryId).path;
  }

  /**
   * gh's `[HOST/]OWNER/REPO` form with the host kept, so GitHub Enterprise
   * repositories are never silently resolved against github.com.
   */
  private ghRepo(repositoryId: string): string {
    const { host, path } = this.repoParts(repositoryId);
    return host ? `${host}/${path}` : path;
  }

  /** `gh api` takes the host as a flag; github.com is gh's own default. */
  private hostnameArgs(repositoryId: string): string[] {
    const { host } = this.repoParts(repositoryId);
    return !host || host === "github.com" ? [] : ["--hostname", host];
  }

  /** GraphQL's `repository(owner:, name:)` arguments for a normalized repository id. */
  private ownerAndName(repositoryId: string): { owner: string; name: string } {
    const [owner, ...rest] = this.repoParts(repositoryId).path.split("/");
    const name = rest.join("/");
    if (!owner || !name) {
      throw new Error(
        `Cannot derive owner/repo from repository id: ${repositoryId}`,
      );
    }
    return { owner, name };
  }

  private repoParts(repositoryId: string): { host: string; path: string } {
    const parts = repositoryId.split("/");
    // A local-path remote (fixtures) yields an empty host: no host flag.
    if (parts.length < 3 || !parts[1] || !parts[2]) {
      throw new Error(
        `Cannot derive owner/repo from repository id: ${repositoryId}`,
      );
    }
    return { host: parts[0] ?? "", path: parts.slice(1).join("/") };
  }
}

/**
 * GitHub can retain an aggregate CHANGES_REQUESTED decision after the author
 * pushes a replacement head. Distinguish that stale review from feedback on
 * the current head; return undefined when the CLI payload cannot prove either.
 */
function currentHeadChangesRequested(pr: GhPr): boolean | undefined {
  if (pr.reviewDecision !== "CHANGES_REQUESTED") return false;
  if (!pr.headRefOid) return undefined;
  const reviews = (pr.reviews ?? []).filter(
    (review) => review.state === "CHANGES_REQUESTED",
  );
  if (!reviews.length) return undefined;
  if (reviews.some((review) => review.commit?.oid === pr.headRefOid)) {
    return true;
  }
  return reviews.every((review) => Boolean(review.commit?.oid))
    ? false
    : undefined;
}

/**
 * Whether a human reviewer submitted feedback (a COMMENTED or
 * CHANGES_REQUESTED review) on the current PR head. Bot/app reviews and the
 * PR author's own COMMENTED reviews are excluded. Returns undefined when the
 * CLI payload cannot prove either way.
 */
function currentHeadHumanFeedback(pr: GhPr): boolean | undefined {
  if (!pr.headRefOid) return undefined;
  const feedback = (pr.reviews ?? []).filter(
    (review) =>
      (review.state === "COMMENTED" || review.state === "CHANGES_REQUESTED") &&
      !isBotReview(review) &&
      !isAuthorReview(pr, review),
  );
  if (!feedback.length) return false;
  if (feedback.some((review) => review.commit?.oid === pr.headRefOid)) {
    return true;
  }
  return feedback.every((review) => Boolean(review.commit?.oid))
    ? false
    : undefined;
}

/** A review submitted by the PR author (e.g. replying to review comments). */
function isAuthorReview(pr: GhPr, review: GhReview): boolean {
  const authorLogin = pr.author?.login;
  return Boolean(authorLogin) && review.author?.login === authorLogin;
}

/** The newest of some ISO timestamps (undefined entries ignored). */
function latest(times: ReadonlyArray<string | undefined>): string | undefined {
  let newest: string | undefined;
  for (const time of times) {
    if (time && (!newest || time > newest)) newest = time;
  }
  return newest;
}

/** GitHub Apps review with authorAssociation NONE; classic bot accounts end in "[bot]". */
function isBotReview(review: {
  author?: { login?: string } | null;
  authorAssociation?: string;
}): boolean {
  if (review.authorAssociation === "NONE") return true;
  const login = review.author?.login ?? "";
  return login.endsWith("[bot]");
}
