// Engine: the agent-facing guide to the automations language, written as
// `<stateDir>/automations/AGENTS.md` (plus a `CLAUDE.md` that imports it) on
// every start, so an agent working in the automations directory has the
// reference in its context. Pure: the text is built from the schema (action
// names, `with` fields, required keys), the github source's fact names and
// typed field tables below (an `AutomationTaskView` or action-input field
// added without a line here fails typecheck).

import type {
  AutomationTaskView,
  CreateTaskActionInput,
  InboxActionInput,
  MessageActionInput,
  StageMoveActionInput,
} from "../../contracts/automations.js";
import type { SuggestReviewersActionInput } from "../../contracts/reviewers.js";
import { prCareSettings, stepPrCare } from "../pr-care.js";
import { pullRequestFacts } from "../sources/github-source.js";
import { AUTOMATIONS_SCHEMA } from "./automations-schema.js";

/** First line of the managed guide; never edit the generated file. */
export const AUTOMATIONS_GUIDE_HEADER =
  "<!-- Managed by Harbormaster: regenerated on every start. Do not edit; put your notes in YAML comments. -->";

/** Managed files in the automations dir (dir-relative path → text). */
export const AUTOMATIONS_GUIDE_FILE = "AGENTS.md";
export const AUTOMATIONS_GUIDE_CLAUDE_FILE = "CLAUDE.md";

/** `task` in CEL: one line per `AutomationTaskView` field. */
const TASK_FIELDS: Record<keyof AutomationTaskView, string> = {
  id: "task id",
  title: "task title",
  kind: '`"task"` or `"temp_task"`',
  phase:
    '`"backlog"` | `"in-progress"` | `"waiting"` | `"done"` (the phase of the stage; was `task.state`)',
  type: 'the task\'s type id: `"development"` | `"review"` | `"chat"` | a type you added',
  stage:
    'the stage id within its type, e.g. `"in-review"`, `"waiting-on-reply"`, `"deploying"` (was `task.awaiting.kind`)',
  stageInputs:
    "inputs given on entering the stage, e.g. `task.stageInputs.permalink`; `{}` when none",
  environment:
    'the deploy environment while the task is in a deploy stage: `{ id, label }` (`id` is `"__production"` for the environment-less wait), `null` otherwise (was `task.awaiting.stageId`)',
  targetEnvironment:
    "where the deployment ends: a `repo.deployment.environments` id, `\"none\"` (no deployment after merge), or `null` (the whole pipeline). The task's override (`harbormaster set_target_env`) wins over the PR's `target-env: <env>` body line or label (also `facts.github.targetEnvironment`)",
  outcome: '`"completed"` | `"dropped"` for a Done task, `null` otherwise',
  branch: "branch name or `null`",
  repository: "repository id (`github.com/org/repo`) or `null`",
  pr: 'the task\'s PR or `null`: `number`, `url`, `state` (`"draft"` | `"open"` | `"merged"` | `"closed"`), `reviewDecision`, `headRefOid`, `mergeCommit`, … and `role` (`"author"` | `"reviewer"`)',
  parentTaskId: "parent task id or `null`",
  createdAt: "ISO time",
  phaseChangedAt: "ISO time the task last changed phase",
  hold: "`true` while the user has the task on hold (`harbormaster hold <task>`): leave it alone",
};

const MOVE_FIELDS: Record<keyof StageMoveActionInput, string> = {
  to: "a stage id of the task's own type (`in-review`, `deploying`, `done`, …), or a phase id (`backlog` | `in-progress` | `waiting` | `done`) meaning the type's first stage in that phase; a stage id wins when both match. An unknown target fails the action with `no stage <to> in type <type>`",
  input:
    "stage inputs (strings), e.g. `{ permalink: ... }` for a Slack wait (`waiting-on-reply`)",
  environment:
    "for a deploy stage: the deploy environment id to enter (default: the repository's first environment)",
  enter:
    "run the stage behavior's on-entry action (push/open PR, squash-merge); default `false`: automations only move",
  outcome:
    "when `to` is the done stage: `completed` (default) | `dropped` (how the task ends)",
};

