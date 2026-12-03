// The Jira bridge's pure rules (engines/jira.ts, utilities/jira-adf.ts),
// ported from PR Ops' jira_bridge.py: issue-key detection order, status
// buckets, which update to propose when, transition matching, the apply
// input and the progress comment.

import { describe, expect, it } from "vitest";
import type { AutomationTaskView } from "../src/contracts/automations.js";
import type { JiraTransition } from "../src/contracts/jira.js";
import {
  detectJiraKeys,
  jiraProgressComment,
  jiraProposalFacts,
  jiraSettings,
  jiraStatusAtOrPast,
  jiraStatusCategory,
  normalizeSiteUrl,
  parseJiraApplyInput,
  pickJiraTransition,
} from "../src/engines/jira.js";
import { markdownToAdf } from "../src/utilities/jira-adf.js";

describe("issue-key detection (PR Ops extract_jira_keys)", () => {
  it("a key leading the PR title wins, then branch keys, then the title's others, then the task title", () => {
    expect(
      detectJiraKeys({
        prTitle: "SEC-82: prod listener [SEC-24]",
        branch: "gal/INFRA-9-listener",
        taskTitle: "DEV-1 follow-up",
      }),
    ).toEqual({
      primary: "SEC-82",
      keys: ["SEC-82", "INFRA-9", "SEC-24", "DEV-1"],
    });
    expect(detectJiraKeys({ prTitle: "[SEC-16] Fix the thing" }).primary).toBe(
      "SEC-16",
    );
    // No leading key: the branch beats a key later in the title.
    expect(
      detectJiraKeys({ prTitle: "Fix SEC-24 again", branch: "gal/SEC-82-x" })
        .keys,
    ).toEqual(["SEC-82", "SEC-24"]);
  });

  it("the branch is case-insensitive only with configured project keys", () => {
    expect(detectJiraKeys({ branch: "gal/in-2589-fix" }).keys).toEqual([]);
    expect(detectJiraKeys({ branch: "gal/in-2589-fix" }, ["IN"])).toEqual({
      primary: "IN-2589",
      keys: ["IN-2589"],
    });
    // Titles stay case-sensitive either way.
    expect(detectJiraKeys({ prTitle: "in-2589 fix" }, ["IN"]).keys).toEqual([]);
  });

  it("project keys restrict detection; the default takes any [A-Z][A-Z0-9]+-N key", () => {
    const sources = { prTitle: "HM-3 and SEC-4 and UTF-8" };
    expect(detectJiraKeys(sources).keys).toEqual(["HM-3", "SEC-4", "UTF-8"]);
    expect(detectJiraKeys(sources, ["SEC"]).keys).toEqual(["SEC-4"]);
  });

  it("keys are whole words, deduplicated and upper-cased", () => {
    expect(
      detectJiraKeys({
        prTitle: "xSEC-1 SEC-1x SEC-2",
        branch: "sec-2",
        taskTitle: "SEC-2",
      }).keys,
    ).toEqual(["SEC-2"]);
    expect(detectJiraKeys({ branch: "a/sec-2" }, ["sec"]).keys).toEqual([
      "SEC-2",
    ]);
    expect(detectJiraKeys({})).toEqual({ keys: [] });
  });
});

describe("status buckets", () => {
  it("reads Jira's status category, falling back to the status name", () => {
    expect(jiraStatusCategory("new", "Whatever")).toBe("todo");
    expect(jiraStatusCategory("indeterminate", "Whatever")).toBe("in-progress");
    expect(jiraStatusCategory("done", "Shipped")).toBe("done");
    expect(jiraStatusCategory(undefined, "Selected for Development")).toBe(
      "todo",
    );
    expect(jiraStatusCategory(undefined, "Code Review")).toBe("in-progress");
    expect(jiraStatusCategory(undefined, "Won't Do")).toBe("done");
    expect(jiraStatusCategory(undefined, "Parked")).toBe("unknown");
  });

  it("at-or-past: the same status (any case) or a later category", () => {
    const issue = (
      status: string,
      statusCategory: "todo" | "in-progress" | "done" | "unknown",
    ) => ({
      status,
      statusCategory,
    });
    expect(
      jiraStatusAtOrPast(issue("in review", "in-progress"), "In Review"),
    ).toBe(true);
    expect(jiraStatusAtOrPast(issue("Done", "done"), "In Review")).toBe(true);
    expect(jiraStatusAtOrPast(issue("To Do", "todo"), "In Review")).toBe(false);
    // Same category, another status: still proposed (sideways is the user's call).
    expect(
      jiraStatusAtOrPast(issue("In Progress", "in-progress"), "In Review"),
    ).toBe(false);
    // An unreadable target counts as in progress; an unreadable issue is never past.
    expect(jiraStatusAtOrPast(issue("Done", "done"), "Ready")).toBe(true);
    expect(jiraStatusAtOrPast(issue("Parked", "unknown"), "In Review")).toBe(
      false,
    );
    // Done is terminal: any done status is there already.
    expect(jiraStatusAtOrPast(issue("Closed", "done"), "Shipped", "done")).toBe(
      true,
    );
    expect(jiraStatusAtOrPast(issue("In QA", "in-progress"), "Done")).toBe(
      false,
    );
  });
});

