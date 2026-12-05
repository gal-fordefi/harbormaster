# PR Ops port: the Jira bridge

Port of PR Ops' `jira_bridge.py` (issue-key detection, cached issue
status, approval-gated `propose_jira_updates`) onto Harbormaster's
automations engine. Only the Jira Cloud REST path is ported; PR Ops'
Atlassian-MCP-through-a-headless-agent path is a follow-up.

## What it does

- **Issue on the task.** Every task whose PR title, branch or title names a
  Jira key gets that issue's facts from the built-in `jira` source, and a
  small `HM-12 · In Review` chip on its board card and workspace header.
  Clicking the chip opens the issue in the browser.
- **Proposals, never silent writes.** When the task's PR opens (or leaves
  draft), Harbormaster proposes moving the issue to the review status; when
  the PR merges (repository without a deploy pipeline) or the task lands
  after its deploys, it proposes the done status plus a comment with the PR
  link. A proposal is an inbox item "Jira: move HM-12 to In Review?" with
  **Apply** and **Dismiss**. Nothing is written to Jira until Apply is
  pressed. No proposal is made when the issue already is in that status or
  in a later status category (any done status counts as done).
- **Results are visible.** Every Apply is an audit-log action (`jiraApply`,
  outcome `applied` / `skipped` / `failed`, the detail of what was moved
  and commented). A failed Apply leaves the item open and the inbox shows
  why (missing transition, rejected credentials, rate limit, ...).

## Setup