const INBOX_FIELDS: Record<keyof InboxActionInput, string> = {
  title: "item title",
  body: "markdown body",
  priority: "`false` files it under Other instead of Priority (default `true`)",
  dedupeKey:
    "stable id of what the item is about: not filed again while an item with the same key is open or snoozed, or ever after one was dismissed",
  buttons:
    "list of `{ label, action: openTask | createTask | dismiss | snooze | jiraApply | requestReviewers, with? }` (`createTask`'s `with` = the createTask fields; `jiraApply`'s = `{ key, status?, comment? }`; `requestReviewers`' = `{ repository, pullRequest, reviewers?, teams? }`, run only on the click)",
};

const CREATE_TASK_FIELDS: Record<keyof CreateTaskActionInput, string> = {
  title: "task title",
  prompt: "the agent's first prompt",
  type: "the new task's type (`review` for a Review task); default derived",
  repository: "repository id; derived from `pr` when it is a URL",
  pr: "PR number or URL",
  role: "`author` | `reviewer`",
  start: "launch the agent right away",
  stage:
    "stage or phase id for the new task (`in-review`, `waiting`, …); default backlog or in-progress from `start`",
};

const MESSAGE_FIELDS: Record<keyof MessageActionInput, string> = {
  text: "message text",
  mode: "`steer` (interrupt) | `followUp` (after the current turn)",
  to: "target task id (default: the event's task)",
};

const SUGGEST_REVIEWERS_FIELDS: Record<
  keyof SuggestReviewersActionInput,
  string
> = {
  limit: "candidates offered (default 3, at most 5)",
};

const ACTION_FIELDS: Record<string, Record<string, string>> = {
  move: MOVE_FIELDS,
  inbox: INBOX_FIELDS,
  createTask: CREATE_TASK_FIELDS,
  message: MESSAGE_FIELDS,
  suggestReviewers: SUGGEST_REVIEWERS_FIELDS,
};

const ACTION_SUMMARY: Record<string, string> = {
  move: "move the event's task to another stage (of its own type)",
  inbox: "add an item to the inbox",
  createTask: "create a task",
  message: "send a message to a task's agent session",
  suggestReviewers:
    "for the event's author task: an inbox item ranking who should review its PR (from the changed files' history and CODEOWNERS), one `Request @login` button each; nothing is requested until a button is clicked, and a PR is suggested for once",
};

/** Built-in action names, from the schema's `action` enum. */
export function automationActionNames(): string[] {
  const actions = AUTOMATIONS_SCHEMA.definitions.action.properties.action.anyOf;
  for (const option of actions) {
    if ("enum" in option) return [...option.enum];
  }
  return [];
}

/** `with` field names of a built-in action and which are required, from the schema. */
function schemaFields(action: string): { names: string[]; required: string[] } {
  const definitions = AUTOMATIONS_SCHEMA.definitions as unknown as Record<
    string,
    { properties?: Record<string, unknown>; required?: readonly string[] }
  >;
  const definition = definitions[`${action}Input`];
  return {
    names: Object.keys(definition?.properties ?? {}),
    required: [...(definition?.required ?? [])],
  };
}

/** The github source's per-task fact names (`facts.github.*`). */
function githubFactNames(): string[] {
  return Object.keys(
    pullRequestFacts({
      number: 0,
      url: "",
      state: "OPEN",
      isDraft: false,
      reviewRequested: false,
      reviewSubmitted: false,
    }),
  );
}

/** The prcare source's per-task fact names (`facts.prcare.*`). */
function prCareFactNames(): string[] {
  return Object.keys(
    stepPrCare(
      undefined,
      {
        eligible: false,
        headSha: null,
        failingChecks: [],
        checks: null,
        mergeable: null,
        untouchedThreads: 0,
        agent: null,
      },
      prCareSettings({}),
      new Date(0),
    ).facts,
  );
}

function actionSection(action: string): string {
  const { names, required } = schemaFields(action);
  const described = ACTION_FIELDS[action] ?? {};
  const lines = names.map((name) => {
    const note = described[name] ?? "";
    const flag = required.includes(name) ? " **(required)**" : "";
    return `  - \`${name}\`${flag}: ${note}`;
  });
  return [
    `- \`${action}\`: ${ACTION_SUMMARY[action] ?? ""}. \`with\`:`,
    ...lines,
  ].join("\n");
}

