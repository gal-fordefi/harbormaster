// Manager-side workflow of the Jira bridge (docs/pr-ops-port/jira.md):
// the `jiraApply` inbox button (the only path that writes to Jira, and
// only on the user's click) and syncing the `jira` source's issue facts
// onto tasks (`Task.jira`, the board / workspace chip), the same way the
// PR status reaches `Task.pr`. Owned by CoreManager; the Jira reads the
// source makes go through `services()`.

import type {
  AuditActionEntry,
  AuditLogAccess,
  SourceServices,
  SourceStateAccess,
} from "../contracts/automations.js";
import type { InboxButton, InboxItem } from "../contracts/inbox.js";
import {
  DEFAULT_JIRA_LIST_ASSIGNED_JQL,
  DEFAULT_JIRA_LIST_CACHE_TTL_MS,
  DEFAULT_JIRA_LIST_MAX_RESULTS,
  JIRA_KEYCHAIN_SERVICE,
  type JiraAccess,
  type JiraApplyInput,
  type JiraApplyResult,
  JiraAuthError,
  JiraRateLimitError,
  type JiraSite,
  type ListJiraTicketsOptions,
  type ListJiraTicketsResult,
  type TaskJiraIssue,
} from "../contracts/jira.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task } from "../contracts/model.js";
import type { ConfigAccess, TaskStateAccess } from "../contracts/services.js";
import { taskSubject } from "../engines/automations/snapshot-diff.js";
import {
  type JiraSourceSettings,
  jiraKeysLinkedFromTasks,
  jiraLinkedKeysJql,
  jiraProgressComment,
  jiraSettings,
  jiraStatusAtOrPast,
  mergeJiraListRows,
  parseJiraApplyInput,
  pickJiraTransition,
  resolveJiraStatusCategory,
  toJiraStatusCategory,
} from "../engines/jira.js";
import { JIRA_SOURCE_ID } from "../engines/sources/jira-source.js";
import { errorMessage, logErrorMessage } from "../utilities/timed.js";
import { safeAppendAudit } from "./audit-append.js";

export interface JiraRuntimeDependencies {
  /** Absent: no Jira access in this host (the source warns once, Apply fails clearly). */
  jira?: JiraAccess;
  config: ConfigAccess;
  tasks: TaskStateAccess;
  /** The automations engine's source state (the `jira` source's facts). */
  sourceState?: SourceStateAccess;
  audit?: AuditLogAccess;
  now(): Date;
  logger?: CoreLogger;
}

export class JiraRuntime {
  private pollPending = false;
  private listCache: { at: number; result: ListJiraTicketsResult } | undefined;

  constructor(private readonly deps: JiraRuntimeDependencies) {}

  /** `SourceServices.jira` for the automations runtime; `undefined` without Jira access. */
  services(): SourceServices["jira"] {
    const jira = this.deps.jira;
    if (!jira) return undefined;
    return {
      issue: (site, key) => jira.issue(site, key),
      consumePollRequest: () => {
        const requested = this.pollPending;
        this.pollPending = false;
        return requested;
      },
    };
  }

  /**
   * Run a pressed `jiraApply` button: move the issue to `status` (skipped
   * when it already is there or past it) and post the comment, then audit what was
   * written. Throws (after auditing the failure) so the item stays open and
   * the frontend shows why.
   */
  async apply(item: InboxItem, button: InboxButton): Promise<JiraApplyResult> {
    const input = parseJiraApplyInput(button.with);
    const done: string[] = [];
    let transitionedTo: string | undefined;
    let commented = false;
    try {
      const jira = this.deps.jira;
      if (!jira) throw new Error("this Harbormaster host has no Jira access");
      const site = await this.site();
      const issue = await jira.issue(site, input.key);
      if (!issue)
        throw new Error("issue not found (or not visible to this account)");
      if (input.status) {
        const current = {
          status: issue.status,
          statusCategory: resolveJiraStatusCategory(issue),
        };
        if (jiraStatusAtOrPast(current, input.status)) {
          done.push(`already ${issue.status}`);
        } else {
          const transitions = await jira.transitions(site, input.key);
          const transition = pickJiraTransition(transitions, input.status);
          if (!transition) {
            throw new Error(
              `no transition from ${issue.status} to ${input.status} (available: ${transitions.map((t) => t.to.name).join(", ") || "none"})`,
            );
          }
          await jira.transition(site, input.key, transition.id);
          transitionedTo = transition.to.name;
          done.push(`moved ${issue.status} → ${transition.to.name}`);
        }
      }
      const comment =
        input.comment === true
          ? jiraProgressComment(input, this.deps.now())
          : input.comment;
      if (comment) {
        await jira.comment(site, input.key, comment);
        commented = true;
        done.push("commented");
      }
    } catch (error) {
      const message = errorMessage(error);
      const detail = [...done, `failed: ${message}`].join("; ");
      await this.audit(item, input, "failed", detail, "jira error");
      this.deps.logger?.warn("automations", `jiraApply ${input.key} failed`, {
        error: detail,
      });
      throw new Error(`Jira ${input.key}: ${detail}`);
    }
    this.pollPending = true;
    const detail = `Jira ${input.key}: ${done.join("; ") || "nothing to do"}`;
    await this.audit(
      item,
      input,
      transitionedTo || commented ? "applied" : "skipped",
      detail,
    );
    return {
      key: input.key,
      ...(transitionedTo ? { transitionedTo } : {}),
      commented,
      detail,
    };
  }

