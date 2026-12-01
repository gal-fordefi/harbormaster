// Resource Access: Jira Cloud REST v3 (docs/pr-ops-port/jira.md). Basic auth
// with an Atlassian account email + API token, read from the environment
// (`HARBORMASTER_JIRA_EMAIL` / `HARBORMASTER_JIRA_TOKEN`) or the macOS
// keychain (generic password, service `harbormaster-jira`, account = the
// email). The token never leaves this file: it is not logged, not put in
// an error, and not written anywhere. Every request has a timeout; a 429
// waits out a short `Retry-After` once and otherwise fails with a clear
// "rate limited" error so the caller retries on its next poll.

import type {
  JiraAccess,
  JiraAdfDocument,
  JiraIssue,
  JiraSite,
  JiraStatusCategory,
  JiraTransition,
} from "../contracts/jira.js";
import { markdownToAdf } from "../utilities/jira-adf.js";
import { tryRun } from "../utilities/run.js";
import { describeFetchError } from "./http-version-access.js";

export const JIRA_KEYCHAIN_SERVICE = "harbormaster-jira";

/** The credentials were missing or rejected (HTTP 401 / 403). */
export class JiraAuthError extends Error {
  override readonly name = "JiraAuthError";
}

/** Jira answered 429 and asked for a longer wait than we hold a refresh for. */
export class JiraRateLimitError extends Error {
  override readonly name = "JiraRateLimitError";
}

export interface JiraRestAccessOptions {
  fetch?: typeof fetch;
  /** Environment to read `HARBORMASTER_JIRA_EMAIL` / `_TOKEN` from (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Keychain lookup of the API token for an email (default: `security find-generic-password`). */
  keychain?: (email: string) => Promise<string | undefined>;
  timeoutMs?: number;
  /** Longest `Retry-After` waited out in place (default 5 s). */
  maxRetryAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const ISSUE_FIELDS = "summary,status,priority,assignee,issuetype,parent,labels";

export class JiraRestAccess implements JiraAccess {
  private readonly get: typeof fetch;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly keychain: (email: string) => Promise<string | undefined>;
  private readonly timeoutMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Keychain tokens by email, dropped when Jira rejects them. */
  private readonly tokens = new Map<string, string>();