/** The guide's worked example (a complete, valid General file; a test parses it). */
export const AUTOMATIONS_GUIDE_EXAMPLE_YAML = `automations:
  - id: approved-nudge
    label: PR approved
    on: github.pr.reviewDecisionChanged
    if: >-
      task != null && task.pr != null && task.pr.role == "author" &&
      event.data.to == "approved"
    do:
      - action: message
        with:
          text: 'PR #\${facts.github.number} was approved. Rebase if needed and make sure CI is green.'
          mode: followUp
  - id: ci-failed-inbox
    label: CI failed
    on: github.pr.checksChanged
    if: task != null && "checks" in facts.github && facts.github.checks == "failure"
    do:
      - action: inbox
        with:
          title: 'CI failed: \${task.title}'
          body: '\${facts.github.url}'
          buttons:
            - { label: Open, action: openTask }
            - { label: Dismiss, action: dismiss }
`;

/** The guide's worked type file (a complete, valid type file; a test parses it). */
export const AUTOMATIONS_GUIDE_TYPE_EXAMPLE_YAML = `id: qa
label: QA
description: Test a change before it ships.
folder: worktree
needs: branch

stages:
  - { id: backlog, label: Backlog, phase: backlog }
  - { id: testing, label: Testing, phase: in-progress }
  - { id: waiting-on-fix, label: Waiting on fix, phase: waiting }
  - { id: done, label: Done, phase: done }

automations:
  - id: qa-pr-merged
    label: PR merged
    on: [github.pr.*, harbormaster.task.*]
    if: >-
      task.pr != null && "state" in facts.github && facts.github.state == "merged"
    do:
      - action: move
        with: { to: done }
`;