  /**
   * Open Jira tickets for the Jira page: assigned-to-me (not Done) union
   * keys linked from non-done tasks, cached in memory for
   * `DEFAULT_JIRA_LIST_CACHE_TTL_MS`.
   */
  async listTickets(
    options?: ListJiraTicketsOptions,
  ): Promise<ListJiraTicketsResult> {
    const ttl = DEFAULT_JIRA_LIST_CACHE_TTL_MS;
    const nowMs = this.deps.now().getTime();
    if (
      !options?.refresh &&
      this.listCache &&
      nowMs - this.listCache.at < ttl &&
      this.listCache.result.status === "ok"
    ) {
      return {
        ...this.listCache.result,
        cached: true,
        cacheTtlMs: ttl,
      };
    }
    const jira = this.deps.jira;
    if (!jira) {
      return {
        status: "error",
        errorKind: "other",
        message: "This Harbormaster host has no Jira access.",
      };
    }
    const config = await this.deps.config.load();
    const settings = jiraSettings(
      config.sources?.[JIRA_SOURCE_ID]?.settings ?? {},
    );
    const unconfigured = jiraListUnconfigured(settings);
    if (unconfigured) return unconfigured;
    const site: JiraSite = {
      siteUrl: settings.siteUrl as string,
      ...(settings.email ? { email: settings.email } : {}),
    };
    try {
      const tasks = await this.deps.tasks.listTasks();
      const extraKeysByTaskId = await this.readJiraSourceKeysByTaskId();
      const bindings = jiraKeysLinkedFromTasks(tasks, extraKeysByTaskId);
      const linkedJql = jiraLinkedKeysJql(
        bindings.map((binding) => binding.key),
      );
      const [assigned, linked] = await Promise.all([
        jira.search(site, {
          jql: DEFAULT_JIRA_LIST_ASSIGNED_JQL,
          maxResults: DEFAULT_JIRA_LIST_MAX_RESULTS,
        }),
        linkedJql
          ? jira.search(site, {
              jql: linkedJql,
              maxResults: DEFAULT_JIRA_LIST_MAX_RESULTS,
            })
          : Promise.resolve([]),
      ]);
      const rows = mergeJiraListRows({ assigned, linked, bindings });
      const fetchedAt = this.deps.now().toISOString();
      const result: ListJiraTicketsResult = {
        status: "ok",
        rows,
        fetchedAt,
        cached: false,
        cacheTtlMs: ttl,
      };
      this.listCache = { at: nowMs, result };
      return result;
    } catch (error) {
      return jiraListError(error);
    }
  }

