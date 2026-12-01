// Unit tests for the pure kickoff-contract engine (see
// /docs/design-decisions.md "Launching tasks from an agent" "Kickoff contract").

import { describe, expect, it } from "vitest";
import {
  buildLaunchKickoffPrompt,
  MULTI_LENS_REVIEW_INSTRUCTIONS,
} from "../src/engines/launch-kickoff.js";

describe("buildLaunchKickoffPrompt", () => {
  it("lists all six points for a repository-backed standalone task", () => {
    const text = buildLaunchKickoffPrompt({ hasRepository: true });
    expect(text).toContain("1. Work only inside this task's worktree.");
    expect(text).toContain(
      "2. Run the repository's relevant checks/tests for your change.",
    );
    expect(text).toContain(
      "3. Commit with a clear message and push the branch.",
    );
    expect(text).toMatch(/4\. Open a DRAFT pull request/);
    expect(text).toMatch(/5\. If you are genuinely blocked/);
    expect(text).toMatch(
      /6\. As your FINAL action call the Harbormaster `report_status` tool/,
    );
    expect(text).not.toContain("Launched as a subtask of");
    // A standalone task has no parent to ask: the original wording, unchanged.
    expect(text).not.toContain("send_to_task");
    expect(text).toContain(
      `5. If you are genuinely blocked or need a decision, stop and ask -- the user sees your task as "your move". Otherwise do not stop to ask; make reasonable decisions and note them.`,
    );
  });

  it("skips the commit/push/PR points for a repository-less task, renumbering the rest", () => {
    const text = buildLaunchKickoffPrompt({ hasRepository: false });
    expect(text).toContain("1. Work only inside this task's worktree.");
    expect(text).toContain(
      "2. Run the repository's relevant checks/tests for your change.",
    );
    expect(text).not.toMatch(/Commit with a clear message/);
    expect(text).not.toMatch(/DRAFT pull request/);
    expect(text).toMatch(/3\. If you are genuinely blocked/);
    expect(text).toMatch(
      /4\. As your FINAL action call the Harbormaster `report_status` tool/,
    );
  });

  it("names the launching task for a child", () => {
    const text = buildLaunchKickoffPrompt({
      hasRepository: true,
      parent: { title: "Fix the thing", id: "parent-1" },
    });
    expect(text).toContain(
      "Launched as a subtask of: Fix the thing (parent-1)",
    );
  });

  it("lets a child ask its parent by id, but sends product/scope decisions and an unavailable parent to the user", () => {
    const text = buildLaunchKickoffPrompt({
      hasRepository: true,
      parent: { title: "Fix the thing", id: "parent-1" },
    });
    expect(text).toMatch(/5\. If you are genuinely blocked/);
    expect(text).toContain(
      "ask your parent task (parent-1) with the Harbormaster `send_to_task` tool (set expectsReply: true) and then end your turn",
    );
    expect(text).toMatch(
      /Product or scope decisions, or a parent that is unavailable/,
    );
    expect(text).toContain(`the user sees your task as "your move"`);
    // Numbering and the final-report point are unchanged.
    expect(text).toMatch(
      /6\. As your FINAL action call the Harbormaster `report_status` tool/,
    );
  });

  it("tells a child that report_status already notifies its parent; a task without one hears nothing of it", () => {
    const child = buildLaunchKickoffPrompt({
      hasRepository: true,
      parent: { title: "Fix the thing", id: "parent-1" },
    });
    expect(child).toContain(
      'It already notifies your parent, so do not also send a separate "I\'m done" message.',
    );
    expect(buildLaunchKickoffPrompt({ hasRepository: true })).not.toContain(
      "notifies your parent",
    );
  });

  it("states the stacked-branch dependency when based on a parent's branch", () => {
    const text = buildLaunchKickoffPrompt({
      hasRepository: true,
      dependencyBranch: "feature/parent-branch",
    });
    expect(text).toMatch(/based on "feature\/parent-branch"/);
    expect(text).toMatch(/state that dependency/);
  });

  it("a PR author pushes to the existing PR, a reviewer never pushes, a chat skips the worktree points", () => {
    const author = buildLaunchKickoffPrompt({
      hasRepository: true,
      pullRequest: { number: 7, role: "author" },
    });
    expect(author).toContain("push to the PR's branch");
    expect(author).toContain("never open another one");
    expect(author).not.toContain("gh pr create");

    const reviewer = buildLaunchKickoffPrompt({
      hasRepository: true,
      pullRequest: { number: 7, role: "reviewer" },
    });
    expect(reviewer).toContain("pull request #7's head branch");
    expect(reviewer).toContain("never commit, push, or open a pull request");
    expect(reviewer).not.toMatch(/Commit with|gh pr create/);
    expect(reviewer).toMatch(/4\. As your FINAL action/);

    const chat = buildLaunchKickoffPrompt({
      hasRepository: false,
      inPlace: true,
    });
    expect(chat).toContain("directly in the user's folder (no worktree)");
    expect(chat).not.toMatch(/worktree\.|Run the repository's|Commit with/);
  });

  it("multiLensReview appends the multi-lens review instructions to reviewer launches only", () => {
    const reviewer = buildLaunchKickoffPrompt({
      hasRepository: true,
      pullRequest: { number: 7, role: "reviewer" },
      multiLensReview: true,
    });
    expect(reviewer.endsWith(`\n\n${MULTI_LENS_REVIEW_INSTRUCTIONS}`)).toBe(
      true,
    );
    expect(reviewer).toMatch(/4\. As your FINAL action/);
    expect(MULTI_LENS_REVIEW_INSTRUCTIONS).toMatch(
      /Security.*Functionality.*Coding standards/s,
    );
    expect(MULTI_LENS_REVIEW_INSTRUCTIONS).toContain("Cannot verify");
    for (const input of [
      { pullRequest: { number: 7, role: "reviewer" as const } },
      {
        pullRequest: { number: 7, role: "author" as const },
        multiLensReview: true,
      },
      { multiLensReview: true },
    ]) {
      expect(
        buildLaunchKickoffPrompt({ hasRepository: true, ...input }),
      ).not.toContain("multi-lens");
    }
  });

  it("a task AT the max nesting depth gets one line saying it cannot launch subtasks", () => {
    const at = buildLaunchKickoffPrompt({
      hasRepository: true,
      atMaxNestingDepth: 3,
    });
    expect(at).toContain(
      "You are at the max nesting depth (3), so you cannot launch subtasks: do the work yourself, or launch standalone tasks.",
    );
    expect(at.match(/max nesting depth/g)).toHaveLength(1);
    expect(at).toMatch(/\n7\. As your FINAL action/);
    // Below the max: no such line, numbering unchanged.
    const below = buildLaunchKickoffPrompt({ hasRepository: true });
    expect(below).not.toContain("nesting depth");
    expect(below).toMatch(/\n6\. As your FINAL action/);
  });
});

describe("buildLaunchKickoffPrompt: commitPolicy human-signs", () => {
  it("new work: stage, never commit/push/open a PR, propose the message, then report", () => {
    const text = buildLaunchKickoffPrompt({
      hasRepository: true,
      commitPolicy: "human-signs",
    });
    expect(text).toContain(
      "3. Stage your changes with `git add` and stop there: never run `git commit` or `git push`, and never open a pull request.",
    );
    expect(text).toMatch(
      /4\. When your staged changes are ready.*`propose_commit` tool/,
    );
    expect(text).not.toMatch(/Commit with a clear message|gh pr create/);
    expect(text).toMatch(
      /6\. As your FINAL action call the Harbormaster `report_status` tool/,
    );
  });

  it("new work based on another branch names the dependency in the message body", () => {
    const text = buildLaunchKickoffPrompt({
      hasRepository: true,
      commitPolicy: "human-signs",
      dependencyBranch: "feature/base",
    });
    expect(text).toContain(
      'based on "feature/base" (another task\'s branch, not yet merged) -- state that dependency in the message body.',
    );
  });

  it("a PR-bound author stages for the existing PR and proposes instead of pushing", () => {
    const text = buildLaunchKickoffPrompt({
      hasRepository: true,
      commitPolicy: "human-signs",
      pullRequest: { number: 7, role: "author" },
    });
    expect(text).toContain("pull request #7's head branch");
    expect(text).toContain(
      "never run `git commit` or `git push` (the user signs and pushes the commit to pull request #7's branch), and never open another pull request.",
    );
    expect(text).toContain("`propose_commit` tool");
    expect(text).not.toMatch(/push to the PR's branch|gh pr create/);
    expect(text).toMatch(/\n5\. If you are genuinely blocked/);
    expect(text).toMatch(/\n6\. As your FINAL action/);
  });

  it("reviewers, chats and repository-less tasks are unaffected", () => {
    for (const input of [
      {
        hasRepository: true,
        pullRequest: { number: 7, role: "reviewer" as const },
      },
      { hasRepository: false, inPlace: true },
      { hasRepository: false },
    ]) {
      expect(
        buildLaunchKickoffPrompt({ ...input, commitPolicy: "human-signs" }),
      ).toBe(buildLaunchKickoffPrompt(input));
    }
  });

  it("agent policy is today's contract", () => {
    expect(
      buildLaunchKickoffPrompt({ hasRepository: true, commitPolicy: "agent" }),
    ).toBe(buildLaunchKickoffPrompt({ hasRepository: true }));
  });
});
