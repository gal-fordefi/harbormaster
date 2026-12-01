// Engine: the shipped automations files (docs/automations.md A2, A9): the
// three built-in type files (`types/development.yaml`, `types/review.yaml`,
// `types/chat.yaml`: each a type definition plus its automations) and
// `general.yaml`. They are written when missing and never overwritten (C11:
// built-in types are editable defaults). The automations are translated 1:1
// from the pre-rename defaults (engines/automations/legacy-defaults.ts; the
// parity test in tests/automations-parity.test.ts replays recorded PR states
// through the retired movers and through these files), plus the new "PR
// approved" automation.
//
// Conditions read `facts`, not `event.data`, and listen to the board's own
// `harbormaster.task.*` events too, so an automation re-evaluates when a task
// enters the stage it cares about (the movers were level-triggered: they
// looked at every task on every tick).

import type { TaskTypeDefinition } from "../../contracts/stages.js";
import { builtinTaskTypes } from "../task-types.js";
import {
  GENERAL_AUTOMATIONS_FILE,
  parseAutomationFile,
  typeFileName,
} from "./automation-files.js";

/** The retired mover a default automation replaced (a pre-rules config could turn movers off). */
export type DefaultMover = "github-review" | "deployment-pipeline";

/** Where a default automation lives. */
export type DefaultScope = "development" | "review" | "general";

/** One shipped automation block (indented YAML list entry). */
export interface DefaultAutomationBlock {
  /** The automation id (the pre-rename rule id, kept). */
  id: string;
  scope: DefaultScope;
  /** Absent for automations no mover ever had (PR care): kept unless the legacy config turned every mover off. */
  mover?: DefaultMover;
  /** Comment + list entry, indented two spaces, ending in a newline. */
  yaml: string;
}

/** The PR care automations' shared guard: an author task that is not held, on a PR that is not blocked. */
const PR_CARE_GUARD = `task.pr != null && task.pr.role == "author" && !task.hold &&
      facts.github.?blocked.orValue(false) != true`;

/**
 * PR care (docs/pr-ops-port/pr-care.md, ported from PR Ops): the `prcare`
 * source says when a nudge is due (at most `maxAttemptsPerHead` per head
 * commit and problem) and when it gave up; these message the task's agent
 * and, past the cap, file an inbox item.
 */
