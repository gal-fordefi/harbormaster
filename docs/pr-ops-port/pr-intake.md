# PR intake (PR Ops port)

Harbormaster mirrors PR Ops’ **Mine** and **Reviews** lists by turning open GitHub
pull requests into board tasks bound to those PRs, so the usual GitHub facts, PR
care, Jira proposals, and deploy tracking apply.

## Settings

| Key | Default | Effect |
|-----|---------|--------|
| `sources.github.settings.watchAuthoredPrs` | `true` | Search `is:pr is:open author:@me` and emit `github.authoredPr.*` |
| `sources.github.settings.watchReviewRequests` | `false` | Unchanged; must be enabled for review intake |

Searches share `sources.github.settings.searchIntervalMs` (default 5 minutes).

## Automations (shipped in `general.yaml`)

| Id | On | Creates |
|----|-----|---------|
| `authored-pr-intake` | `github.authoredPr.appeared` | Development task, `role: author`, no agent |
| `review-request-intake` | `github.reviewRequest.appeared` | Review task, `role: reviewer`, no agent |

**Inbox:** the old `review-requested-inbox` automation is **not** shipped anymore.
Review requests become tasks directly so you do not get a duplicate inbox item for
the same PR. Re-enable an inbox flow by copying that pattern into `general.yaml`
if you prefer confirm-first.

## Board placement

| Source | Stage | Worktree |
|--------|-------|----------|
| Authored, draft | In progress | None until you **Start** (backlog-style) |
| Authored, open | In review | None until you **Start** |
| Review request | Reviewing | Detached PR-head checkout (`start: true`) |

Authored tasks record the PR head branch and get full GitHub refresh (CI, review
state) without a worktree. That avoids failing when the branch is already checked
out in another worktree; **Start** then runs the normal PR-bound provisioning.

Review intake uses a **reviewer** detached checkout, which does not take the
author’s branch.

## Dedupe

`createTask` refuses a second non-done task for the same `repositoryId` + PR
number (manual tasks, restarts, and repeated events). Automations report
`already tracked` when the task already exists.

## Repositories not under `codeRoot`

If `event.data.repository` has no local checkout, intake **skips** that PR (one
audit log line per repository per refresh). Cloning via `cloneUrl` is not attempted
automatically; clone under your code root or register the folder first.

## Lifecycle

Merged/closed PRs and withdrawn review requests still flow through the existing
`reviewer-pr-closed`, `pr-merged-enter-deploy`, and related automations on
intake-created tasks like any other PR-bound task.