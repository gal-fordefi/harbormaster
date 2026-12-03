# PR Ops port: reviewer suggestions and review-request filtering

Ported from PR Ops (`workers.py` `pick_reviewer_for_pr`, `pr_ops.py`'s
review-queue `review_filter`, the `/review-full` prompt). Three features:

1. **Suggest reviewers.** When your task's PR is open, not a draft, and nobody
   is asked to review it yet, one inbox item, "Request review for
   <task>?", lists the top 3 people who know the changed files, each with a
   reason, a **Request @login** button each, and **Dismiss**. Nothing is
   requested on GitHub until you click; the click shows "Requested review
   from @login".
2. **Filter incoming review requests.** The github source's `reviewRequest`
   facts (opt-in, `watchReviewRequests`) drop drafts, PRs you already
   reviewed at their head, PRs idle for over 7 days, and team asks another
   human already handled, and say how you were asked.
3. **Multi-lens review prompt.** A launched reviewer task's prompt ends with
   instructions to review through three lenses (security, functionality,
   coding standards) and verify the description's claims independently.

## Configure

All under Settings → GitHub (`sources.github.settings` in `config.json`),
except the last:

| Setting | Default | Effect |
| --- | --- | --- |
| `reviewRequestsSkipDrafts` | `true` | Ignore review requests on drafts. |
| `reviewRequestsSkipReviewed` | `true` | Ignore PRs you reviewed at their current head. |
| `reviewRequestsSkipTeamOnly` | `false` | Keep only direct asks (not team / CODEOWNERS ones). |
| `reviewRequestsSkipTeamWhenReviewed` | `true` | Ignore a team ask once another human approved it or reviewed its head. |
| `reviewRequestsMaxAgeDays` | `7` | Ignore PRs with no activity for longer; `0` keeps all. |
| `reviewerExclude` | `""` | Logins never suggested (comma-separated). |
| `reviewerBots` | `""` | Extra bot logins (added to dependabot, renovate, github-actions, copilot, claude and any `[bot]` login). |
| `reviewerFallback` | `""` | Suggested only when history names nobody. |
| `launch.multiLensReview` | `true` | Add the multi-lens instructions to reviewer launches. |

The suggestion is the shipped `suggest-reviewers` automation in
`automations/types/development.yaml`. Turn it off there like any automation,
or change `limit` (1–5). **Existing installs don't get it automatically**:
shipped automation files are written only when missing, never overwritten.
To add it, paste this into `types/development.yaml`'s `automations:`:

```yaml
  - id: suggest-reviewers
    label: Suggest reviewers
    on: github.pr.*
    if: >-
      task.pr != null && task.pr.role == "author" &&
      "state" in facts.github && facts.github.state == "open" &&
      facts.github.?reviewersRequested.orValue(true) == false
    do:
      - action: suggestReviewers
        with: { limit: 3 }
```

## Ranking

`engines/reviewer-ranking.ts`, pure. Each login ranks once, at its strongest
signal (lower tier wins, then the higher score, then the login):

1. Already engaged on this PR (changes requested or review comments, newest
   first; then conversation commenters).
2. Approved your merged PRs touching the same files.
3. ... the same 2-level directories (`src/engines`).
4. ... the same top-level directories.
5. Recent owners of the files or directories across the repository: the
   author of each merged PR weighs ×2, approvers ×1; 4 per exact file, 2 per
   sub-directory, 1 per top directory.
6. CODEOWNERS for the changed files (new: PR Ops only used CODEOWNERS when
   filtering requests).
7. Approved your merged PRs anywhere in the repository.
8. The configured fallback, only when nothing else ranks.

