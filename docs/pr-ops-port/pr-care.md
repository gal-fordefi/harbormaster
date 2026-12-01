# PR care (ported from PR Ops)

PR Ops ran a loop over open PRs. For each PR it nudged the authoring agent
when CI failed, when the branch conflicted with its base, or when reviewers
left threads nobody had answered. It kept guardrails around that: a hold
flag, "blocked" PRs left alone, and a cap on attempts per head commit.
This record explains how that loop maps onto Harbormaster's automations.
No PR Ops code was copied; the logic was re-expressed in TypeScript.

## What the user sees

Development tasks with their own PR (`task.pr.role == "author"`) in
In progress or a waiting stage get these nudges:

| Situation | What happens |
| --- | --- |
| Checks fail on the PR's head | The agent gets a message. It names the failing checks and Actions run ids and tells the agent to read `gh run view <id> --log-failed`, fix the cause, run the checks, and commit/push per its task's instructions (or stop and explain if the failure is infrastructure or a flake). A task in a waiting stage other than Deploying also moves back to In progress. |
| The PR conflicts with its base | The agent is told to merge the base branch (or rebase if its instructions say so), resolve the conflicts, run the checks and push. If the two sides' intents genuinely clash, it aborts and asks the user. |
| More unanswered review threads | Fires when a reviewer opens unresolved threads the user has not commented in. The agent addresses them and replies on each one. It must leave alone every thread the user already replied to, and must never resolve a human reviewer's thread. |
| Still failing / conflicting / unanswered after the cap | An inbox item, for example "CI still failing on <task> after 2 attempts", with Open task and Dismiss buttons. PR care stops nudging about that problem on that commit. |

Nothing happens for:

