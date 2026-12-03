// Engine: builds the kickoff contract appended to a `launchTask` prompt (see
// /docs/design-decisions.md "Launching tasks from an agent" "Kickoff contract"). Pure text generation, no
// I/O, no session state -- an Engine per /docs/design-decisions.md "Layering".

import type { CommitPolicy } from "../contracts/sign-gate.js";

/** The `human-signs` point naming the catalog's `propose_commit` tool (see `tools/catalog.ts`). */
const PROPOSE_COMMIT_POINT =
  "When your staged changes are ready, record the commit message you propose with the Harbormaster `propose_commit` tool (a subject line, a blank line, then the body). Call it again if you change the staged changes.";

/** Input to {@link buildLaunchKickoffPrompt}. */
export interface LaunchKickoffInput {
  /** Whether the task has a repository/worktree (repository-less tasks skip commit/push/PR points). */
  hasRepository: boolean;
  /** The launching task, for a `child` relation (names it so the agent knows its context). */
  parent?: { title: string; id: string };
  /** Set when `baseBranch: "parent"`: the branch this task's worktree was based on, named so the agent states the dependency. */
  dependencyBranch?: string;
  /** Set for a PR-bound task: the worktree is the PR head; the role decides push/PR points. */
  pullRequest?: { number: number; role: "author" | "reviewer" };
  /** A chat: runs directly in the user's folder/checkout, no worktree. */
  inPlace?: boolean;
  /** Set (to `launch.maxNestingDepth`) when the task sits AT the max nesting depth: it cannot launch subtasks (docs/task-trees.md decision 8). */
  atMaxNestingDepth?: number;
  /**
   * `human-signs` (docs/pr-ops-port/sign-gate.md): an author task in a
   * worktree stages and proposes a commit message instead of committing,
   * pushing or opening a PR. Absent = `agent`.
   */
  commitPolicy?: CommitPolicy;
  /** `launch.multiLensReview`: a reviewer launch also gets {@link MULTI_LENS_REVIEW_INSTRUCTIONS}. */
  multiLensReview?: boolean;
}

/**
 * How a reviewer task reviews, ported from PR Ops' `/review-full` (three
 * lenses plus an independent evidence pass), minus its Slack and
 * subagent-model specifics: harness-neutral, and it never posts by itself.
 */
export const MULTI_LENS_REVIEW_INSTRUCTIONS = [
  "How to review (multi-lens):",
  "",
  "- Gather first: the PR title and description (`gh pr view`), the linked ticket if one is referenced, and existing review threads. From them write down (a) the requirements and acceptance criteria, (b) every question the author asks reviewers, and (c) the author's concrete claims, split into diff-verifiable ones and external ones (preview output, live state, manual testing). If there is no description and no ticket, say so instead of inventing requirements.",
  "- Review the diff through three lenses, separately: Security (authentication and authorization, secrets, injection, input validation at trust boundaries, unsafe defaults); Functionality (bugs, edge cases, error handling, and whether the change fully implements the requirements without unrelated scope); Coding standards (duplicated logic, functions doing more than one thing, dead code, unexplained magic values, misleading names, speculative generality, swallowed errors, plus the repository's own conventions in its AGENTS.md / CONTRIBUTING files). Use parallel subagents for the lenses if your agent has them.",
  "- Verify independently; do not trust the description. Mark each requirement Met, Not met, or Cannot verify from the diff, with evidence (a file:line, a test that asserts it, or the relevant code). Mark external claims as author-asserted. Answer every question the author asked.",
  "- Report: findings as one table (lens, severity, file:line, finding) sorted by severity, the requirements table, answers to the author's questions, 1-3 reviewer notes worth knowing (risks, rollout, test blind spots) when there are any, and a one-line verdict grounded in the requirements table: approve only with every requirement met and no high-severity finding; request changes for a high-severity finding or an unmet requirement; otherwise comment.",
  "- Post the review on the pull request only when the prompt asks you to; otherwise report it to the user.",
].join("\n");

/**
 * The kickoff contract appended to every `launchTask` prompt. Adapted from
 * pi-home's autonomy contract (see the PRD): six numbered points, the first
 * two (worktree discipline, running checks) and the last two (ask-or-
 * decide, final report) always present; the middle two (commit/push, open a
 * draft PR) only for a repository-backed task. A PR-bound launch swaps
 * them for "push to the existing PR" (author) or "never push" (reviewer);
 * a chat (in place) states that edits land in the user's folder. Under
 * `commitPolicy: "human-signs"` an author task's commit/push/PR points
 * become "stage with `git add`, never commit or push" and "propose the
 * message with `propose_commit`" (the user signs and pushes). A task AT
 * the max nesting depth gets one more point saying it cannot launch
 * subtasks. A reviewer launch with `multiLensReview` ends with the
 * multi-lens review instructions. The tool name in point 6 is
 * the catalog's `report_status` (see `tools/catalog.ts`).
 */