The author, bots and excluded logins are never candidates. Reasons are
short sentences such as "approved 2 of your recent PRs touching
`engines/rank.ts` (#21, #20)".

History comes from `access/github-reviewer-access.ts` through bounded
`gh api graphql` reads, memoized (PR details 60 s, history and CODEOWNERS
30 min): your 25 latest merged PRs, the repository's 30 latest, and the
merged PRs behind the 10 latest default-branch commits for each of the 4
busiest changed paths. That is five GraphQL calls per suggestion,
and at most one suggestion per PR.

## Decisions

- **A new automation action, not a separate runtime.** The trigger is
  pure state ("open author PR, nobody asked"), which the automations design
  already handles: a fact (`reviewersRequested`), a shipped automation, and an
  action (`suggestReviewers`). Users can see, disable and retune it on the
  Automations page like any other. The action needs I/O and ranking, so it
  hands off to `manager/reviewers-runtime.ts` (a small Manager-side workflow
  that `core-manager.ts` only wires) instead of adding them to the plain
  `inbox` action.
- **`reviewersRequested` = requested reviewers or a human review.** The
  existing `reviewSubmitted` also counts bot reviews (Copilot, linters), so the
  PR status gained `humanReviewSubmitted` (not the author, not a bot). An older
  status without it falls back to `reviewSubmitted`.
- **The action checks GitHub again before suggesting.** It re-reads requested
  reviewers and reviews (the refresh's view can be a tick old), and skips a
  draft or closed PR, any requested user or team, or a human review.
- **One suggestion per PR, and Dismiss is final.** Any inbox item for the task
  with a `requestReviewers` button for that PR number, open or resolved, stops
  another one. This check runs before any GitHub call. A new PR on the same
  task gets its own suggestion.
- **Failures are skips, never warnings.** A failed lookup is an audit
  `skipped` entry. Partial history still ranks, and only all lookups failing
  skips. This keeps e2e runs, whose fake `gh` answers nothing useful, free of
  refresh warnings.
- **The only write is the click.** `requestReviewers` (REST
  `POST …/requested_reviewers`) is reached only from the inbox button.
  Logins, team slugs and the PR number are validated before `gh` runs.
- **Filter in the source, not in the `review-requested-inbox` condition.**
  CEL conditions can't read source settings, and shipped automation files are
  never overwritten. A filter in the condition would therefore ignore the
  settings and never reach existing installs. Filtered requests are left out
  of the snapshot entirely. A request that stops being filtered (a draft
  marked ready, new activity on a stale PR) then *appears*, and the existing
  automation fires as for a new one.
- **No `ageHours` fact.** A value that changes over time would differ on every
  tick and emit an event each time. `createdAt` (and `updatedAt`, which the
  max-age filter uses) is a fact, so a condition can compare it with
  `event.time`.
- **"Direct" follows GitHub's `asCodeOwner`.** `requestedDirectly` means you
  are requested as a user and not because CODEOWNERS names you, which is more
  precise than PR Ops' "≤ 2 requested reviewers" heuristic.
  `requestedAsCodeOwner` and `teamSlugs` (the requested teams) are facts too.
- **The multi-lens prompt is condensed and harness-neutral.** The
  `/review-full` source is a user-local Cursor skill, not part of the PR Ops
  repository. The port keeps its structure: gather requirements, questions
  and claims; three separate lenses; independent verification with Met / Not
  met / Cannot verify; a report with a verdict rule. It drops the Slack
  posting, model picks and file paths. It posts on the PR only when the
  prompt asks.

## Limitations and follow-ups

- Existing installs must add `suggest-reviewers` by hand (above).
- `teamSlugs` lists the requested teams, not necessarily teams you belong to.
  The search (`review-requested:@me`) already limits results to asks that
  reach you.
- The review-request search runs against github.com only, like the existing
  search. Suggestions and requests themselves pass `--hostname` for GHE
  repositories.
- History is limited to the first 100 files per PR and recent windows (25/30
  PRs, 10 commits per path). A rarely touched file can therefore have no
  history owner; CODEOWNERS and the fallback cover that.
- The multi-lens instructions ride on the kickoff contract, which only
  `launchTask` builds (a task, the CLI or MCP launching a reviewer task). A
  review task made from the inbox's "Create review task" button
  (`createTask` with `role: reviewer`) starts from its own prompt and does
  not get them yet. Adding them there means giving that path the kickoff.
- The suggestion offers single users. Team requests are supported by the
  `requestReviewers` button (`with.teams`) but not suggested yet.
