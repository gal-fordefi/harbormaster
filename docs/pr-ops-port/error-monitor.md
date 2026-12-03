# Error monitor (ported from PR Ops)

PR Ops watches its own logs (`error_monitor.py`): it tails its log files and
its audit log, fingerprints errors, drops transient noise, and turns a
recurring error into an incident that an agent can investigate and fix.
Harbormaster now does the same for itself, built from its existing parts
(a source, an automation, the inbox) instead of a separate loop.

## What the user sees

When the same error recurs in Harbormaster's own log (`main.log`) or in the
automations audit log (failed actions, warnings), one item lands in the
inbox's **Other** tab (not priority):

> Harbormaster error: `<summary>` (x`<count>`)

with three buttons:

- **Investigate** starts a task with a diagnostic prompt (the error, its
  latest sample marked as untrusted, where the logs are, and what to do:
  find the root cause, then either a minimal fix with a regression test and a
  draft PR, or a report). The task is a development task in the
  Harbormaster repository when one is registered, else a chat.
- **Snooze**: the usual inbox snooze.
- **Dismiss**: that error (by fingerprint) never reaches the inbox again.

## Configuration

`config.json`, `sources.errors` (the Settings page shows these as a form,
except `ignorePatterns`, which is file-only):

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Turn the monitor off. |
| `settings.minOccurrences` | `3` | Occurrences within the window before an error is reported. |
| `settings.windowMinutes` | `60` | The counting window. |
| `settings.ignorePatterns` | `[]` | Case-insensitive regexes (an invalid one matches literally). |
| `settings.repository` | auto | Repository id Investigate opens in. |

The inbox item itself is the shipped `harbormaster-error-inbox` automation
in `general.yaml`; edit or delete it there.

## How it is built

| Layer | Piece | Role |
| --- | --- | --- |
| Access | `access/local-error-signal-access.ts` | Reads what was appended to `main.log` (and its rotated `main.N.log` siblings) and to `events/*.jsonl` since a cursor. |
| Engine | `engines/error-signals.ts` | Pure: parse log errors and audit failures, normalize, fingerprint, filter noise, fold into groups with a window. |
| Engine | `engines/inbox-dedupe.ts` | Pure: whether an inbox item with the same `dedupeKey` holds a new one back. |
| Engine | `engines/sources/errors-source.ts` | The `errors` source: one `errors/<fingerprint>` subject per alerting group. |
| Manager | `core-manager.ts` (inbox executor) | Applies the dedupe hold; stores `dedupeKey` on the item. |
| Client | `packages/app/src/main/index.ts` | Passes the app log path to `createCore` (`appLogFile`). |

### Decisions

- **A source, not a loop.** PR Ops runs a dedicated thread with its own
  state file. Here the rules engine already polls sources, persists their
  cursors, diffs snapshots into events and runs automations, so the monitor
  is a built-in source (`errors`, every 60 s) and the reaction is a default
  automation the user can edit. Rules still evaluate only in the app.
- **Incremental reads with byte cursors.** The cursor holds `{file, inode,
  offset}` for the log and `{file, offset}` for the audit day file. The
  first read takes only the last 256 KiB (no flood of history). Only
  complete lines are consumed. Rotation (the app renames `main.log` to
  `main.1.log` at 5 MB) is detected by inode: the rest of the old file is
  read from whichever sibling now has that inode, then any newer siblings,
  then the new `main.log`. A file smaller than the offset with the same inode
  was truncated and is read from the start.
- **Log parsing follows our formatter.** An `ERROR`/`FATAL` line, or any
  line mentioning `uncaughtException`/`unhandledRejection`, starts a record;
  untimestamped lines below it are its stack. log-dedupe's
  `… repeated N times in 60s: <first line>` counts as N more occurrences of
  the same error. Its 200-character cut is reproduced in the key, so the two
  always fingerprint the same.
- **Fingerprint** = sha256 of origin plus normalized text (lower-cased;
  timestamps, UUIDs, hex ids, file paths and numbers masked), 12 hex chars. The
  user's home shows as `~` in summaries.
- **Noise**: the connectivity classifier the rest of core uses (network,
  transient), plus PR Ops' auth/rate-limit/fetch patterns, plus the user's
  `ignorePatterns`.
- **No feedback loop**: audit entries caused by `errors.*` events (this
  automation's own actions) are never treated as errors, matching PR Ops'
  `_is_self_monitor_record`.
- **Hysteresis**: a group starts alerting at `minOccurrences` within the
  window and keeps alerting until its window is empty, so it does not flap
  around the threshold. Groups are kept for 7 days (at most 100), so a
  re-alert shows the running total.
- **Dismiss persists through the inbox.** Inbox actions gained an optional
  `dedupeKey`. A new item is skipped (audited as `skipped`, reason
  `already in inbox` or `dismissed`) while an item with the same key is open
  or snoozed, or was resolved with Dismiss. Resolving it any other way
  (Investigate) lets the error file again the next time it crosses the
  threshold. Inbox items are never pruned, so this needs no extra state.
  The key is generic: any automation can use it.

## Not ported (follow-ups)

- **Auto-investigation.** PR Ops can start an investigation agent on its own,
  with hourly caps and locks. Here a person presses Investigate. An
  automation could do it (`createTask` on `errors.error.appeared`), but a
  rate limit is needed first.
- **Reopen and clear.** PR Ops can reopen a dismissed incident. Here a
  dismissal is permanent unless the inbox item is deleted from the state.
- **Client error reporting and "report a UI bug"** (`record_client_error`,
  `report_ui_bug`). Renderer errors reach `main.log` already; there is no
  explicit report button.
- **Single crashes.** A one-off `uncaughtException` still needs to reach
  `minOccurrences` (PR Ops treats tracebacks the same way).
- **Existing installs.** Default automations are written only when
  `general.yaml` is missing, so existing users must add the block by hand
  (it is in `default-files.ts`).
- **Repository detection** only looks at registered repositories and the
  repositories of existing tasks named `harbormaster`.
- **Audit noise** is matched on the entry's summary only, not its details.