describe("proposals (PR Ops propose_jira_updates)", () => {
  const settings = { reviewStatus: "In Review", doneStatus: "Done" };
  const task = (
    overrides: Partial<
      Pick<AutomationTaskView, "phase" | "outcome" | "pr">
    > = {},
  ): Pick<AutomationTaskView, "phase" | "outcome" | "pr"> => ({
    phase: "in-progress",
    outcome: null,
    pr: { number: 7, state: "open", role: "author" },
    ...overrides,
  });
  const todo = { status: "To Do", statusCategory: "todo" as const };

  it("review: the task's own open PR while the issue is short of the review status", () => {
    expect(jiraProposalFacts(task(), 0, todo, settings)).toEqual({
      proposeReview: true,
      proposeDone: false,
      doneTrigger: null,
    });
    for (const skipped of [
      task({ pr: { number: 7, state: "draft", role: "author" } }),
      task({ pr: { number: 7, state: "open", role: "reviewer" } }),
      task({ pr: null }),
    ]) {
      expect(jiraProposalFacts(skipped, 0, todo, settings).proposeReview).toBe(
        false,
      );
    }
    expect(
      jiraProposalFacts(
        task(),
        0,
        { status: "In Review", statusCategory: "in-progress" },
        settings,
      ).proposeReview,
    ).toBe(false);
    expect(
      jiraProposalFacts(task(), 0, todo, { ...settings, reviewStatus: "" })
        .proposeReview,
    ).toBe(false);
  });

  it("done: merged without a deploy pipeline, or landed after its deploys", () => {
    const merged = {
      number: 7,
      state: "merged" as const,
      role: "author" as const,
    };
    expect(jiraProposalFacts(task({ pr: merged }), 0, todo, settings)).toEqual({
      proposeReview: false,
      proposeDone: true,
      doneTrigger: "merged",
    });
    // With environments, a merge waits for the deploys…
    expect(
      jiraProposalFacts(
        task({ phase: "waiting", pr: merged }),
        2,
        todo,
        settings,
      ).proposeDone,
    ).toBe(false);
    // …and the landed task proposes.
    expect(
      jiraProposalFacts(
        task({ phase: "done", outcome: "completed", pr: merged }),
        2,
        todo,
        settings,
      ),
    ).toEqual({
      proposeReview: false,
      proposeDone: true,
      doneTrigger: "landed",
    });
    // A dropped task, an issue already done, an unset done status: nothing.
    expect(
      jiraProposalFacts(
        task({ phase: "done", outcome: "dropped", pr: merged }),
        2,
        todo,
        settings,
      ).proposeDone,
    ).toBe(false);
    expect(
      jiraProposalFacts(
        task({ pr: merged }),
        0,
        { status: "Closed", statusCategory: "done" },
        settings,
      ).proposeDone,
    ).toBe(false);
    expect(
      jiraProposalFacts(task({ pr: merged }), 0, todo, {
        ...settings,
        doneStatus: "",
      }),
    ).toEqual({ proposeReview: false, proposeDone: false, doneTrigger: null });
  });
});