  /**
   * Copy the `jira` source's issue facts onto the tasks (`Task.jira`):
   * set, update or clear each task's chip. Resolves whether a task changed.
   */
  async syncTaskIssues(tasks: readonly Task[]): Promise<boolean> {
    if (!this.deps.sourceState) return false;
    let subjects: Record<string, { facts: Record<string, unknown> }>;
    try {
      subjects = (await this.deps.sourceState.read(JIRA_SOURCE_ID)).subjects;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        this.deps.logger?.warn(
          "automations",
          "could not read jira source state for task chips",
          { error: logErrorMessage(error) },
        );
      }
      return false;
    }
    let changed = false;
    for (const task of tasks) {
      const wanted = taskIssue(subjects[taskSubject(task.id)]?.facts);
      if (JSON.stringify(wanted) === JSON.stringify(task.jira)) continue;
      const patched = await this.deps.tasks.patchTask(task.id, (current) => {
        if (JSON.stringify(wanted) === JSON.stringify(current.jira)) {
          return undefined;
        }
        const { jira: _previous, ...rest } = current;
        return wanted ? { ...rest, jira: wanted } : rest;
      });
      if (patched) changed = true;
    }
    return changed;
  }

  private async readJiraSourceKeysByTaskId(): Promise<
    Record<string, string[]>
  > {
    if (!this.deps.sourceState) return {};
    try {
      const state = await this.deps.sourceState.read(JIRA_SOURCE_ID);
      const out: Record<string, string[]> = {};
      for (const [subject, entry] of Object.entries(state.subjects)) {
        const match = /^task\/(.+)$/.exec(subject);
        const key = entry.facts.key;
        const taskId = match?.[1];
        if (!taskId || typeof key !== "string" || !key.trim()) continue;
        out[taskId] = [...(out[taskId] ?? []), key.toUpperCase()];
      }
      return out;
    } catch {
      return {};
    }
  }

  private async site(): Promise<JiraSite> {
    const config = await this.deps.config.load();
    const settings = jiraSettings(
      config.sources?.[JIRA_SOURCE_ID]?.settings ?? {},
    );
    if (!settings.siteUrl) {
      throw new Error(
        "Jira is not configured (set sources.jira.settings.siteUrl)",
      );
    }
    return {
      siteUrl: settings.siteUrl,
      ...(settings.email ? { email: settings.email } : {}),
    };
  }

  private async audit(
    item: InboxItem,
    input: JiraApplyInput,
    outcome: AuditActionEntry["outcome"],
    detail: string,
    reason?: string,
  ): Promise<void> {
    const entry: AuditActionEntry = {
      kind: "action",
      at: this.deps.now().toISOString(),
      ...(item.taskId ? { taskId: item.taskId } : {}),
      ruleId: item.ruleId ?? "jiraApply",
      file: "inbox",
      line: 0,
      eventId: item.eventId ?? item.id,
      eventType: "inbox.jiraApply",
      action: "jiraApply",
      with: { ...input },
      outcome,
      detail,
      ...(reason ? { reason } : {}),
    };
    await safeAppendAudit(
      this.deps.audit,
      [entry],
      this.deps.logger,
      "automations",
      "could not audit a jiraApply",
    );
  }
}

function jiraListUnconfigured(
  settings: JiraSourceSettings,
): ListJiraTicketsResult | undefined {
  if (!settings.siteUrl) {
    return {
      status: "unconfigured",
      message:
        "Jira is not set up yet. In Settings → GitHub & sources, set sources.jira.settings.siteUrl to your Jira Cloud site (https://your-company.atlassian.net).",
    };
  }
  return undefined;
}

function jiraListError(error: unknown): ListJiraTicketsResult {
  if (error instanceof JiraAuthError) {
    if (/No Jira API token|No Jira account email/i.test(error.message)) {
      return {
        status: "unconfigured",
        message: error.message.includes(JIRA_KEYCHAIN_SERVICE)
          ? error.message
          : `${error.message} Store the token in the keychain (security add-generic-password -s ${JIRA_KEYCHAIN_SERVICE} -a your@email -w) or set HARBORMASTER_JIRA_TOKEN.`,
      };
    }
    return {
      status: "error",
      errorKind: "auth",
      message: error.message,
    };
  }
  if (error instanceof JiraRateLimitError) {
    return {
      status: "error",
      errorKind: "rate_limit",
      message: error.message,
    };
  }
  return {
    status: "error",
    errorKind: "other",
    message: errorMessage(error),
  };
}

/** The chip's fields from the source's facts; `undefined` without an issue. */
function taskIssue(
  facts: Record<string, unknown> | undefined,
): TaskJiraIssue | undefined {
  if (
    !facts ||
    typeof facts.key !== "string" ||
    typeof facts.url !== "string"
  ) {
    return undefined;
  }
  return {
    key: facts.key,
    ...(typeof facts.summary === "string" && facts.summary
      ? { summary: facts.summary }
      : {}),
    status: typeof facts.status === "string" ? facts.status : "",
    statusCategory: toJiraStatusCategory(facts.statusCategory),
    url: facts.url,
  };
}
