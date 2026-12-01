// Manager-side workflow of reviewer suggestions (docs/pr-ops-port/reviewers.md):
// the `suggestReviewers` automation action gathers the PR's changed files
// and the repository's review history through ReviewerAccess, ranks them
// (engines/reviewer-ranking.ts) and files one inbox item per PR with a
// "Request @login" button per candidate; the `requestReviewers` inbox
// button is the only path that writes to GitHub. Owned by CoreManager (it
// supplies the inbox and config), like the automations runtime.

import type { InboxButton, InboxItem } from "../contracts/inbox.js";
import type { GlobalConfig, Task } from "../contracts/model.js";
import type {
  RequestReviewersButtonInput,
  ReviewerAccess,
  ReviewerHistoryPullRequest,
  SuggestReviewersActionInput,
} from "../contracts/reviewers.js";
import { parseCodeOwners } from "../engines/codeowners.js";
import {
  DEFAULT_REVIEWER_BOTS,
  DEFAULT_REVIEWER_SUGGESTIONS,
  historyPaths,
  parseLoginList,
  rankReviewers,
} from "../engines/reviewer-ranking.js";
import type { ActionProvenance, ActionResult } from "./automations-runtime.js";

/** History sizes, PR Ops' own (`--limit 25` for the author, `30` repo-wide). */
const AUTHOR_HISTORY_LIMIT = 25;
const REPO_HISTORY_LIMIT = 30;
const COMMITS_PER_PATH = 10;

export interface ReviewersRuntimeDependencies {
  /** Absent: suggestions are skipped and `requestReviewers` throws. */
  access?: ReviewerAccess;
  config(): Promise<GlobalConfig>;
  listInbox(): Promise<InboxItem[]>;
  addInboxItem(fields: Omit<InboxItem, "id" | "createdAt">): Promise<InboxItem>;
}

export class ReviewersRuntime {
  constructor(private readonly deps: ReviewersRuntimeDependencies) {}

  /** The `suggestReviewers` action for one author task. Never requests anything. */
  async suggest(
    task: Task,
    input: SuggestReviewersActionInput,
    provenance: ActionProvenance,
  ): Promise<ActionResult> {
    const pr = task.pr;
    const repository = task.repositoryId;
    if (!pr || !repository) return skipped("no pull request", "no PR");
    if ((pr.role ?? "author") !== "author") {
      return skipped("not the task's own PR", "not author");
    }
    if (await this.alreadySuggested(task.id, pr.number)) {
      return skipped(`already suggested for PR #${pr.number}`, "already asked");
    }
    const access = this.deps.access;
    if (!access) {
      return skipped(
        "reviewer suggestions need GitHub access",
        "not available",
      );
    }
    const settings = (await this.deps.config()).sources?.github?.settings ?? {};
    const bots = parseLoginList(settings.reviewerBots);
    const botSet = new Set(
      [...DEFAULT_REVIEWER_BOTS, ...bots].map((login) => login.toLowerCase()),
    );

    let state: Awaited<ReturnType<ReviewerAccess["pullRequestReviewers"]>>;
    try {
      state = await access.pullRequestReviewers(repository, pr.number);
    } catch (error) {
      return skipped(
        `GitHub lookup failed: ${describe(error)}`,
        "github error",
      );
    }
    if (state.state !== "OPEN" || state.isDraft) {
      return skipped(`PR #${pr.number} is not open for review`, "not open");
    }
    if (state.requestedUsers.length + state.requestedTeams.length > 0) {
      return skipped("reviewers are already requested", "has reviewers");
    }
    const author = state.author ?? "";
    const human = (login: string) =>
      login !== author &&
      !login.endsWith("[bot]") &&
      !botSet.has(login.toLowerCase());
    if (state.reviews.some((review) => human(review.login))) {
      return skipped("someone already reviewed it", "has reviewers");
    }

    const [files, authorHistory, recent, codeOwners] = await Promise.allSettled(
      [
        access.changedFiles(repository, pr.number),
        author
          ? access.mergedPullRequests(repository, {
              author,
              limit: AUTHOR_HISTORY_LIMIT,
            })
          : Promise.resolve([]),
        access.mergedPullRequests(repository, { limit: REPO_HISTORY_LIMIT }),
        access.codeOwners(repository),
      ] as const,
    );
    const changed = files.status === "fulfilled" ? files.value : [];
    let touching: PromiseSettledResult<ReviewerHistoryPullRequest[]> = {
      status: "fulfilled",
      value: [],
    };
    if (changed.length > 0) {
      [touching] = await Promise.allSettled([
        access.mergedPullRequestsTouching(
          repository,
          historyPaths(changed),
          COMMITS_PER_PATH,
        ),
      ]);
    }
    const lookups = [
      files,
      authorHistory,
      recent,
      codeOwners,
      ...(changed.length > 0 ? [touching] : []),
    ];
    const failure = lookups.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (lookups.every((result) => result.status === "rejected") && failure) {
      return skipped(
        `GitHub lookups failed: ${describe(failure.reason)}`,
        "github error",
      );
    }

    const value = <T>(result: PromiseSettledResult<T>, fallback: T): T =>
      result.status === "fulfilled" ? result.value : fallback;
    const ownersText = value(codeOwners, undefined);
    const candidates = rankReviewers({
      repository,
      author,
      files: changed,
      reviews: state.reviews,
      commenters: state.commenters,
      authorHistory: value(authorHistory, []),
      repoHistory: [...value(touching, []), ...value(recent, [])],
      ...(ownersText ? { codeOwners: parseCodeOwners(ownersText) } : {}),
      bots,
      exclude: parseLoginList(settings.reviewerExclude),
      fallback: parseLoginList(settings.reviewerFallback),
      limit: Number(input.limit ?? DEFAULT_REVIEWER_SUGGESTIONS),
    });
    if (candidates.length === 0) {
      return skipped("no reviewer candidates found", "no candidates");
    }

    const buttons: InboxButton[] = candidates.map((candidate, index) => ({
      id: `r${index}`,
      label: `Request @${candidate.login}`,
      action: "requestReviewers",
      with: {
        repository,
        pullRequest: pr.number,
        reviewers: [candidate.login],
      } satisfies RequestReviewersButtonInput,
    }));
    const item = await this.deps.addInboxItem({
      kind: "rule",
      ...(provenance.source ? { source: provenance.source } : {}),
      title: `Request review for ${task.title}?`,
      body: [
        `Nobody is asked to review PR #${pr.number} yet. Who knows the changed files:`,
        "",
        ...candidates.map(
          (candidate) => `- @${candidate.login}: ${candidate.reason}`,
        ),
      ].join("\n"),
      buttons: [
        ...buttons,
        { id: "dismiss", label: "Dismiss", action: "dismiss" },
      ],
      taskId: task.id,
      ruleId: provenance.ruleId,
      eventId: provenance.eventId,
    });
    return { outcome: "applied", detail: item.id };
  }