describe("settings, transitions, apply input, comment", () => {
  it("applies defaults and normalizes the site URL and project keys", () => {
    expect(jiraSettings({})).toEqual({
      projectKeys: [],
      pollIntervalMs: 300_000,
      reviewStatus: "In Review",
      doneStatus: "Done",
      commentOnDone: true,
    });
    expect(
      jiraSettings({
        siteUrl: "https://acme.atlassian.net/",
        email: " me@acme.dev ",
        projectKeys: ["sec", "IN", "sec", "1x"],
        reviewStatus: "",
      }),
    ).toMatchObject({
      siteUrl: "https://acme.atlassian.net",
      email: "me@acme.dev",
      projectKeys: ["SEC", "IN"],
      reviewStatus: "",
    });
    expect(normalizeSiteUrl("http://acme.atlassian.net")).toBeUndefined();
    expect(normalizeSiteUrl("https://u:p@acme.atlassian.net")).toBeUndefined();
    expect(normalizeSiteUrl("https://acme.atlassian.net:8443")).toBeUndefined();
    expect(normalizeSiteUrl("https://evil.example")).toBeUndefined();
    expect(normalizeSiteUrl("https://atlassian.net")).toBeUndefined();
    expect(normalizeSiteUrl("not a url")).toBeUndefined();
  });

  it("matches a target to a transition by target status, then by transition name", () => {
    const transitions: JiraTransition[] = [
      {
        id: "11",
        name: "Start review",
        to: { name: "In Review", statusCategory: "in-progress" },
      },
      {
        id: "31",
        name: "Done",
        to: { name: "Closed", statusCategory: "done" },
      },
    ];
    expect(pickJiraTransition(transitions, "in review")?.id).toBe("11");
    expect(pickJiraTransition(transitions, "Done")?.id).toBe("31");
    expect(pickJiraTransition(transitions, "QA")).toBeUndefined();
  });

  it("validates the jiraApply button input", () => {
    expect(
      parseJiraApplyInput({
        key: "hm-12",
        status: "Done",
        comment: "true",
        prNumber: "7",
        event: "landed",
        prUrl: "",
      }),
    ).toEqual({
      key: "HM-12",
      status: "Done",
      comment: true,
      prNumber: 7,
      event: "landed",
    });
    expect(parseJiraApplyInput({ key: "HM-1", comment: "Hello" })).toEqual({
      key: "HM-1",
      comment: "Hello",
    });
    expect(() => parseJiraApplyInput({ status: "Done" })).toThrow(/issue key/);
    expect(() => parseJiraApplyInput({ key: "HM-1", comment: false })).toThrow(
      /status or a comment/,
    );
  });

  it("builds the progress comment (PR Ops build_progress_comment, trimmed)", () => {
    const now = new Date("2026-12-01T10:00:00Z");
    expect(
      jiraProgressComment(
        {
          key: "HM-12",
          prUrl: "https://github.com/acme/widgets/pull/7",
          prNumber: 7,
          repository: "github.com/acme/widgets",
          prTitle: "Fix login",
        },
        now,
      ),
    ).toBe(
      "**PR merged, 1 Dec.** [acme/widgets#7](https://github.com/acme/widgets/pull/7) merged — Fix login.",
    );
    expect(
      jiraProgressComment({ key: "HM-12", event: "landed", prNumber: 7 }, now),
    ).toBe("**Deployed, 1 Dec.** #7 merged and deployed.");
    // A local-path repository id is not shown; the PR URL names the repository.
    expect(
      jiraProgressComment(
        {
          key: "HM-12",
          prUrl: "https://github.com/acme/repo/pull/9",
          repository: "/tmp/x/repo",
        },
        now,
      ),
    ).toBe(
      "**PR merged, 1 Dec.** [acme/repo#9](https://github.com/acme/repo/pull/9) merged.",
    );
    expect(jiraProgressComment({ key: "HM-12" }, now)).toBe(
      "**PR merged, 1 Dec.** the pull request merged.",
    );
  });

  it("converts the comment to Atlassian Document Format", () => {
    expect(
      markdownToAdf(
        "**PR merged.** [#7](https://x.dev/7) as `abc`\nnext\n\n* one\n- [ ] two",
      ),
    ).toEqual({
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "PR merged.", marks: [{ type: "strong" }] },
            { type: "text", text: " " },
            {
              type: "text",
              text: "#7",
              marks: [{ type: "link", attrs: { href: "https://x.dev/7" } }],
            },
            { type: "text", text: " as " },
            { type: "text", text: "abc", marks: [{ type: "code" }] },
            { type: "hardBreak" },
            { type: "text", text: "next" },
          ],
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "one" }] },
              ],
            },
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "two" }] },
              ],
            },
          ],
        },
      ],
    });
  });
});