function buildGuide(): string {
  const actions = automationActionNames();
  const automationRequired =
    AUTOMATIONS_SCHEMA.definitions.automation.required.join("`, `");
  const taskFields = (
    Object.keys(TASK_FIELDS) as Array<keyof AutomationTaskView>
  )
    .map((field) => `  - \`task.${field}\`: ${TASK_FIELDS[field]}`)
    .join("\n");
  return `${AUTOMATIONS_GUIDE_HEADER}

# Harbormaster automations

This folder holds Harbormaster's board automation: **event → condition →
action**, and the task **types** whose stages those automations move tasks
between. Harbormaster (the app) re-reads these files on every refresh tick;
nothing needs restarting. JSON Schema:
\`packages/core/schemas/automations.schema.json\` in the Harbormaster repo.

## Concepts

- A **task** has a **type** (\`task.type\`: \`development\`, \`review\`, \`chat\`, or one you
  add), sits in one **stage** of that type (\`task.stage\`) and, through the stage,
  in one **phase** (\`task.phase\`): \`backlog\` → \`in-progress\` → \`waiting\` → \`done\`.
  A Done task ended \`completed\` or \`dropped\` (\`task.outcome\`).
- A **type** owns its ordered **stages** (each belongs to exactly one phase), its
  defaults and what a task needs (\`branch\`, \`pull-request\`, \`nothing\`), and the
  **automations** that move its tasks.
- A **stage behavior** gives a stage its on-entry action and inputs:
  \`review\` (push the branch, open or reuse the PR), \`slack\` (optional Slack
  permalink input), \`deploy\` (squash-merge a still-open PR, then enter the
  repository's first deploy environment) and \`author-response\`. A stage with no
  behavior is a plain stage. Addons may provide more (\`provides.stages\`).
- The phases' own behavior is fixed in core: leaving \`backlog\` starts the task;
  entering \`done\` asks the Done question and cleans up.

## Files

- \`general.yaml\`: automations that belong to no type. They run for every task.
- \`types/<id>.yaml\`: one task type: its definition and its automations, which
  run only for tasks of that type. The file name must equal the \`id\`. The three
  built-in types (\`development\`, \`review\`, \`chat\`) ship as editable files; a
  built-in file that fails to load falls back to its shipped stages (its
  automations do not load).
- \`legacy-repos/\`: per-repository overrides from before the rework, moved aside
  and **never loaded**. Copy what you still need into \`general.yaml\` or a type
  file.
- \`untranslated.yaml\` (only after the migration from \`rules/\`): rules it could
  not translate, kept as written with a \`# Migration:\` comment and **never
  loaded**. Fix each one, then move it into \`general.yaml\` or a type file.
- \`*.mjs\`: optional JS escape-hatch modules (see below).
- A file with any validation problem loads **nothing** (no automations, and for
  a user type file no type: its tasks keep their stored type and stage).
- \`AGENTS.md\` / \`CLAUDE.md\` (this guide) are rewritten on every start.

### A type file

\`\`\`yaml
${AUTOMATIONS_GUIDE_TYPE_EXAMPLE_YAML}\`\`\`

Type keys: \`id\` (kebab-case), \`label\`, \`description\`, \`icon\` (a lucide icon name),
\`folder\` (\`worktree\` | \`pr-checkout\` | \`in-place\`: where its tasks run by default),
\`needs\` (\`branch\` | \`pull-request\` | \`nothing\`: what a task must have to change
to this type), \`defaults\` (\`agent\`, \`model\`, \`thinking\`, \`prompt\`), \`stages\`,
\`automations\`. Stage keys: \`id\`, \`label\`, \`phase\` (\`backlog\` | \`in-progress\` | \`waiting\`
| \`done\`), \`description\`, \`behavior\`, \`prompt\`, \`agent\`, \`model\`, \`startAgent\`.
Rules: stage ids are unique; at least one stage in \`backlog\` and in
\`in-progress\`; **exactly one** stage in \`done\`; \`behavior\` must be a registered
id.

## An automation

\`\`\`yaml
automations:
  - id: my-automation      # unique within the file; [A-Za-z0-9][A-Za-z0-9._-]*
    label: Short name      # REQUIRED, 1-40 chars: shown on the Automations page and in task history
    description: optional free-form note
    on: [github.pr.*]      # event type(s)
    if: task.phase == "in-progress"   # optional condition; absent = always
    do:                    # one or more actions, in order
      - action: move
        with: { to: in-review }
\`\`\`

Required keys: \`${automationRequired}\`. **\`label\` is required**: an automation
without one makes the whole file fail to load.

### \`on\`: event types

A string or a list. Exact (\`github.pr.mergedChanged\`) or a glob: \`*\`
matches one dot-separated segment, \`**\` any number of segments
(\`github.pr.*\`, \`**\`).

Events are CloudEvents (\`event.id\`, \`event.source\`, \`event.type\`,
\`event.subject\` = \`task/<id>\` when about a task, \`event.time\`,
\`event.data\`). Sources snapshot facts and Harbormaster diffs them into:

- \`<source>.<entity>.<field>Changed\` with \`event.data = { from, to }\`
- \`<source>.<entity>.appeared\` / \`.disappeared\` with \`event.data\` = the facts

Built-in sources and entities:

- \`github.pr.*\`: the task's PR (fields below).
- \`github.reviewRequest.*\` / \`github.authoredPr.*\` / \`github.mention.*\`:
  open PRs requesting your review / that you authored / that mention you
  (opt-in: \`sources.github.settings.watchReviewRequests\` /
  \`watchAuthoredPrs\` / \`watchMentions\`); data: \`repository\`, \`number\`,
  \`url\`, \`title\`, \`author\` (\`isDraft\` on authored and review-request
  hits). No task.
- \`version-endpoint.deployment.*\`: a task in a deploy stage whose environment is
  hooked to \`version-endpoint\`.
- \`slack.thread.*\`: the Slack thread a task waits on (its Slack stage
  \`permalink\`, or a permalink in its title); needs a Slack token
  (docs/pr-ops-port/slack.md). A new reply is \`slack.thread.latestReplyAtChanged\`.
- \`jira.issue.*\`: the Jira issue whose key the task's PR title, branch or title
  names (needs config.json \`sources.jira.settings.siteUrl\`).
- \`harbormaster.task.*\`: the board itself (\`phase\`, \`type\`, \`stage\`, \`outcome\`,
  \`environment\`, \`repository\`, \`branch\`, \`pipeline\`): \`harbormaster.task.phaseChanged\`,
  \`.stageChanged\`, \`.typeChanged\`, \`.outcomeChanged\`, \`.environmentChanged\`. It fires
  when a task changes stage, so an automation re-evaluates when a task enters the
  stage it cares about. Listening to \`[github.pr.*, harbormaster.task.*]\` and
  reading \`facts\` (not \`event.data\`) makes an automation level-triggered. Two live
  facts too: \`harbormaster.task.agentChanged\` (what the task's agent is doing) and
  \`harbormaster.task.worktree.dirtyChanged\` (uncommitted changes in an In progress
  task's worktree), e.g. "agent idle + dirty worktree → \`message\`
  \`/plannotator-review\`" (no such automation ships).
- \`errors.error.*\`: Harbormaster's own recurring errors (its main.log and failed
  or warning entries of this audit log), one subject \`errors/<fingerprint>\` per
  error over the threshold (\`sources.errors.settings.minOccurrences\` within
  \`windowMinutes\`); \`errors.error.appeared\` when one crosses it. Facts:
  \`fingerprint\`, \`summary\`, \`count\`, \`windowCount\`, \`firstSeen\`, \`lastSeen\`,
  \`sample\`, \`origin\` (\`log\` | \`audit\`), \`threshold\`, \`windowMinutes\`,
  \`logFile\`, \`auditDir\`, \`repository\` (the Harbormaster checkout or \`null\`). No task.
- \`prcare.pr.*\`: PR care (keeps open author PRs moving): per task and head
  commit, whether the agent is due a nudge about failing CI, a merge conflict
  or unanswered review threads. \`prcare.pr.<kind>NudgedAtChanged\` (\`ci\`,
  \`conflict\`, \`threads\`; \`event.data.to\` is \`null\` when a new head resets it)
  means "nudge now"; \`prcare.pr.<kind>GaveUpChanged\` to \`true\` means the cap
  (\`sources.prcare.settings.maxAttemptsPerHead\`) was reached and it is the
  user's turn. Held tasks, blocked PRs and reviewer tasks are never due.

### \`if\`: a CEL condition

CEL (Common Expression Language) that must return a boolean. Optional
chaining is on: \`facts["version-endpoint"].?next.orValue(null)\`. Use
\`"key" in map\` before reading a fact that may be missing. A condition that
throws is a no-op plus a warning in the audit log. Variables:

- \`event\`: the CloudEvent above.
- \`task\`: the event's task (\`null\` when the event has none). Absent fields
  are \`null\`, never missing:
${taskFields}
- \`facts.<source>\`: that source's current facts for the event's task (\`{}\`
  when none):
  - \`facts.github\`: ${githubFactNames()
    .map((name) => `\`${name}\``)
    .join(
      ", ",
    )}. \`state\` is \`"open"\` | \`"draft"\` | \`"merged"\` | \`"closed"\`; \`reviewDecision\` is lower-case (\`"approved"\`, \`"changes_requested"\`, \`"review_required"\`) or \`null\`; \`mergeable\` is \`"mergeable"\` | \`"conflicting"\` | \`"unknown"\`; \`failingChecks\` (sorted names) and \`failingRunIds\` (GitHub Actions runs, for \`gh run view <id> --log-failed\`) are lists (join them with \`.join(", ")\`); \`unresolvedThreadsUntouched\` counts unresolved review threads you have not commented in; \`blocked\` is \`true\` when the title or a body line matches \`sources.github.settings.blockerPatterns\` ("Blocked on", "Do not merge", "Draft until").
  - \`facts.prcare\`: ${prCareFactNames()
    .map((name) => `\`${name}\``)
    .join(
      ", ",
    )}. \`eligible\` (an open author PR on a started task, not held, not blocked), \`cap\` (the nudges allowed per head), \`ciFailing\` / \`conflicting\` / \`threadsUntouched\` (the problem holds now), and per kind \`<kind>Attempts\` (nudges on this head), \`<kind>NudgedAt\`, \`<kind>GaveUp\`.
  - \`facts["version-endpoint"]\`: \`stageId\` (the deploy environment the task waits
    at), \`satisfiedStageId\`, \`next\` (environment to enter next or \`null\`), \`land\`
    (deployed past the last environment), and for a task with a
    \`targetEnvironment\` in the pipeline \`targetReached\` (deployed there; read it
    as \`.?targetReached.orValue(false)\`). Use brackets: the id has a dash.
  - \`facts.jira\`: \`key\`, \`summary\`, \`status\`, \`statusCategory\` (\`"todo"\` |
    \`"in-progress"\` | \`"done"\` | \`"unknown"\`), \`priority\`, \`assignee\`, \`issueType\`,
    \`parentKey\`, \`parentSummary\`, \`labels\`, \`url\`, and the proposal facts
    \`reviewStatus\`, \`doneStatus\`, \`commentOnDone\`, \`proposeReview\`, \`proposeDone\`,
    \`doneTrigger\` (\`"merged"\` | \`"landed"\` | \`null\`).
  - \`facts.harbormaster\`: \`phase\`, \`type\`, \`stage\`, \`outcome\`, \`environment\` (the
    environment id), \`repository\`, \`branch\`, \`pipeline\` (the repository's environment
    ids), \`agent\` (\`"working"\` | \`"idle"\` | \`"your-move"\` | \`"error"\` |
    \`"stopped"\`), and \`facts.harbormaster["worktree.dirty"]\` (boolean; \`null\` unless
    the task is In progress with a git worktree; use brackets: the key has a dot).
  - \`facts.slack\`: \`permalink\`, \`channelId\`, \`threadTs\`, \`replyCount\`,
    \`latestReplyAt\`, \`latestReplyTs\`, \`latestReplyBy\`, \`latestReplyIsViewer\`
    (the reply is your own), \`latestReplyText\` (≤ 500 characters); reply fields
    are \`null\` before the first reply.
  - Addon sources appear under their own id.
- \`repo\`: the task's repository or \`null\`: \`repo.id\`,
  \`repo.deployment.environments\` (each \`id\`, \`label\`, \`hook\`, \`options\`).

The old names are rejected, not translated, once a file is loaded: \`task.state\`
(use \`task.phase\`), \`task.awaiting\` (use \`task.stage\` and \`task.environment\`),
\`repo.deployment.stages\` (use \`repo.deployment.environments\`), the phase names
\`working\` / \`awaiting\` (use \`in-progress\` / \`waiting\`), and the events
\`harbormaster.task.stateChanged\` / \`awaitingKindChanged\` / \`stageIdChanged\`.

**JS escape hatch:** \`if: js:./checks.mjs#isHotfix\` calls the exported
function \`isHotfix({ event, task, facts, repo })\` from \`checks.mjs\` in this
folder; it must return a boolean. \`action: js:./actions.mjs#fn\` receives the
same variables plus \`with\` and returns one built-in action
(\`{ action, with }\`), a list of them, or nothing.

### \`do\`: actions

Each entry is \`{ action, with }\`. Built-in actions: ${actions
    .map((name) => `\`${name}\``)
    .join(", ")}.