  /** A `requestReviewers` inbox button: the only GitHub write. Returns who was asked. */
  async request(input: unknown): Promise<string[]> {
    const parsed = parseRequestInput(input);
    if (!this.deps.access) {
      throw new Error("Requesting reviewers needs GitHub access");
    }
    await this.deps.access.requestReviewers(
      parsed.repository,
      parsed.pullRequest,
      {
        ...(parsed.reviewers ? { users: parsed.reviewers } : {}),
        ...(parsed.teams ? { teams: parsed.teams } : {}),
      },
    );
    return [...(parsed.reviewers ?? []), ...(parsed.teams ?? [])];
  }

  /** One suggestion per PR: any earlier item, open or resolved (Dismiss is final for that PR). */
  private async alreadySuggested(
    taskId: string,
    pullRequest: number,
  ): Promise<boolean> {
    return (await this.deps.listInbox()).some(
      (item) =>
        item.taskId === taskId &&
        item.buttons.some(
          (button) =>
            button.action === "requestReviewers" &&
            button.with?.pullRequest === pullRequest,
        ),
    );
  }
}

function parseRequestInput(input: unknown): RequestReviewersButtonInput {
  const record = (input ?? {}) as Record<string, unknown>;
  const strings = (value: unknown): string[] | undefined =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.length > 0)
      ? (value as string[])
      : undefined;
  const repository = record.repository;
  const pullRequest = Number(record.pullRequest);
  const reviewers = strings(record.reviewers);
  const teams = strings(record.teams);
  if (typeof repository !== "string" || !repository) {
    throw new Error("requestReviewers needs a repository");
  }
  if (!Number.isInteger(pullRequest) || pullRequest <= 0) {
    throw new Error("requestReviewers needs a pull request number");
  }
  if (!reviewers && !teams) {
    throw new Error("requestReviewers needs reviewers or teams");
  }
  return {
    repository,
    pullRequest,
    ...(reviewers ? { reviewers } : {}),
    ...(teams ? { teams } : {}),
  };
}

function skipped(detail: string, reason: string): ActionResult {
  return { outcome: "skipped", detail, reason };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