const PR_CARE_BLOCKS: readonly DefaultAutomationBlock[] = [
  {
    id: "pr-care-fix-ci",
    scope: "development",
    yaml: `  # PR care: checks failed on the PR's head. Tell the agent which, and how
  # to read their logs. Messages from automations wait for your approval
  # in the inbox; a stopped agent is woken once approved.
  - id: pr-care-fix-ci
    label: Fix failing CI
    on: prcare.pr.ciNudgedAtChanged
    if: >-
      event.data.to != null && ${PR_CARE_GUARD}
    do:
      - action: message
        with:
          mode: followUp
          text: >-
            CI is failing on your PR \${task.pr.url} (head \${facts.github.headSha}).
            Failing checks: \${facts.github.?failingChecks.orValue([]).join(", ")}.
            Read the failure logs first: \`gh run view <run id> --log-failed\`
            (failing runs: \${facts.github.?failingRunIds.orValue([]).join(", ")};
            \`gh pr checks \${task.pr.number}\` lists them all). Fix the cause with
            the smallest safe change, run the repository's checks locally, then
            commit and push as your task's instructions say. If the failure is
            infrastructure, a missing secret or a flake you cannot fix safely,
            stop and tell the user the root cause instead.
            (Automated PR care nudge \${facts.prcare.ciAttempts} of \${facts.prcare.cap}.)
`,
  },
  {
    id: "pr-care-ci-back-to-work",
    scope: "development",
    yaml: `  # PR care: CI failing on a task that waits (In review, Approved, ...):
  # back to In progress while the agent fixes it.
  - id: pr-care-ci-back-to-work
    label: CI failing
    on: [prcare.pr.ciFailingChanged, prcare.pr.ciNudgedAtChanged]
    if: >-
      task.phase == "waiting" && task.stage != "deploying" &&
      facts.prcare.?ciFailing.orValue(false) == true && ${PR_CARE_GUARD}
    do:
      - action: move
        with: { to: in-progress }
`,
  },
  {
    id: "pr-care-ci-gave-up",
    scope: "development",
    yaml: `  # PR care: still failing after the allowed nudges on this head.
  - id: pr-care-ci-gave-up
    label: CI still failing
    on: prcare.pr.ciGaveUpChanged
    if: event.data.to == true && task != null
    do:
      - action: inbox
        with:
          title: 'CI still failing on \${task.title} after \${facts.prcare.ciAttempts} attempts'
          body: 'Failing checks on \${task.pr.url}: \${facts.github.?failingChecks.orValue([]).join(", ")}. PR care stopped nudging the agent on this commit; it needs your eyes.'
          buttons:
            - { label: Open task, action: openTask }
            - { label: Dismiss, action: dismiss }
`,
  },
  {
    id: "pr-care-resolve-conflicts",
    scope: "development",
    yaml: `  # PR care: the PR has merge conflicts with its base branch.
  - id: pr-care-resolve-conflicts
    label: Resolve conflicts
    on: prcare.pr.conflictNudgedAtChanged
    if: >-
      event.data.to != null && ${PR_CARE_GUARD}
    do:
      - action: message
        with:
          mode: followUp
          text: >-
            Your PR \${task.pr.url} has merge conflicts with its base branch.
            Fetch the base branch, merge it into this branch (or rebase, if your
            task's instructions say so) and resolve the conflicts keeping both
            sides' intent, run the repository's checks locally, then commit and
            push. If the two intents genuinely conflict, abort the merge and ask
            the user. (Automated PR care nudge \${facts.prcare.conflictAttempts} of \${facts.prcare.cap}.)
`,
  },
  {
    id: "pr-care-conflicts-gave-up",
    scope: "development",
    yaml: `  # PR care: still conflicting after the allowed nudges on this head.
  - id: pr-care-conflicts-gave-up
    label: Still conflicting
    on: prcare.pr.conflictGaveUpChanged
    if: event.data.to == true && task != null
    do:
      - action: inbox
        with:
          title: 'Merge conflicts on \${task.title} after \${facts.prcare.conflictAttempts} attempts'
          body: 'PR care stopped nudging the agent about the conflicts on \${task.pr.url}; it needs your eyes.'
          buttons:
            - { label: Open task, action: openTask }
            - { label: Dismiss, action: dismiss }
`,
  },
  {
    id: "pr-care-review-threads",
    scope: "development",
    yaml: `  # PR care: reviewers opened threads you have not answered. Threads you
  # already replied to yourself are not counted and must not be touched.
  - id: pr-care-review-threads
    label: Address review threads
    on: prcare.pr.threadsNudgedAtChanged
    if: >-
      event.data.to != null && ${PR_CARE_GUARD}
    do:
      - action: message
        with:
          mode: followUp
          text: >-
            Reviewers left \${facts.prcare.threadsUntouched} unresolved review
            thread(s) on your PR \${task.pr.url} that nobody on your side has
            answered. Read them (\`gh pr view \${task.pr.number} --comments\`, or
            the reviewThreads of the PR through \`gh api graphql\`). Leave alone
            every thread the user already replied to: never post over the user's
            own conversation. For each other thread: fix what is valid with the
            smallest safe change, run the checks, commit and push as your task's
            instructions say, then reply on the thread with what you did (or why
            the finding does not apply). Never resolve a human reviewer's thread
            yourself; design or scope questions go to the user.
            (Automated PR care nudge \${facts.prcare.threadsAttempts} of \${facts.prcare.cap}.)
`,
  },
  {
    id: "pr-care-threads-gave-up",
    scope: "development",
    yaml: `  # PR care: review threads still unanswered after the allowed nudges.
  - id: pr-care-threads-gave-up
    label: Threads still open
    on: prcare.pr.threadsGaveUpChanged
    if: event.data.to == true && task != null
    do:
      - action: inbox
        with:
          title: 'Review threads still open on \${task.title} after \${facts.prcare.threadsAttempts} attempts'
          body: '\${facts.prcare.threadsUntouched} unanswered review thread(s) on \${task.pr.url}. PR care stopped nudging the agent on this commit; it needs your eyes.'
          buttons:
            - { label: Open task, action: openTask }
            - { label: Dismiss, action: dismiss }
`,
  },
];

