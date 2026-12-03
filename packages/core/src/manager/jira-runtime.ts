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
import type {
  JiraAccess,
  JiraApplyInput,
  JiraApplyResult,
  JiraSite,
  TaskJiraIssue,
} from "../contracts/jira.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task } from "../contracts/model.js";
import type { ConfigAccess, TaskStateAccess } from "../contracts/services.js";
import { taskSubject } from "../engines/automations/snapshot-diff.js";
import {
  jiraProgressComment,
  jiraSettings,
  jiraStatusAtOrPast,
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