export function buildLaunchKickoffPrompt(input: LaunchKickoffInput): string {
  const lines: string[] = [];
  if (input.parent) {
    lines.push(
      `Launched as a subtask of: ${input.parent.title} (${input.parent.id})`,
      "",
    );
  }
  lines.push("Before you start, follow this contract:", "");

  const pr = input.pullRequest;
  const humanSigns =
    input.commitPolicy === "human-signs" &&
    input.hasRepository &&
    !input.inPlace &&
    pr?.role !== "reviewer";
  const points: string[] = [
    input.inPlace
      ? "You are running directly in the user's folder (no worktree): any edit lands in it as-is, so change files only when the prompt asks for it."
      : pr
        ? `Work only inside this task's worktree: a checkout of pull request #${pr.number}'s head branch.`
        : "Work only inside this task's worktree.",
  ];
  if (pr?.role === "reviewer") {
    points.push(
      `You are REVIEWING pull request #${pr.number} (someone else's work): never commit, push, or open a pull request.`,
    );
  } else if (pr && humanSigns) {
    points.push(
      "Run the repository's relevant checks/tests for your change.",
      `Stage your changes with \`git add\` and stop there: never run \`git commit\` or \`git push\` (the user signs and pushes the commit to pull request #${pr.number}'s branch), and never open another pull request.`,
      PROPOSE_COMMIT_POINT,
    );
  } else if (pr) {
    points.push(
      "Run the repository's relevant checks/tests for your change.",
      `Commit with a clear message and push to the PR's branch: pull request #${pr.number} already exists, never open another one.`,
    );
  } else if (!input.inPlace) {
    points.push("Run the repository's relevant checks/tests for your change.");
  }
  if (input.hasRepository && !pr && humanSigns) {
    points.push(
      "Stage your changes with `git add` and stop there: never run `git commit` or `git push`, and never open a pull request. The user signs and pushes the commit; the draft pull request opens after that.",
      input.dependencyBranch
        ? `${PROPOSE_COMMIT_POINT} Your worktree is based on "${input.dependencyBranch}" (another task's branch, not yet merged) -- state that dependency in the message body.`
        : PROPOSE_COMMIT_POINT,
    );
  } else if (input.hasRepository && !pr) {
    points.push(
      "Commit with a clear message and push the branch.",
      input.dependencyBranch
        ? `Open a DRAFT pull request (\`gh pr create --draft\`) targeting the default branch. Your worktree is based on "${input.dependencyBranch}" (another task's branch, not yet merged) -- state that dependency at the top of the PR description.`
        : "Open a DRAFT pull request (`gh pr create --draft`) targeting the default branch. If you based on / merged another task's branch, state the dependency at the top of the PR description.",
    );
  }
  if (input.atMaxNestingDepth !== undefined) {
    points.push(
      `You are at the max nesting depth (${input.atMaxNestingDepth}), so you cannot launch subtasks: do the work yourself, or launch standalone tasks.`,
    );
  }
  points.push(
    input.parent
      ? `If you are genuinely blocked or need a decision, you may ask your parent task (${input.parent.id}) with the Harbormaster \`send_to_task\` tool (set expectsReply: true) and then end your turn; it can only answer what its brief settles. Product or scope decisions, or a parent that is unavailable (the send fails), go to the user: stop and ask -- the user sees your task as "your move". Otherwise do not stop to ask; make reasonable decisions and note them.`
      : `If you are genuinely blocked or need a decision, stop and ask -- the user sees your task as "your move". Otherwise do not stop to ask; make reasonable decisions and note them.`,
    input.parent
      ? 'As your FINAL action call the Harbormaster `report_status` tool: `done` with a one-line summary, or `blocked` with the concrete blocker. It already notifies your parent, so do not also send a separate "I\'m done" message.'
      : "As your FINAL action call the Harbormaster `report_status` tool: `done` with a one-line summary, or `blocked` with the concrete blocker.",
  );

  points.forEach((point, index) => {
    lines.push(`${index + 1}. ${point}`);
  });
  if (pr?.role === "reviewer" && input.multiLensReview) {
    lines.push("", MULTI_LENS_REVIEW_INSTRUCTIONS);
  }
  return lines.join("\n");
}