const COMMON_HEADER = `# Docs: docs/automations.md. Schema: packages/core/schemas/automations.schema.json
# Language reference (for you and your agents): AGENTS.md in this folder.
#
# Automations run in order; per refresh tick a task makes at most one move
# (the first matching automation wins), every matching inbox / createTask /
# message action runs. A type's own automations run first, then General's.
#
# Every automation needs a \`label\`: its name on the Automations page and the
# short tag the task's audit line and History show for its actions.
#
# CEL variables: event, task (phase, type, stage, stageInputs, environment,
# outcome, pr, ...), facts (facts.github, facts["version-endpoint"],
# facts.harbormaster), repo. JS escape hatch: if: js:./checks.mjs#fn
`;

const TYPE_HEADER = (
  label: string,
  extra: string,
) => `# Harbormaster task type: ${label}. ${extra}
# Edit it freely: "Restore defaults" on the Automations page only writes back
# a built-in type file that is missing; it never overwrites.
${COMMON_HEADER}`;

export const DEFAULT_GENERAL_HEADER = `# Harbormaster automations that belong to no type (General).
${COMMON_HEADER}`;

const AUTOMATION_BLOCKS: readonly DefaultAutomationBlock[] = [
  {
    id: "pr-merged-enter-deploy",
    scope: "development",
    mover: "deployment-pipeline",
    yaml: `  # A merged PR enters the Deploying stage, at the first deploy environment
  # (or the environment-less "Production deploy" wait when the repository
  # has no pipeline).
  - id: pr-merged-enter-deploy
    label: PR merged
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      task.pr != null && task.pr.role == "author" &&
      "state" in facts.github && facts.github.state == "merged" &&
      (task.phase == "in-progress" || task.stage == "in-review" || task.stage == "approved")
    do:
      - action: move
        with: { to: deploying }
`,
  },
  {
    id: "review-changes-requested",
    scope: "development",
    mover: "github-review",
    yaml: `  # Changes requested (or human feedback) on the current head, or the PR
  # went back to draft: the work returns to In progress.
  - id: review-changes-requested
    label: Needs changes
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      (task.stage == "in-review" || task.stage == "approved") &&
      task.pr != null && task.pr.role == "author" &&
      "state" in facts.github && facts.github.state != "merged" &&
      (facts.github.state == "draft" ||
       (facts.github.reviewDecision == "changes_requested" && facts.github.changesRequestedOnHead != false) ||
       facts.github.humanFeedbackOnHead == true)
    do:
      - action: move
        with: { to: in-progress }
`,
  },
  {
    id: "review-requested-enter-review",
    scope: "development",
    mover: "github-review",
    yaml: `  # A requested or submitted review moves In progress tasks into In review
  # (unless that review asked for changes on the current head, or PR care
  # sent the task back to fix failing CI).
  - id: review-requested-enter-review
    label: Review requested
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      task.phase == "in-progress" && task.pr != null && task.pr.role == "author" &&
      "state" in facts.github &&
      facts.github.state != "merged" && facts.github.state != "draft" &&
      !(facts.github.reviewDecision == "changes_requested" && facts.github.changesRequestedOnHead != false) &&
      facts.github.humanFeedbackOnHead != true &&
      facts.prcare.?ciFailing.orValue(false) != true &&
      (facts.github.reviewRequested == true || facts.github.reviewSubmitted == true)
    do:
      - action: move
        with: { to: in-review }
`,
  },
  {
    id: "pr-approved",
    scope: "development",
    mover: "github-review",
    yaml: `  # The PR was approved: the task is Approved until it is merged (not
  # while PR care has it fixing failing CI).
  - id: pr-approved
    label: PR approved
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      (task.stage == "in-progress" || task.stage == "in-review") &&
      task.pr != null && task.pr.role == "author" &&
      "state" in facts.github &&
      facts.github.state != "merged" && facts.github.state != "draft" &&
      facts.prcare.?ciFailing.orValue(false) != true &&
      facts.github.reviewDecision == "approved"
    do:
      - action: move
        with: { to: approved }
`,
  },
  {
    id: "deploy-adopt-first-stage",
    scope: "development",
    mover: "deployment-pipeline",
    yaml: `  # An environment-less production wait in a repository that has since
  # gained a pipeline adopts its first environment.
  - id: deploy-adopt-first-stage
    label: Pipeline added
    on: [harbormaster.task.*]
    if: >-
      task.stage == "deploying" &&
      (task.environment == null || task.environment.id == "__production") &&
      repo != null && size(repo.deployment.environments) > 0
    do:
      - action: move
        with: { to: deploying }
`,
  },
  {
    id: "deploy-advance-stage",
    scope: "development",
    mover: "deployment-pipeline",
    yaml: `  # The version endpoint shows the merge commit deployed: enter the next
  # environment (scanning past consecutive hooked environments that already
  # have it).
  - id: deploy-advance-stage
    label: Stage deployed
    on: [version-endpoint.deployment.*]
    if: >-
      task.stage == "deploying" && task.environment != null &&
      facts["version-endpoint"].?stageId.orValue("") == task.environment.id &&
      facts["version-endpoint"].?next.orValue(null) != null
    do:
      - action: move
        with:
          to: deploying
          environment: '\${facts["version-endpoint"].next}'
`,
  },
  {
    id: "deploy-land",
    scope: "development",
    mover: "deployment-pipeline",
    yaml: `  # Deployed past the last environment: land the task. Never force-deletes: a
  # dirty worktree or a live pane keeps it in Deploying with a
  # "deployed and ready to land" warning until you mark it Done.
  - id: deploy-land
    label: Fully deployed
    on: [version-endpoint.deployment.*]
    if: >-
      task.stage == "deploying" && task.environment != null &&
      facts["version-endpoint"].?stageId.orValue("") == task.environment.id &&
      facts["version-endpoint"].?land.orValue(false) == true
    do:
      - action: move
        with: { to: done }
`,
  },
  ...PR_CARE_BLOCKS,
  {
    id: "reviewer-author-activity",
    scope: "review",
    mover: "github-review",
    yaml: `  # The author pushed or replied: back to Reviewing.
  - id: reviewer-author-activity
    label: Author activity
    on: github.pr.lastAuthorActivityAtChanged
    if: task.pr != null && task.pr.role == "reviewer" && task.stage == "waiting-on-author"
    do: [{ action: move, with: { to: reviewing } }]
`,
  },
  {
    id: "reviewer-pr-closed",
    scope: "review",
    mover: "github-review",
    yaml: `  # The PR closed (or merged): the review is over.
  - id: reviewer-pr-closed
    label: PR closed
    on: github.pr.closedChanged
    if: task.pr != null && task.pr.role == "reviewer" && event.data.to == true
    do: [{ action: move, with: { to: done } }]
`,
  },
  {
    id: "review-requested-inbox",
    scope: "general",
    mover: "github-review",
    yaml: `  # Someone asked you for a review (needs config sources.github.settings
  # .watchReviewRequests: true): an inbox item that can open a Review task.
  - id: review-requested-inbox
    label: Review request
    on: github.reviewRequest.appeared
    do:
      - action: inbox
        with:
          title: 'Review requested: \${event.data.title}'
          body: '\${event.data.repository}#\${event.data.number} by \${event.data.author}'
          buttons:
            - label: Create review task
              action: createTask
              with:
                title: 'Review: \${event.data.title}'
                pr: '\${event.data.url}'
                role: reviewer
                type: review
                start: true
            - { label: Dismiss, action: dismiss }
`,
  },
];

