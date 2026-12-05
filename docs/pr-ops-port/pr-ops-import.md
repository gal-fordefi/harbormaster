# PR Ops one-time import

Decision record for importing unfinished PR Ops **tasks** and **open
escalations** into Harbormaster (replaces reading `~/.cursor/pr-ops/state.json`
by hand). Automatic GitHub PR intake (`my_prs` / `review_queue`) is a
separate feature.

## Behavior

| Source | Harbormaster |
|---|---|
| PR Ops task not in `completed`, `pr_opened`, `archived`, `failed` | Backlog task (never auto-starts an agent); title, prompt+context, repo, PR binding (`author`), Jira chip data when present |
| PR Ops `worktree` path still on disk and safe to adopt | External worktree binding (same rules as Import…, docs/import.md I9) |
| Otherwise | Parked task with no binding |
| Escalation not in `dismissed_escalations` | Priority inbox item, `dedupeKey` `pr-ops/escalation/<id>`, linked to a task when the PR matches |
| Re-run | Skips PR Ops ids already recorded (`Task.imported.prOpsTaskId` or ledger) |

Undo reuses `undoImport(batchId)`: untouched imported tasks are removed;
touched tasks are kept. Escalation inbox rows from the same batch are
resolved. Summary inbox item matches the session-import pattern (Show on
board / Undo import).

## Commands

```bash
# Preview against default PR_OPS_HOME/state.json
harbormaster import-pr-ops --dry-run

# Import (via the app's socket)
harbormaster import-pr-ops [--state ~/.cursor/pr-ops/state.json] [--json]

# Undo (same as session import undo)
harbormaster import undo <batchId>
```

Headless / tests: `createCore({ stateDir, prOps: { statePath } })` then
`commands.importPrOps({ dryRun?: boolean })`.

## Architecture

```
CLI import-pr-ops → op import_pr_ops → CoreCommands.importPrOps
  manager/pr-ops-import-runtime.ts
  engines/pr-ops-import.ts (map + plan)
  access/import-pr-ops-state-access.ts (read state.json)
  access/json-pr-ops-import-access.ts (ledger under <stateDir>/pr-ops-import.json)
```

## Limitations

- Does not import `my_prs`, `review_queue`, deploys, or Jira/Slack outboxes.
- PR head branch needs `gh` when available; otherwise branch may be filled at Start.
- Repository must be known or registrable via the adopted worktree's main checkout.