${actions.map(actionSection).join("\n")}

**Templates:** any \`with\` string may contain \`\${<CEL>}\`. A string that is
exactly \`'\${expr}'\` becomes the typed value; inside longer text it is
interpolated. Quote such strings in YAML: \`title: 'Review: \${event.data.title}'\`.

### Order and arbitration

Which automations run for an event: **General's for every event; a type's own
only for events about a task of that type**. Order: the task's type file first,
then \`general.yaml\`, each in file order. Per refresh tick **a task makes at most
one move: the first matching automation's \`move\` wins**; later moves are
\`superseded\`. Every matching \`inbox\`, \`createTask\` and \`message\` runs. A move that
is refused (illegal, a dirty worktree when landing) stays pending and is retried.
A move into the done stage lands the task like Done does (never forcing: a dirty
worktree or a live pane keeps it where it is).

## Validate after every edit

\`\`\`sh
harbormaster automations list                  # every file: loaded? problems with line numbers, last fired
harbormaster automations check                 # dry run of the current automations over recorded events
harbormaster automations check --task <id>     # … only one task's events
harbormaster automations check --replay <from> # … from an ISO time or YYYY-MM-DD
harbormaster events --automation <id>          # what an automation actually did (audit log)
\`\`\`

These talk to the running Harbormaster app. \`automations list\` must show no
problems for the files you touched. \`automations check\` executes nothing.

## Worked example

Send an approved PR's author task back to the agent with a nudge, and file
an inbox item when CI fails (a \`general.yaml\`):

\`\`\`yaml
${AUTOMATIONS_GUIDE_EXAMPLE_YAML}\`\`\`
`;
}

/** The managed `AGENTS.md` for the automations directory. */
export const AUTOMATIONS_GUIDE_MARKDOWN = buildGuide();

/** Every managed file in the automations dir, rewritten on every start. */
export const AUTOMATIONS_MANAGED_FILES: Readonly<Record<string, string>> = {
  [AUTOMATIONS_GUIDE_FILE]: AUTOMATIONS_GUIDE_MARKDOWN,
  [AUTOMATIONS_GUIDE_CLAUDE_FILE]: "@AGENTS.md\n",
};