  constructor(options: JiraRestAccessOptions = {}) {
    this.get = options.fetch ?? fetch;
    this.env = options.env ?? process.env;
    this.keychain = options.keychain ?? keychainToken;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 5_000;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async issue(site: JiraSite, key: string): Promise<JiraIssue | undefined> {
    const response = await this.request(
      site,
      "GET",
      `/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`,
    );
    if (response.status === 404) return undefined;
    return toIssue(site, key, response.json);
  }

  async transitions(site: JiraSite, key: string): Promise<JiraTransition[]> {
    const response = await this.request(
      site,
      "GET",
      `/issue/${encodeURIComponent(key)}/transitions`,
    );
    if (response.status === 404) throw new Error(`Jira issue ${key} not found`);
    const list = (response.json as { transitions?: unknown[] })?.transitions;
    return Array.isArray(list) ? list.flatMap(toTransition) : [];
  }

  async transition(
    site: JiraSite,
    key: string,
    transition: { id: string } | { name: string },
  ): Promise<void> {
    let id: string;
    if ("id" in transition) {
      id = transition.id;
    } else {
      const wanted = transition.name.trim().toLowerCase();
      const available = await this.transitions(site, key);
      const found =
        available.find((t) => t.to.name.toLowerCase() === wanted) ??
        available.find((t) => t.name.toLowerCase() === wanted);
      if (!found) {
        throw new Error(
          `Jira ${key}: no transition to "${transition.name}" (available: ${available.map((t) => t.to.name).join(", ") || "none"})`,
        );
      }
      id = found.id;
    }
    const response = await this.request(
      site,
      "POST",
      `/issue/${encodeURIComponent(key)}/transitions`,
      { transition: { id } },
    );
    if (response.status === 404) throw new Error(`Jira issue ${key} not found`);
  }

  async comment(
    site: JiraSite,
    key: string,
    body: string | JiraAdfDocument,
  ): Promise<{ id: string }> {
    const response = await this.request(
      site,
      "POST",
      `/issue/${encodeURIComponent(key)}/comment`,
      { body: typeof body === "string" ? markdownToAdf(body) : body },
    );
    if (response.status === 404) throw new Error(`Jira issue ${key} not found`);
    const id = (response.json as { id?: unknown })?.id;
    return { id: typeof id === "string" ? id : String(id ?? "") };
  }

  private async credentials(
    site: JiraSite,
  ): Promise<{ email: string; token: string }> {
    const email = site.email ?? this.env.HARBORMASTER_JIRA_EMAIL?.trim();
    if (!email) {
      throw new JiraAuthError(
        "No Jira account email: set sources.jira.settings.email or HARBORMASTER_JIRA_EMAIL",
      );
    }
    const fromEnv = this.env.HARBORMASTER_JIRA_TOKEN?.trim();
    if (fromEnv) return { email, token: fromEnv };
    let token = this.tokens.get(email);
    if (!token) {
      token = (await this.keychain(email))?.trim() || undefined;
      if (!token) {
        throw new JiraAuthError(
          `No Jira API token for ${email}: add one to the keychain (security add-generic-password -s ${JIRA_KEYCHAIN_SERVICE} -a ${email} -w) or set HARBORMASTER_JIRA_TOKEN`,
        );
      }
      this.tokens.set(email, token);
    }
    return { email, token };
  }

  private async request(
    site: JiraSite,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const { email, token } = await this.credentials(site);
    const url = `${site.siteUrl}/rest/api/3${path}`;
    const label = `Jira ${method} ${path.split("?")[0]}`;
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.get(url, {
          method,
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
            accept: "application/json",
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (error) {
        throw new Error(
          `${label} failed: ${describeFetchError(error, this.timeoutMs)}`,
        );
      }
      if (response.status === 429) {
        const wait = retryAfterMs(response.headers.get("retry-after"));
        if (attempt === 0 && wait <= this.maxRetryAfterMs) {
          await this.sleep(wait);
          continue;
        }
        throw new JiraRateLimitError(
          `${label}: Jira rate limited the request (retry after ${Math.ceil(wait / 1000)}s)`,
        );
      }
      if (response.status === 401 || response.status === 403) {
        this.tokens.delete(email);
        throw new JiraAuthError(
          `${label}: Jira rejected the credentials for ${email} (HTTP ${response.status})`,
        );
      }
      if (response.status === 404) return { status: 404, json: undefined };
      const text = await response.text().catch(() => "");
      if (!response.ok) {
        throw new Error(
          `${label} failed: HTTP ${response.status}${errorSummary(text)}`,
        );
      }
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        throw new Error(
          `${label}: Jira answered with something that is not JSON`,
        );
      }
      return { status: response.status, json };
    }
  }
}

/** The token from the macOS keychain; `undefined` when there is none (or no `security`). */
async function keychainToken(email: string): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  return tryRun(
    "security",
    ["find-generic-password", "-s", JIRA_KEYCHAIN_SERVICE, "-a", email, "-w"],
    undefined,
    { timeoutMs: 10_000 },
  );
}

/** `Retry-After` (seconds or an HTTP date) in ms; 1 s when absent or unreadable. */
function retryAfterMs(header: string | null): number {
  if (!header) return 1_000;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? 1_000 : Math.max(0, at - Date.now());
}

/** `: <errorMessages>` from a Jira error body (≤ 200 chars), or nothing. */
function errorSummary(text: string): string {
  try {
    const body = JSON.parse(text) as {
      errorMessages?: unknown[];
      errors?: Record<string, unknown>;
    };
    const parts = [
      ...(body.errorMessages ?? []).map(String),
      ...Object.entries(body.errors ?? {}).map(
        ([field, message]) => `${field}: ${String(message)}`,
      ),
    ];
    return parts.length > 0 ? `: ${parts.join("; ").slice(0, 200)}` : "";
  } catch {
    return "";
  }
}

function categoryOf(key: unknown): JiraStatusCategory {
  return key === "new"
    ? "todo"
    : key === "indeterminate"
      ? "in-progress"
      : key === "done"
        ? "done"
        : "unknown";
}

function name(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const text = record.displayName ?? record.name ?? record.value;
  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

function toIssue(site: JiraSite, requested: string, json: unknown): JiraIssue {
  const raw = (json ?? {}) as {
    key?: unknown;
    fields?: Record<string, unknown>;
  };
  const fields = raw.fields ?? {};
  const key = typeof raw.key === "string" ? raw.key : requested;
  const status = (fields.status ?? {}) as {
    name?: unknown;
    statusCategory?: { key?: unknown };
  };
  const parent = fields.parent as
    | { key?: unknown; fields?: { summary?: unknown } }
    | undefined;
  const priority = name(fields.priority);
  const assignee = name(fields.assignee);
  const issueType = name(fields.issuetype);
  return {
    key,
    summary: typeof fields.summary === "string" ? fields.summary : "",
    status: typeof status.name === "string" ? status.name : "",
    statusCategory: categoryOf(status.statusCategory?.key),
    ...(priority ? { priority } : {}),
    ...(assignee ? { assignee } : {}),
    ...(issueType ? { issueType } : {}),
    ...(parent && typeof parent.key === "string"
      ? {
          parent: {
            key: parent.key,
            ...(typeof parent.fields?.summary === "string"
              ? { summary: parent.fields.summary }
              : {}),
          },
        }
      : {}),
    labels: Array.isArray(fields.labels)
      ? fields.labels.filter(
          (label): label is string => typeof label === "string",
        )
      : [],
    url: `${site.siteUrl}/browse/${encodeURIComponent(key)}`,
  };
}

function toTransition(value: unknown): JiraTransition[] {
  const raw = (value ?? {}) as {
    id?: unknown;
    name?: unknown;
    to?: { name?: unknown; statusCategory?: { key?: unknown } };
  };
  if (typeof raw.id !== "string" && typeof raw.id !== "number") return [];
  const transitionName = typeof raw.name === "string" ? raw.name : "";
  return [
    {
      id: String(raw.id),
      name: transitionName,
      to: {
        name: typeof raw.to?.name === "string" ? raw.to.name : transitionName,
        statusCategory: categoryOf(raw.to?.statusCategory?.key),
      },
    },
  ];
}
