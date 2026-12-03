# Sign & Push gate (ported from PR Ops)

PR Ops let agents stage work but never commit it: the user signed each commit
(1Password / YubiKey) and pushed from its UI. Harbormaster now offers the same
gate as a setting.

## Behavior

- **`commitPolicy`**: `agent` (default, unchanged behavior) or `human-signs`.
  Set it globally under Settings → Agents → "Who commits task work"
  (`launch.commitPolicy` in `config.json`), or per repository with
  `repositories.<id>.commitPolicy`; the repository value wins.
- Under `human-signs`, the kickoff contract of repository-backed author tasks
  (new work and pull-request author tasks) tells the agent to stage with
  `git add`, never commit, push or open a pull request, and record the proposed
  message with the `propose_commit` tool (MCP and CLI, in the shared tool
  catalog). Reviewer tasks, chat tasks and in-place tasks are unaffected.
- `propose_commit` refuses unless the calling task is under `human-signs`, has
  a worktree and branch, and has something staged. It writes the message to
  `<stateDir>/commit-proposals/<taskId>.txt` (outside the worktree) and adds a
  Priority inbox item "Ready to sign & push: <task title>" with repository,
  branch, pull request, staged diffstat and message. A newer proposal from the
  same task supersedes the older item.
- Buttons: **Sign & push**, **Edit message & sign**, **Open task**, **Dismiss**.

## Decisions

- **Core never commits.** The `signAndPush` button action returns a plan
  (`cwd`, `command`) and leaves the item open. The renderer opens or reuses a
  "Sign & push" terminal pane in the task's workspace and types
  `git commit -F <file> && git push -u origin <branch>` into the user's
  interactive shell, so the signing prompt (1Password, YubiKey touch, pinentry)
  appears the way it does in any terminal. Nothing is committed without the
  click.
- **The command never lives in persisted state.** Panel params are saved in
  the layout; the command goes through an in-memory mailbox delivered once
  the shell prints its first output, so restoring a layout cannot re-run it.
- **Message editing**: "Edit message & sign" runs `git commit -e -F <file>`,
  which opens the user's git editor in the pane, pre-filled. An editable text
  field in the inbox was not added: persisted inbox items have no input
  controls, and the git editor is what the user already signs from.
- **No duplicated PR code.** A refresh-tick sweep detects the push (HEAD moved
  past the proposal's HEAD and `refs/remotes/origin/<branch>` equals HEAD),
  resolves the item as `pushed`, removes the message file and moves the task
  into its type's `review`-behavior stage with `enter`, so the review stage's
  existing onEnter opens or reuses the draft pull request.
- **Retry after a failed push**: if the commit exists but was not pushed, the
  button returns a push-only plan; if nothing is staged any more it refuses.
- **State**: the proposal lives in the inbox item's button data; no new state
  file.

## Limitations / follow-ups

- The item resolves on the next refresh tick (about 30 s) after the push; a
  manual refresh is faster.
- The diffstat is a snapshot taken at proposal time.
- The item renders with the generic rule glyph; a dedicated glyph could follow.
- Typing into the shell assumes a usable interactive prompt; an unusual shell
  rc that swallows early input could drop the line (re-click to retry).