/** Every shipped automation block (the "PR approved" one is new; the rest are 1:1 from the old defaults). */
export function defaultAutomationBlocks(): readonly DefaultAutomationBlock[] {
  return AUTOMATION_BLOCKS;
}

/** A scalar as plain YAML when that is unambiguous, else double-quoted. */
function yamlScalar(value: string): string {
  return /^[A-Za-z][\w .,;'()/-]*$/.test(value) && !value.includes(": ")
    ? value
    : JSON.stringify(value);
}

/**
 * The definition part of a shipped type file, written from the built-in
 * definitions in engines/task-types.ts (the one source of the built-in
 * types; tests/builtin-types-consistency.test.ts reads it back).
 */
function typeDefinitionYaml(type: TaskTypeDefinition): string {
  const head = [
    `id: ${type.id}`,
    `label: ${yamlScalar(type.label)}`,
    ...(type.description
      ? [`description: ${yamlScalar(type.description)}`]
      : []),
    ...(type.icon ? [`icon: ${type.icon}`] : []),
    `folder: ${type.folder}`,
    `needs: ${type.needs}`,
  ];
  const stages = type.stages.map((stage) => {
    const extra = [
      ...(stage.behavior ? [`behavior: ${stage.behavior}`] : []),
      ...(stage.description
        ? [`description: ${yamlScalar(stage.description)}`]
        : []),
    ];
    if (extra.length === 0) {
      return `  - { id: ${stage.id}, label: ${yamlScalar(stage.label)}, phase: ${stage.phase} }`;
    }
    return [
      `  - id: ${stage.id}`,
      `    label: ${yamlScalar(stage.label)}`,
      `    phase: ${stage.phase}`,
      ...extra.map((line) => `    ${line}`),
    ].join("\n");
  });
  return `${head.join("\n")}\n\nstages:\n${stages.join("\n")}\n`;
}

const TYPE_DEFINITIONS: Readonly<Record<string, string>> = Object.fromEntries(
  builtinTaskTypes().map((type) => [type.id, typeDefinitionYaml(type)]),
);

const TYPE_HEADERS: Readonly<Record<string, string>> = {
  development: TYPE_HEADER(
    "Development",
    "Its stages, and the automations that move its tasks.",
  ),
  review: TYPE_HEADER(
    "Review",
    "Its stages, and the automations that move its tasks.",
  ),
  chat: TYPE_HEADER(
    "Chat",
    "Its stages, and the automations that move its tasks.",
  ),
};

/** Options for assembling a shipped file. */
export interface DefaultFileOptions {
  /** Retired movers whose automations are kept (default: all; `[]` = none, mover-less automations included). */
  movers?: readonly DefaultMover[];
  /** Automation ids to leave out (ids the user deleted or edited before the migration). */
  exclude?: ReadonlySet<string>;
}

function selectBlocks(
  scope: DefaultScope,
  options: DefaultFileOptions,
): DefaultAutomationBlock[] {
  return AUTOMATION_BLOCKS.filter(
    (block) =>
      block.scope === scope &&
      (!options.movers ||
        (block.mover
          ? options.movers.includes(block.mover)
          : options.movers.length > 0)) &&
      !options.exclude?.has(block.id),
  );
}

/** The ids of the three built-in types. */
export const BUILTIN_TYPE_FILE_IDS = ["development", "review", "chat"] as const;

/** Text of a built-in type file (`undefined` for an id that is not built in). */
export function defaultTypeYaml(
  typeId: string,
  options: DefaultFileOptions = {},
): string | undefined {
  const definition = TYPE_DEFINITIONS[typeId];
  const header = TYPE_HEADERS[typeId];
  if (!definition || !header) return undefined;
  const blocks =
    typeId === "development" || typeId === "review"
      ? selectBlocks(typeId, options)
      : [];
  return `${header}\n${definition}\nautomations:${
    blocks.length === 0 ? " []\n" : `\n${blocks.map((b) => b.yaml).join("\n")}`
  }`;
}

/** Text of the shipped `general.yaml`. */
export function defaultGeneralYaml(options: DefaultFileOptions = {}): string {
  const blocks = selectBlocks("general", options);
  return `${DEFAULT_GENERAL_HEADER}\nautomations:${
    blocks.length === 0 ? " []\n" : `\n${blocks.map((b) => b.yaml).join("\n")}`
  }`;
}

/** Every shipped file (automations-dir-relative path → text), as written on a fresh install. */
export function defaultAutomationFiles(
  options: DefaultFileOptions = {},
): Record<string, string> {
  const files: Record<string, string> = {
    [GENERAL_AUTOMATIONS_FILE]: defaultGeneralYaml(options),
  };
  for (const id of BUILTIN_TYPE_FILE_IDS) {
    files[typeFileName(id)] = defaultTypeYaml(id, options) as string;
  }
  return files;
}

/** The shipped files as written on a fresh install. */
export const DEFAULT_AUTOMATION_FILES: Readonly<Record<string, string>> =
  defaultAutomationFiles();

let builtinDefinitions: TaskTypeDefinition[] | undefined;

/**
 * The built-in types' shipped definitions, parsed from the shipped files:
 * the fallback when a built-in type file fails to load (A2: a broken file
 * never takes the type away).
 */
export function shippedTypeDefinitions(): readonly TaskTypeDefinition[] {
  if (!builtinDefinitions) {
    builtinDefinitions = BUILTIN_TYPE_FILE_IDS.map((id) => {
      const file = typeFileName(id);
      const parsed = parseAutomationFile({
        file,
        path: file,
        scope: { kind: "type", typeId: id },
        text: defaultTypeYaml(id) as string,
      });
      if (!parsed.definition) {
        throw new Error(
          `the shipped ${file} does not parse: ${parsed.problems.join("; ")}`,
        );
      }
      return parsed.definition;
    });
  }
  return builtinDefinitions;
}
