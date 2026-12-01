// Resource Access: the GitHub reads behind reviewer suggestions and the
// review-request filters (docs/pr-ops-port/reviewers.md), plus the one
// write, `requestReviewers`, which only an inbox click reaches. Shells out
// to `gh api graphql` like GithubPrAccess (same `HARBORMASTER_GH_COMMAND`
// override for e2e); every read has a fixed page size and is memoized for a
// few minutes, so no lookup ever scans a repository's whole history.

import type {
  PullRequestReviewersState,
  ReviewerAccess,
  ReviewerHistoryPullRequest,
  ReviewerRequest,
  ReviewRequestHit,
} from "../contracts/reviewers.js";
import { LruMap } from "../utilities/lru-map.js";
import { run } from "../utilities/run.js";
import type { Execute } from "./github-pr-access.js";

const GH_COMMAND_ENV = "HARBORMASTER_GH_COMMAND";

/** A PR's reviewers change by the minute: keep them briefly. */
const DETAIL_TTL_MS = 60_000;
/** Merged history and CODEOWNERS move slowly. */
const HISTORY_TTL_MS = 30 * 60_000;
const MEMO_CAPACITY = 100;
const MAX_MERGED = 30;
const MAX_PATHS = 6;
const MAX_PER_PATH = 10;

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const TEAM = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const HISTORY_PR_FIELDS =
  "number state mergedAt author { login } files(first: 100) { nodes { path } } reviews(first: 50, states: [APPROVED]) { nodes { author { login } } }";

interface Login {
  login?: string;
}
interface GqlHistoryPr {
  number?: number;
  state?: string;
  mergedAt?: string | null;
  author?: Login | null;
  files?: { nodes?: Array<{ path?: string } | null> | null } | null;
  reviews?: { nodes?: Array<{ author?: Login | null } | null> | null } | null;
}
interface GqlRequestedReviewer {
  asCodeOwner?: boolean;
  requestedReviewer?: {
    __typename?: string;
    login?: string;
    slug?: string;
  } | null;
}

interface PullRequestDetail {
  files: string[];
  reviewers: PullRequestReviewersState;
}

/** `gh`-backed {@link ReviewerAccess}. */
export class GithubReviewerAccess implements ReviewerAccess {
  private readonly memo = new LruMap<string, { at: number; value: unknown }>(
    MEMO_CAPACITY,
  );

  constructor(
    private readonly execute: Execute = (command, args, cwd, options) =>
      run(
        command === "gh" ? process.env[GH_COMMAND_ENV] || "gh" : command,
        args,
        cwd,
        options,
      ),
    private readonly now: () => number = () => Date.now(),
  ) {}

  async changedFiles(
    repositoryId: string,
    pullRequest: number,
  ): Promise<string[]> {
    return (await this.detail(repositoryId, pullRequest)).files;
  }

  async pullRequestReviewers(
    repositoryId: string,
    pullRequest: number,
  ): Promise<PullRequestReviewersState> {
    return (await this.detail(repositoryId, pullRequest)).reviewers;
  }

  async mergedPullRequests(
    repositoryId: string,
    options: { author?: string; limit: number },
  ): Promise<ReviewerHistoryPullRequest[]> {
    const { owner, name } = ownerAndName(repositoryId);
    if (options.author !== undefined && !LOGIN.test(options.author)) {
      throw new Error(`Not a GitHub login: ${options.author}`);
    }
    const limit = clamp(options.limit, 1, MAX_MERGED);
    const query = `repo:${owner}/${name} is:pr is:merged sort:updated-desc${
      options.author ? ` author:${options.author}` : ""
    }`;
    return this.memoized(
      `merged:${repositoryId}:${options.author ?? ""}:${limit}`,
      HISTORY_TTL_MS,
      async () => {
        const data = await this.graphql<{
          search?: { nodes?: Array<GqlHistoryPr | null> | null };
        }>(
          repositoryId,
          `query($q: String!, $n: Int!) { search(query: $q, type: ISSUE, first: $n) { nodes { ... on PullRequest { ${HISTORY_PR_FIELDS} } } } }`,
          { q: query },
          { n: limit },
        );
        if (!data.search) throw new Error("Unexpected GitHub search payload");
        return historyList(data.search.nodes ?? []);
      },
    );
  }