- a held task (the header's **Hold** toggle, or `harbormaster hold <task>`);
- a PR whose title or body has a blocker line ("Blocked on …", "Do not merge", "Draft until …");
- a merged or closed PR, a reviewer task, or a task in Backlog or Done.

## Design

Each piece sits in the layer its kind of work belongs to:

| Piece | Layer | File |
| --- | --- | --- |
| `mergeable`, `failingChecks` / `failingRunIds`, `body`, `unresolvedThreadsUntouched` | Access (GitHub GraphQL) | `access/github-pr-access.ts` |
| `github.pr` facts: the above plus `blocked` | Engine (github source) | `engines/sources/github-source.ts` |
| Edges, attempt caps, retries, gave-up | Engine, pure | `engines/pr-care.ts` |
| `prcare` source: steps the engine per task, persists state | Engine (built-in source) | `engines/sources/pr-care-source.ts` |
| Hold flag | Contract + Manager | `Task.hold`, `CoreCommands.setTaskHold`, `manager/pr-care-runtime.ts` |
| What to do | Shipped automations | `engines/automations/default-files.ts` (Development type) |

1. **The checks are GitHub facts.** The head commit's check contexts are
   read in the same batched GraphQL query as everything else:
   - For each check name, only its newest run counts, so a passing re-run
     clears an older failure.
   - A run counts as failing on PR Ops' fail states: failure, error, timed
     out, action required, startup failure, cancelled. A cancelled
     `${{ … }}` matrix placeholder does not count.
   - Run ids come from the Actions URLs.

   Counting the unanswered threads needs per-comment authorship, which is
   too costly for every PR on every tick. It is a follow-up query that only
   runs for open PRs with unresolved threads. The result is memoized until
   the head, the unresolved count or the latest activity changes. If that
   query fails, the fact is left out.

2. **The caps live in a built-in source.** The `prcare` source keeps its
   counts in its own cursor. It runs after `github` and `harbormaster`
   (in `builtinSources` order) and reads their facts from this tick through
   the new `SourceContext.factsOf`, so it does no I/O of its own.

   The rule is PR Ops' `max_fix_attempts_per_sha`: at most
   `maxAttemptsPerHead` nudges per (task, head commit, kind). After that
   comes one "gave up" signal, and a new head commit starts the counts
   again.

   A nudge is due when:
   - the problem starts (an edge), or more untouched threads appear; or
   - as a **retry**: the agent was seen working since the last nudge, is
     now idle (or stopped, or waiting on you), the problem is still there
     on the same head, and `retryAfterMinutes` has passed.

   Requiring the agent to have worked means an unapproved or unanswered
   nudge never piles up more.

   On a task's first sight, the source only records a baseline. A new
   subject emits only `appeared`, so an existing problem is nudged one tick
   later, as a field change.

3. **The automations trigger on timestamps.** They fire on
   `prcare.pr.<kind>NudgedAtChanged` with `event.data.to != null`, not on a
   count, because a count can come back to the same value on a new head and
   then emit no event. The inbox items fire on
   `prcare.pr.<kind>GaveUpChanged` to `true`.

   Every message automation's condition also checks the hold flag and
   `blocked`, so editing the files can loosen the policy without touching
   code.

4. **No ping-pong between stages.** "Review requested" and "PR approved"
   now also require `facts.prcare.?ciFailing.orValue(false) != true`.
   Otherwise the CI move back to In progress and those moves forward would
   swap the task's stage on every tick.

5. **Priority between problems follows PR Ops.** A conflicting PR gets no
   CI nudge, because GitHub runs no checks on it. Threads and CI can both
   fire on the same tick; there is at most one message per kind.

6. **Hold is a task field.** It is `Task.hold` (absent when off), set with
   `setTaskHold`. It appears as `task.hold` in automations, as the
   `task_hold` op, as `harbormaster hold <task> [--off]`, and as the Hold
   toggle in the workspace header. The toggle shows on started tasks with
   their own PR, or on any task already held.

## Messages, approval, and an agent that is not running

A `message` action is a non-task send, so it always takes the **approval
route** (task-messaging decision 2). Every PR care nudge shows up as a
Priority approval in the inbox, and the user can edit, approve or reject
it. This was kept on purpose: PR care asks agents to push code, and an
unattended direct route would be a policy change to make on its own.

Once approved, delivery follows task-messaging decision 5:

- **Running, or waiting on you:** the message is delivered (as `followUp`;
  the approval card can switch it to steer).
- **Not running or interrupted:** the message waits and the app's
  background launcher **wakes** the session without opening a pane,
  respecting `maxConcurrent`.
- **Done, Backlog, no workspace binding, or a harness that cannot
  receive:** the send is refused. The action is recorded as failed in the
  audit log, and the refresh shows a warning.

Because a retry requires the agent to have worked since the last nudge, a
nudge waiting for approval holds back further nudges on that problem.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `sources.prcare.settings.maxAttemptsPerHead` | `2` | Nudges per problem per head commit before the inbox item (`0`: straight to the inbox). |
| `sources.prcare.settings.retryAfterMinutes` | `10` | Minimum wait between nudges on the same head. |
| `sources.prcare.enabled` | `true` | Turns PR care off entirely. |
| `sources.github.settings.blockerPatterns` | PR Ops' three | Case-insensitive regular expressions matched against the title and each body line. A pattern that is not valid regex is matched as plain text. |

- The two `prcare` settings appear on the Settings page automatically,
  since built-in sources get a form generated from their schema.
- `blockerPatterns` is a list, which the Settings page has no control for,
  so it is set in `config.json` only.
- No secrets are involved: all GitHub access goes through the user's `gh`.

The automations themselves (texts, conditions, the move back to In
progress) are ordinary entries in `automations/types/development.yaml`.
Their ids start with `pr-care-`.

## Limitations

- **Existing installs don't get these automations.** Shipped files are
  written only when missing and never overwritten. An existing install
  needs Restore defaults on the Development type, or the entries copied
  in. Until then, the facts and the `prcare` source run but nothing acts
  on them. A legacy `movers: []` config ("no automatic behaviour") gets
  none of them either.
- **Approval is the only route.** There is no opt-in direct (unapproved)
  route for automation messages yet.
- **Not ported:** PR Ops' `max_review_cycles_per_pr` (a cap across heads)
  and its per-PR comment ledger.
- **Fetch limits:**
  - 100 review threads, and the first 50 comments of each thread. In a
    longer thread, a reply from the user after comment 50 is missed.
  - 100 check contexts on the head commit.
- **Untouched-threads gaps:** `unresolvedThreadsUntouched` is absent when
  its follow-up query fails, and then the threads kind stays inactive.
  Threads opened by bots count like any reviewer's.
- **Hold vs moves:** Hold stops PR care only. Other automations, such as
  the review and merge moves, still apply to a held task.
