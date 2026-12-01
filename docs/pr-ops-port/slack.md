# PR Ops port: the Slack bridge

Decision record for porting PR Ops' Slack bridge (`slack_bridge.py`,
`slack_refs.py`, the "Slack Outbox") into Harbormaster. Only the Slack Web
API (user token) path is ported; PR Ops' second path, reading Slack through
an MCP server driven by a headless `cursor-agent`, is a follow-up.

## What the user gets

- **Thread watching.** A task waiting at the **Waiting on reply** stage
  (`waiting-on-reply`) with a Slack permalink as its stage input is watched:
  the built-in `slack` source reads the thread every poll interval (default
  2 minutes) and keeps `slack.thread.*` facts on the task. A task with no
  permalink stage input but a permalink in its title is watched too.
- **Resume on reply.** The shipped automation `slack-reply-resume`
  (general automations, label "Slack reply") moves the task to
  `in-progress` when someone other than you replies in the thread, and
  messages the task's agent with who replied, the permalink and the reply
  text. Like every automation `message`, it goes through the usual approval
  route for agent messages.
- **Approval-gated outbox.** Agents get the `slack_draft` tool
  (`mcp__harbormaster__slack_draft` in MCP clients, `harbormaster slack_draft`
  on the CLI). It never sends: it files a **Priority** inbox item
  "Slack reply draft for <task>" showing the destination and the exact text,
  with **Send** and **Dismiss**. Send posts the message as you (your token)
  and records `slack.message.sent` in the audit log (`harbormaster events`);
  the app shows "Sent to Slack". A failed send keeps the item open with
  "Send failed (<time>): <reason>. Press Send to retry." in its body,
  writes an audit warning, and shows the error. Nothing fails silently.

## Setup: the token

Harbormaster uses a Slack **user** token (`xoxp-…`), so it reads the threads
you can read and posts as you.

1. Create a Slack app for your workspace (api.slack.com/apps, "From
   scratch"), and under **OAuth & Permissions → User Token Scopes** add:
   `channels:history`, `groups:history`, `im:history`, `mpim:history`
   (read threads), `users:read` (reply author names), `chat:write` (Send).
2. Install it to the workspace and copy the **User OAuth Token**.
3. Store it in the macOS keychain (never in a config file):

   ```sh
   security add-generic-password -U -s harbormaster-slack -a "$USER" -w 'xoxp-…'
   ```

   Harbormaster reads it with
   `security find-generic-password -s harbormaster-slack -w`. Alternatively
   set `HARBORMASTER_SLACK_TOKEN` in the app's environment; the environment
   variable wins over the keychain.

The token is cached for 10 minutes (a missing one is re-checked every
minute), so a newly stored token is picked up without a restart. An auth
error drops the cache at once. `HARBORMASTER_SLACK_DISABLED=1` makes
Harbormaster behave as if no token exists; the unit tests and e2e config set
it so no test reads the developer's keychain or reaches Slack.

## Settings

Settings → GitHub & sources → **slack** (the auto-generated source form),
or `config.json` `sources.slack.settings`:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Watch Slack threads at all. |
| `pollIntervalMs` | `120000` | How often watched threads are read (minimum 30000). |

(`sources.slack.enabled: false`, the generic per-source switch, also turns
it off.) With no token and at least one task waiting on a thread, the source
reports one warning ("Slack is not connected…") and then stays quiet until a
token appears; it does not retry-loop or fill the warnings list. A read error on a thread is reported once per distinct
error.

## Facts and events

Facts per watched task (`facts.slack` in automations): `permalink`,
`channelId`, `threadTs`, `replyCount`, `latestReplyAt` (ISO),
`latestReplyTs`, `latestReplyBy` (display name, else user id),
`latestReplyIsViewer` (bool: the reply is yours), `latestReplyText`
(cleaned, at most 500 characters). Events follow the source convention:
`slack.thread.appeared` / `disappeared` and
`slack.thread.<field>Changed` (`event.data.from` / `to`). Moving the task
out of `waiting-on-reply` clears its permalink stage input, so the thread
"disappears" and is no longer polled.

## Architecture

| Layer | File | Role |
| --- | --- | --- |
| Contracts | `contracts/slack.ts` | `SlackAccess`, permalink, message, draft and send types. |
| Engine (pure) | `engines/slack-permalink.ts` | Parse/find/build permalinks (archives and `app.slack.com/client` forms, `thread_ts`), clean Slack markup. |
| Engine (pure) | `engines/sources/slack-source.ts` | The `slack` source: which tasks are watched, poll cadence, warn-once state, thread facts. |
| Access | `access/slack-web-access.ts` | `SlackWebAccess`: token lookup, `auth.test`, `conversations.replies` (paged), `users.info` (cached), `chat.postMessage` + `chat.getPermalink`. |
| Manager | `manager/slack-runtime.ts` | The outbox: `draftSlackReply`, and the `slackSend` inbox button. `core-manager.ts` only wires it. |
| Tool | `tools/catalog.ts` (`slack_draft`) | Agent-facing draft tool. |
| App | `InboxView.tsx` | "Sent to Slack" toast; the Send/Dismiss buttons are the generic inbox buttons. |

Access hardening: 15 s request timeout; a 429 waits `Retry-After` and
retries (at most twice) when the wait is ≤ 10 s, otherwise the access
refuses calls until the window passes without contacting Slack; the token
never appears in errors or logs (`xox…` strings are redacted).

## Decisions and deviations

- **Tool name `slack_draft`, not `harbormaster_slack_draft`.** Catalog tools
  are unprefixed snake_case; the MCP server is named `harbormaster`, so
  clients already see `mcp__harbormaster__slack_draft`.
- **Access takes parsed locations.** `threadReplies` / `postMessage` take a
  channel id and thread ts, not a permalink: parsing is engine logic and
  access never calls engines.
- **The draft text is not editable in the inbox.** Inbox items have no
  editable inputs; to change a draft, Dismiss it and ask the agent to draft
  again.
- **Watching needs a permalink.** PR Ops also discovered threads by search;
  here a task is watched only when its Slack stage input (or title) holds a
  permalink.
- **Rules evaluate only in the app** (AGENTS.md): the source and the
  automation run in core's automations host; the Pi extension is untouched.

## Follow-ups

- The MCP-via-headless-`cursor-agent` path (no token needed; PR Ops'
  `mcp_access.py`).
- Editable drafts (an inbox text input feeding the `slackSend` button).
- Thread discovery by search (mentions of you, keywords) to create tasks.
- An allowlist entry so the app can open Slack permalinks (`shell:openExternal`
  only opens GitHub hosts today), which would give the toast an "Open" action.