  async mergedPullRequestsTouching(
    repositoryId: string,
    paths: readonly string[],
    perPath: number,
  ): Promise<ReviewerHistoryPullRequest[]> {
    const { owner, name } = ownerAndName(repositoryId);
    const wanted = [
      ...new Set(
        paths
          .map((path) => path.replace(/^\/+|\/+$/g, ""))
          .filter((path) => path.length > 0),
      ),
    ].slice(0, MAX_PATHS);
    if (wanted.length === 0) return [];
    const count = clamp(perPath, 1, MAX_PER_PATH);
    return this.memoized(
      `touching:${repositoryId}:${count}:${wanted.join("\n")}`,
      HISTORY_TTL_MS,
      async () => {
        const variables = wanted.map((_, index) => `$p${index}: String!`);
        const aliases = wanted.map(
          (_, index) =>
            `p${index}: history(path: $p${index}, first: $n) { nodes { associatedPullRequests(first: 1) { nodes { ${HISTORY_PR_FIELDS} } } } }`,
        );
        const query = `query($owner: String!, $name: String!, $n: Int!, ${variables.join(", ")}) { repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit { ${aliases.join(" ")} } } } } }`;
        const data = await this.graphql<{
          repository?: {
            defaultBranchRef?: {
              target?: Record<
                string,
                {
                  nodes?: Array<{
                    associatedPullRequests?: {
                      nodes?: Array<GqlHistoryPr | null> | null;
                    } | null;
                  } | null> | null;
                } | null
              > | null;
            } | null;
          } | null;
        }>(
          repositoryId,
          query,
          {
            owner,
            name,
            ...Object.fromEntries(
              wanted.map((path, index) => [`p${index}`, path]),
            ),
          },
          { n: count },
        );
        if (!data.repository) {
          throw new Error("Unexpected GitHub GraphQL payload: no repository");
        }
        // An empty repository has no default branch: no history.
        const target = data.repository.defaultBranchRef?.target ?? {};
        const nodes: GqlHistoryPr[] = [];
        for (let index = 0; index < wanted.length; index++) {
          for (const commit of target[`p${index}`]?.nodes ?? []) {
            for (const pr of commit?.associatedPullRequests?.nodes ?? []) {
              if (pr) nodes.push(pr);
            }
          }
        }
        return historyList(nodes);
      },
    );
  }

  async codeOwners(repositoryId: string): Promise<string | undefined> {
    const { owner, name } = ownerAndName(repositoryId);
    return this.memoized(
      `codeowners:${repositoryId}`,
      HISTORY_TTL_MS,
      async () => {
        const blob = (alias: string, path: string) =>
          `${alias}: object(expression: "HEAD:${path}") { ... on Blob { text } }`;
        const data = await this.graphql<{
          repository?: Record<string, { text?: string } | null> | null;
        }>(
          repositoryId,
          `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${blob("a", ".github/CODEOWNERS")} ${blob("b", "CODEOWNERS")} ${blob("c", "docs/CODEOWNERS")} } }`,
          { owner, name },
        );
        if (!data.repository) {
          throw new Error("Unexpected GitHub GraphQL payload: no repository");
        }
        // GitHub's own precedence: .github/, then the root, then docs/.
        for (const alias of ["a", "b", "c"]) {
          const text = data.repository[alias]?.text;
          if (typeof text === "string") return text;
        }
        return undefined;
      },
    );
  }

