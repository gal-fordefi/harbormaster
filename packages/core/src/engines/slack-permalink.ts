// Engine: Slack permalinks and message text, pure. Ported from PR Ops'
// slack_bridge.py (`parse_slack_message_url`, `_normalize_slack_ts`,
// `build_slack_permalink`, `clean_slack_mrkdwn`): workspace archive links
// (`https://acme.slack.com/archives/C123/p1712345678123456`, optionally
// `?thread_ts=1712345600.000100&cid=C123` when the link is a reply) and
// app.slack.com client links (`/client/T…/C…/p…`).

import type { SlackPermalink } from "../contracts/slack.js";

const TAIL = String.raw`([^\s<>"')\]]*)`;
const ARCHIVES = String.raw`https?://([A-Za-z0-9_.-]+)\.slack\.com/archives/([CGD][A-Z0-9]+)/p(\d{10,20})${TAIL}`;
const CLIENT = String.raw`https?://app\.slack\.com/client/[A-Z0-9]+/([CGD][A-Z0-9]+)/p(\d{10,20})${TAIL}`;

/** A Slack channel id as the API takes it. */
export const SLACK_CHANNEL_ID = /^[CGD][A-Z0-9]{2,}$/;

/** `p1712345678123456` / `1712345678123456` / `1712345678.123456` → `1712345678.123456` (`""` when blank). */
export function normalizeSlackTs(raw: string): string {
  let value = raw.trim();
  if (!value) return "";
  if (/^[pP]\d+$/.test(value)) value = value.slice(1);
  if (value.includes(".")) return value;
  if (/^\d{7,}$/.test(value)) return `${value.slice(0, -6)}.${value.slice(-6)}`;
  return value;
}

/** The first Slack message permalink in `text`, parsed; `undefined` when there is none. */
export function parseSlackPermalink(text: string): SlackPermalink | undefined {
  return matchAll(text)[0];
}

/** Every distinct Slack message permalink in `text`, in order of appearance. */
export function findSlackPermalinks(text: string): SlackPermalink[] {
  const seen = new Set<string>();
  return matchAll(text).filter((link) => {
    const key = `${link.channelId}/${link.threadTs}/${link.messageTs}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function matchAll(text: string): SlackPermalink[] {
  if (!text) return [];
  const found: Array<{ at: number; link: SlackPermalink }> = [];
  for (const match of text.matchAll(new RegExp(ARCHIVES, "gi"))) {
    const link = toPermalink(
      match[0],
      match[1] ?? "",
      match[2] ?? "",
      match[3] ?? "",
      match[4] ?? "",
    );
    if (link) found.push({ at: match.index ?? 0, link });
  }
  for (const match of text.matchAll(new RegExp(CLIENT, "gi"))) {
    const link = toPermalink(
      match[0],
      "",
      match[1] ?? "",
      match[2] ?? "",
      match[3] ?? "",
    );
    if (link) found.push({ at: match.index ?? 0, link });
  }
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.link);
}

function toPermalink(
  matched: string,
  workspace: string,
  channel: string,
  rawP: string,
  tail: string,
): SlackPermalink | undefined {
  const messageTs = normalizeSlackTs(rawP);
  if (!messageTs.includes(".")) return undefined;
  let threadTs = messageTs;
  const query = tail.includes("?")
    ? (tail.split("?", 2)[1] ?? "").split("#", 1)[0]
    : undefined;
  if (query) {
    const wanted = new URLSearchParams(query).get("thread_ts")?.trim();
    const normalized = wanted ? normalizeSlackTs(wanted) : "";
    if (normalized.includes(".")) threadTs = normalized;
  }
  return {
    url: matched.replace(/[.,;:]+$/, ""),
    workspace: workspace.toLowerCase(),
    channelId: channel.toUpperCase(),
    messageTs,
    threadTs,
  };
}

/** An archive permalink for a message (with `thread_ts` for a reply); `""` without a workspace. */
export function buildSlackPermalink(input: {
  workspace: string;
  channelId: string;
  messageTs: string;
  threadTs?: string;
}): string {
  const workspace = input.workspace.trim().toLowerCase();
  const channel = input.channelId.trim().toUpperCase();
  const ts = normalizeSlackTs(input.messageTs);
  if (!workspace || !channel || !ts.includes(".")) return "";
  const url = `https://${workspace}.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  const thread = input.threadTs ? normalizeSlackTs(input.threadTs) : "";
  return thread && thread !== ts
    ? `${url}?thread_ts=${encodeURIComponent(thread)}&cid=${encodeURIComponent(channel)}`
    : url;
}

/** Slack mrkdwn links and mentions as readable text, at most `maxLength` characters (an ellipsis marks a cut). */
export function cleanSlackText(text: string, maxLength = 1200): string {
  const cleaned = text
    .trim()
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/<@[A-Z0-9]+\|([^>]+)>/g, "@$1")
    .replace(/<@([A-Z0-9]+)>/g, "@$1")
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, "$1")
    .replace(/<!subteam\^[A-Z0-9]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return truncateText(cleaned, maxLength);
}

/** `text` cut to `maxLength` characters, the last one an ellipsis when cut. */
export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/** A Slack ts (`1712345678.123456`) as an ISO time; `undefined` when it is not one. */
export function slackTsToIso(ts: string): string | undefined {
  const seconds = Number(normalizeSlackTs(ts));
  if (!Number.isFinite(seconds) || seconds < 1e8) return undefined;
  return new Date(Math.round(seconds * 1000)).toISOString();
}