1. Create an Atlassian API token (id.atlassian.com → Security → API tokens).
2. Store it in the macOS keychain (never in config):

   ```sh
   security add-generic-password -s harbormaster-jira -a you@company.com -w
   ```

   (or export `HARBORMASTER_JIRA_EMAIL` and `HARBORMASTER_JIRA_TOKEN` in
   the app's environment; the environment wins over the keychain).
3. Configure the source in `~/.harbormaster/config.json` (the Settings
   page's GitHub & sources section also draws a form from the source's
   settings schema):

   ```json
   "sources": {
     "jira": {
       "settings": {
         "siteUrl": "https://company.atlassian.net",
         "email": "you@company.com",
         "projectKeys": ["SEC", "INFRA"],
         "reviewStatus": "In Review",
         "doneStatus": "Done",
         "commentOnDone": true
       }
     }
   }
   ```

   | Setting | Default | Meaning |
   |---|---|---|
   | `siteUrl` | none | Jira Cloud site; without it the source is idle and silent. |
   | `email` | `HARBORMASTER_JIRA_EMAIL` | Account the token belongs to (also the keychain account). |
   | `projectKeys` | `[]` | Only these projects' keys are detected; empty = any `[A-Z][A-Z0-9]+-\d+`. Setting it avoids false hits such as `UTF-8` and makes branch matching case-insensitive (`gal/in-2589-fix`). |
   | `pollIntervalMs` | `300000` | Minimum time between Jira reads (≥ 60000). |
   | `reviewStatus` | `In Review` | Proposed when the PR is ready for review; `""` = never. |
   | `doneStatus` | `Done` | Proposed when the work lands; `""` = never. |
   | `commentOnDone` | `true` | The done proposal's Apply also posts "PR merged, 1 Dec. [org/repo#7](…) merged — Title." |

4. Automations must be on (the `jira` source runs in the automations tick).
   New installs get the two proposal automations in
   `automations/types/development.yaml`. **Existing installs** keep their
   edited type file (shipped files are never overwritten): copy
   `jira-propose-review` and `jira-propose-done` from the built-in addon's
   suggested automations (Automations page) into `types/development.yaml`,
   or delete the file and use "Restore defaults".

## Decisions

| # | Decision |
|---|---|
| J1 | **Layering.** `access/jira-rest-access.ts` is the only Jira I/O (REST v3, basic auth, 15 s timeout, one in-place wait for a `Retry-After` ≤ 5 s, else `JiraRateLimitError`; 401/403 → `JiraAuthError` and the cached keychain token is dropped). The token never appears in config, errors or logs. Pure rules live in `engines/jira.ts`; the source in `engines/sources/jira-source.ts`; the apply flow and the `Task.jira` sync in `manager/jira-runtime.ts`. `core-manager.ts` only wires them (constructor, one line in `refresh()`, one branch in `resolveInboxItem`). |
| J2 | **Key detection** follows PR Ops' `extract_jira_keys`: a key leading the PR title (`[SEC-16] …`, `SEC-82: …`), then branch keys (case-insensitive only with configured project keys), then the PR title's other keys; Harbormaster adds the task title last. The PR title comes from the refresh tick's PR observation; while it is not observed the task keeps the key it resolved to before (cursor), so the chip never flickers. |
| J3 | **Proposal facts in the source, not in CEL.** The source computes `proposeReview` / `proposeDone` / `doneTrigger` per task (PR Ops' `propose_jira_updates`: author PR only; review when open and not draft; done when merged without a deploy pipeline, or landed = Done/completed after deploys; skipped when the issue is at or past the target). The shipped automations fire on `jira.issue.appeared` or the fact turning true, so each lifecycle moment proposes exactly once, and the configured statuses never need to be repeated in YAML. Between polls the cached issue facts are reused and only the proposal facts are recomputed, so a PR that opens proposes on the next tick, not the next poll. |
| J4 | **`jiraApply` is an inbox button action**, end to end: `InboxButton.action`, the automations schema's button enum, `resolveInboxItem` (→ `JiraRuntime.apply`), `ResolveInboxItemResult.jira`, and the inbox toast. Apply re-reads the issue first: at or past the target it only comments (or reports "already …"). It picks the transition by target status name, then transition name. After an Apply the next tick re-reads Jira (in-memory poll request), so the chip follows. |
| J5 | **The proposal automations are not mover automations**: they never move a task and do nothing without `siteUrl`, so they ship in every variant (including legacy `movers: []` configs). |
| J6 | **Chip path = PR badge path.** `refresh()` copies the source's facts onto `Task.jira` (`key`, `summary`, `status`, `statusCategory`, `url`), so the renderer gets it with the task like `task.pr`. `shell:openExternal` additionally allows the configured `siteUrl` host (https, default port only). |

## Facts and events

`jira.issue.*` (subject `task/<id>`): `key`, `summary`, `status`,
`statusCategory` (`todo` / `in-progress` / `done` / `unknown`), `priority`,
`assignee`, `issueType`, `parentKey`, `parentSummary` (epic), `labels`,
`url`, plus `reviewStatus`, `doneStatus`, `commentOnDone`, `proposeReview`,
`proposeDone`, `doneTrigger`. Snapshot diffs give `jira.issue.appeared`,
`.statusChanged`, `.proposeReviewChanged`, … as for every source.

## Jira page

The sidebar **Jira** row (or **⌘⇧J** / **Ctrl+Shift+J**) opens a table of
open work:

- **Assigned to me:** JQL
  `assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`
  (max 100 issues).
- **Linked from tasks:** every Jira key on a non-done Harbormaster task from
  `Task.jira` and the `jira` source facts, fetched with `key in (…) ORDER BY
  updated DESC` when needed.

Rows show key (opens the issue through the configured site allowlist),
summary, status, type, priority, parent, linked Harbormaster task(s), linked
PR(s), and updated time. Filter by text and by source (all / assigned / from
tasks). **Refresh** bypasses core's in-memory cache (default TTL **3 minutes**).
When `siteUrl` or credentials are missing, the page shows setup steps (keychain
service `harbormaster-jira`, Settings) instead of a stack trace.

`harbormaster jira list [--json] [--refresh]` uses the same command API.

## Limitations and follow-ups

- Atlassian MCP path (PR Ops' headless `cursor-agent` sync/apply) is not ported.
- No editable status/comment in the inbox before Apply (PR Ops' Jira Updates
  editor); edit the automation's `with` instead.
- PR Ops' "remaining PRs" list in the progress comment, ticket creation for
  PRs without a key, the old grouped-by-ticket chrome from PR Ops' Jira tab,
  and PR-body key detection are not ported (the Harbormaster Jira page is a
  flat sorted table).
- Facts refresh only while automations are on; a proposal for an open PR is
  not withdrawn when the PR later merges (dismiss it).
- A user addon whose source id is `jira` is now shadowed by the built-in
  source (the addon is skipped with a warning).
- Issues are read one request per task key (≤ 4 in flight), not batched by JQL.