  async searchReviewRequests(): Promise<ReviewRequestHit[]> {
    const output = await this.execute("gh", [
      "api",
      "graphql",
      "-f",
      [
        "query=query($q: String!) { viewer { login } search(query: $q, type: ISSUE, first: 50) { nodes { ... on PullRequest {",
        "number url title createdAt updatedAt isDraft headRefOid author { login } repository { url }",
        "reviewRequests(first: 50) { nodes { asCodeOwner requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }",
        "reviews(last: 100) { nodes { state author { login } commit { oid } } }",
        "} } } }",
      ].join(" "),
      "-f",
      "q=is:pr is:open review-requested:@me",
    ]);
    const data = (
      JSON.parse(output) as {
        data?: {
          viewer?: Login | null;
          search?: {
            nodes?: Array<{
              number?: number;
              url?: string;
              title?: string;
              createdAt?: string;
              updatedAt?: string;
              isDraft?: boolean;
              headRefOid?: string;
              author?: Login | null;
              repository?: { url?: string } | null;
              reviewRequests?: {
                nodes?: Array<GqlRequestedReviewer | null> | null;
              } | null;
              reviews?: {
                nodes?: Array<{
                  state?: string;
                  author?: Login | null;
                  commit?: { oid?: string } | null;
                } | null> | null;
              } | null;
            } | null>;
          } | null;
        };
      }
    ).data;
    // No search result reads as no hits, like GithubPrAccess.searchPullRequests.
    if (!data?.search) return [];
    const viewer = data.viewer?.login;
    if (!viewer) {
      throw new Error("Unexpected GitHub review-request search payload");
    }
    const hits: ReviewRequestHit[] = [];
    for (const node of data.search.nodes ?? []) {
      if (!node?.number || !node.url || !node.repository?.url) continue;
      const author = node.author?.login;
      const requests = (node.reviewRequests?.nodes ?? []).filter(
        (entry): entry is GqlRequestedReviewer => Boolean(entry),
      );
      const mine = requests.filter(
        (entry) =>
          entry.requestedReviewer?.__typename === "User" &&
          entry.requestedReviewer.login === viewer,
      );
      const reviews = (node.reviews?.nodes ?? []).flatMap((review) =>
        review?.author?.login
          ? [
              {
                login: review.author.login,
                state: review.state ?? "",
                onHead:
                  Boolean(node.headRefOid) &&
                  review.commit?.oid === node.headRefOid,
              },
            ]
          : [],
      );
      const others = reviews.filter(
        (review) =>
          review.login !== viewer &&
          review.login !== author &&
          !review.login.endsWith("[bot]"),
      );
      hits.push({
        repository: node.repository.url
          .replace(/^[a-z]+:\/\//i, "")
          .replace(/\/$/, "")
          .toLowerCase(),
        number: node.number,
        url: node.url,
        title: node.title ?? "",
        ...(author ? { author } : {}),
        ...(node.updatedAt ? { updatedAt: node.updatedAt } : {}),
        ...(node.createdAt ? { createdAt: node.createdAt } : {}),
        isDraft: node.isDraft === true,
        requestedDirectly: mine.some((entry) => entry.asCodeOwner !== true),
        requestedAsCodeOwner:
          mine.length > 0 && mine.every((entry) => entry.asCodeOwner === true),
        teamSlugs: requests
          .flatMap((entry) =>
            entry.requestedReviewer?.__typename === "Team" &&
            entry.requestedReviewer.slug
              ? [entry.requestedReviewer.slug]
              : [],
          )
          .sort(),
        viewerHasReviewed: reviews.some((review) => review.login === viewer),
        viewerReviewedHead: reviews.some(
          (review) => review.login === viewer && review.onHead,
        ),
        approvedByOthers: others.some((review) => review.state === "APPROVED"),
        othersReviewedHead: others.some((review) => review.onHead),
      });
    }
    return hits;
  }

  async requestReviewers(
    repositoryId: string,
    pullRequest: number,
    request: ReviewerRequest,
  ): Promise<void> {
    const users = request.users ?? [];
    const teams = request.teams ?? [];
    if (users.length + teams.length === 0) {
      throw new Error("Nobody to request a review from");
    }
    for (const user of users) {
      if (!LOGIN.test(user)) throw new Error(`Not a GitHub login: ${user}`);
    }
    for (const team of teams) {
      if (!TEAM.test(team)) throw new Error(`Not a team slug: ${team}`);
    }
    if (!Number.isInteger(pullRequest) || pullRequest <= 0) {
      throw new Error(`Not a pull request number: ${pullRequest}`);
    }
    const { path, host } = repoParts(repositoryId);
    await this.execute("gh", [
      "api",
      "-X",
      "POST",
      `repos/${path}/pulls/${pullRequest}/requested_reviewers`,
      ...users.flatMap((user) => ["-f", `reviewers[]=${user}`]),
      ...teams.flatMap((team) => ["-f", `team_reviewers[]=${team}`]),
      ...hostnameArgs(host),
    ]);
    this.memo.delete(`detail:${repositoryId}:${pullRequest}`);
  }

  private detail(
    repositoryId: string,
    pullRequest: number,
  ): Promise<PullRequestDetail> {
    const { owner, name } = ownerAndName(repositoryId);
    return this.memoized(
      `detail:${repositoryId}:${pullRequest}`,
      DETAIL_TTL_MS,
      async () => {
        const data = await this.graphql<{
          repository?: {
            pullRequest?: {
              state?: "OPEN" | "MERGED" | "CLOSED";
              isDraft?: boolean;
              author?: Login | null;
              files?: { nodes?: Array<{ path?: string } | null> | null } | null;
              reviewRequests?: {
                nodes?: Array<GqlRequestedReviewer | null> | null;
              } | null;
              reviews?: {
                nodes?: Array<{
                  state?: string;
                  submittedAt?: string;
                  author?: Login | null;
                } | null> | null;
              } | null;
              comments?: {
                nodes?: Array<{ author?: Login | null } | null> | null;
              } | null;
            } | null;
          } | null;
        }>(
          repositoryId,
          [
            "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {",
            "state isDraft author { login }",
            "files(first: 100) { nodes { path } }",
            "reviewRequests(first: 50) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }",
            "reviews(first: 100) { nodes { state submittedAt author { login } } }",
            "comments(last: 50) { nodes { author { login } } }",
            "} } }",
          ].join(" "),
          { owner, name },
          { number: pullRequest },
        );
        const pr = data.repository?.pullRequest;
        if (!pr?.state) {
          throw new Error(
            `Pull request #${pullRequest} not found in ${repositoryId}`,
          );
        }
        const requests = (pr.reviewRequests?.nodes ?? []).flatMap((entry) =>
          entry?.requestedReviewer ? [entry.requestedReviewer] : [],
        );
        return {
          files: (pr.files?.nodes ?? []).flatMap((file) =>
            file?.path ? [file.path] : [],
          ),
          reviewers: {
            state: pr.state,
            isDraft: pr.isDraft === true,
            ...(pr.author?.login ? { author: pr.author.login } : {}),
            requestedUsers: requests.flatMap((entry) =>
              entry.__typename === "User" && entry.login ? [entry.login] : [],
            ),
            requestedTeams: requests.flatMap((entry) =>
              entry.__typename === "Team" && entry.slug ? [entry.slug] : [],
            ),
            reviews: (pr.reviews?.nodes ?? []).flatMap((review) =>
              review?.author?.login
                ? [
                    {
                      login: review.author.login,
                      state: review.state ?? "",
                      ...(review.submittedAt
                        ? { submittedAt: review.submittedAt }
                        : {}),
                    },
                  ]
                : [],
            ),
            commenters: [
              ...new Set(
                (pr.comments?.nodes ?? []).flatMap((comment) =>
                  comment?.author?.login ? [comment.author.login] : [],
                ),
              ),
            ],
          },
        };
      },
    );
  }

  /** One `gh api graphql` call: `-f` string variables, `-F` typed ones. */
  private async graphql<T>(
    repositoryId: string,
    query: string,
    strings: Record<string, string>,
    typed: Record<string, number> = {},
  ): Promise<T> {
    const output = await this.execute("gh", [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      ...Object.entries(strings).flatMap(([key, value]) => [
        "-f",
        `${key}=${value}`,
      ]),
      ...Object.entries(typed).flatMap(([key, value]) => [
        "-F",
        `${key}=${value}`,
      ]),
      ...hostnameArgs(repoParts(repositoryId).host),
    ]);
    const data = (JSON.parse(output) as { data?: T }).data;
    if (!data) throw new Error("Unexpected GitHub GraphQL payload: no data");
    return data;
  }

  private async memoized<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
  ): Promise<T> {
    const cached = this.memo.get(key);
    if (cached && this.now() - cached.at < ttlMs) return cached.value as T;
    const value = await load();
    this.memo.set(key, { at: this.now(), value });
    return value;
  }
}

/** Merged PRs only, deduped by number, in the order given. */
function historyList(
  nodes: ReadonlyArray<GqlHistoryPr | null>,
): ReviewerHistoryPullRequest[] {
  const seen = new Set<number>();
  const list: ReviewerHistoryPullRequest[] = [];
  for (const node of nodes) {
    if (!node?.number || seen.has(node.number)) continue;
    if (node.state !== undefined && node.state !== "MERGED") continue;
    seen.add(node.number);
    list.push({
      number: node.number,
      ...(node.author?.login ? { author: node.author.login } : {}),
      files: (node.files?.nodes ?? []).flatMap((file) =>
        file?.path ? [file.path] : [],
      ),
      approvers: [
        ...new Set(
          (node.reviews?.nodes ?? []).flatMap((review) =>
            review?.author?.login ? [review.author.login] : [],
          ),
        ),
      ],
      ...(node.mergedAt ? { mergedAt: node.mergedAt } : {}),
    });
  }
  return list;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.trunc(value) || min, min), max);
}

function repoParts(repositoryId: string): { host: string; path: string } {
  const parts = repositoryId.split("/");
  if (parts.length < 3 || !parts[1] || !parts[2]) {
    throw new Error(
      `Cannot derive owner/repo from repository id: ${repositoryId}`,
    );
  }
  return { host: parts[0] ?? "", path: parts.slice(1).join("/") };
}

function ownerAndName(repositoryId: string): { owner: string; name: string } {
  const [owner, ...rest] = repoParts(repositoryId).path.split("/");
  const name = rest.join("/");
  if (!owner || !name) {
    throw new Error(
      `Cannot derive owner/repo from repository id: ${repositoryId}`,
    );
  }
  return { owner, name };
}

/** `gh api` takes the host as a flag; github.com is gh's own default. */
function hostnameArgs(host: string): string[] {
  return !host || host === "github.com" ? [] : ["--hostname", host];
}
