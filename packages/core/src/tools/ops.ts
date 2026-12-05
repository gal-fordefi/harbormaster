// The user-facing operations catalog (docs/release-plan.md "Inbox", "Audit
// log"): the inbox, the automations audit log, `automations check`, and the
// automation/addon listings, defined ONCE next to the agent tool catalog and
// dispatched over the same local socket (`method: "op"`). The `harbormaster`
// CLI is a thin client (`harbormaster inbox list`, `events`,
// `automations check`, ...); the old `rules_*` op names stay accepted as
// aliases for one release (docs/automations.md A16). Unlike
// the agent catalog these are never exposed as MCP tools: they act for the
// human (resolving inbox items, approving messages), not for an agent.
// Every op maps 1:1 onto core commands; nothing here owns logic beyond
// shaping arguments and formatting text.

import type { AutomationsListing } from "../contracts/automations.js";
import type { CoreCommands } from "../contracts/commands.js";
import type { InboxItem, InboxPriorityInput } from "../contracts/inbox.js";
import type { TaskMessage } from "../contracts/messaging.js";
import type { Task } from "../contracts/model.js";
import type { AuditEntry } from "../contracts/rules.js";
import { TASK_PHASE_TITLES } from "../contracts/stages.js";
import type { TaskUsageQuery, TaskUsageRow } from "../contracts/usage.js";
import { formatDoctorReport } from "../engines/doctor.js";
import { totalTokens } from "../engines/usage.js";
import { formatTokenCount } from "../utilities/format-token-count.js";
import type { ToolCaller, ToolInputSchema, ToolResult } from "./catalog.js";
import { formatImportPrOpsText } from "./pr-ops-import-format.js";

export interface OpDefinition {
  /** Stable snake_case name (`inbox_list`); the CLI maps its verbs onto it. */
  name: string;
  title: string;
  inputSchema: ToolInputSchema;
  handler(
    args: Record<string, unknown>,
    commands: CoreCommands,
    /** The calling session (from its launch env); task-scoped ops read `taskId` here, never from `args`. */
    caller: ToolCaller,
  ): Promise<ToolResult>;
}

/** The id prefix a message approval carries in the inbox (app and CLI). */
export const APPROVAL_ITEM_PREFIX = "approval:";

/** The approval button that also lets the sender and target task message each other directly. */
export const APPROVE_BOTH_WAYS_BUTTON = "approve-both-ways";

/** One inbox entry as `inbox_list` returns it (persisted automation items + approvals). */
export interface OpsInboxEntry {
  id: string;
  kind: string;
  source?: string;
  title: string;
  body?: string;
  taskId?: string;
  taskTitle?: string;
  createdAt: string;
  priority: boolean;
  /** Button ids/labels `inbox_resolve` accepts. */
  buttons: Array<{ id: string; label: string }>;
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

function int(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }
  return parsed;
}

async function taskIndex(commands: CoreCommands): Promise<Map<string, Task>> {
  const columns = await commands.listBoard();
  return new Map(
    columns.flatMap((column) =>
      column.groups.flatMap((group) =>
        group.tasks.map((task) => [task.id, task] as const),
      ),
    ),
  );
}

/** Persisted items plus message approvals, with priority applied (newest first). */
export async function listOpsInbox(
  commands: CoreCommands,
): Promise<OpsInboxEntry[]> {
  const [items, approvals, tasks] = await Promise.all([
    commands.listInbox(),
    commands.listPendingApprovals().catch((): TaskMessage[] => []),
    taskIndex(commands),
  ]);
  const entries: OpsInboxEntry[] = [
    ...items.map((item: InboxItem): OpsInboxEntry => {
      const task = item.taskId ? tasks.get(item.taskId) : undefined;
      return {
        id: item.id,
        kind: item.kind,
        ...(item.source ? { source: item.source } : {}),
        title: item.title,
        ...(item.body ? { body: item.body } : {}),
        ...(item.taskId ? { taskId: item.taskId } : {}),
        ...(task ? { taskTitle: task.title } : {}),
        createdAt: item.createdAt,
        priority: item.priority !== false,
        buttons: item.buttons.map((button) => ({
          id: button.id,
          label: button.label,
        })),
      };
    }),
    ...approvals.map((message): OpsInboxEntry => {
      const task = tasks.get(message.targetTaskId);
      return {
        id: `${APPROVAL_ITEM_PREFIX}${message.id}`,
        kind: "approval",
        source: "harbormaster",
        title: `${message.senderLabel} → ${task?.title ?? message.targetTaskId}`,
        body: message.text,
        taskId: message.targetTaskId,
        ...(task ? { taskTitle: task.title } : {}),
        createdAt: message.createdAt,
        priority: true,
        buttons: [
          { id: "approve", label: "Approve" },
          // Only a task → task approval can grant the pair (never a plain session or an automation).
          ...(message.sender.kind === "task"
            ? [
                {
                  id: APPROVE_BOTH_WAYS_BUTTON,
                  label: "Approve and allow both ways",
                },
              ]
            : []),
          { id: "reject", label: "Reject" },
        ],
      };
    }),
  ];
  const inputs: InboxPriorityInput[] = entries.map((entry) => {
    const repo = entry.taskId
      ? tasks.get(entry.taskId)?.repositoryId
      : undefined;
    return {
      id: entry.id,
      kind: entry.kind,
      ...(entry.source ? { source: entry.source } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(repo ? { repo } : {}),
      priority: entry.priority,
    };
  });
  const priorities = await commands.evaluateInboxPriority(inputs);
  return entries
    .map((entry, index) => ({
      ...entry,
      priority: priorities[index] ?? entry.priority,
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function formatInboxText(entries: readonly OpsInboxEntry[]): string {
  if (entries.length === 0) return "Inbox is empty.";
  return entries
    .map((entry) => {
      const head = `${entry.priority ? "!" : " "} ${entry.id}  ${entry.title}`;
      const context = entry.taskTitle ? `    task: ${entry.taskTitle}` : "";
      const buttons = entry.buttons.length
        ? `    buttons: ${entry.buttons.map((b) => `${b.id} (${b.label})`).join(", ")}`
        : "";
      return [head, context, buttons].filter(Boolean).join("\n");
    })
    .join("\n");
}

/** Old audit entries name the column (and awaiting kind) a move started from; they are never rewritten, so readers label the old words. */
const LEGACY_FROM_LABELS: Readonly<Record<string, string>> = {
  dev: "Dev",
  working: "Working",
  awaiting: "Awaiting",
  await: "Await",
  backlog: "Backlog",
  done: "Done",
};

/** `" from <where>"` for an action's `from`: a stage (and phase) when the entry has them, else the old column words, else "". */
function formatAuditFrom(from: unknown): string {
  if (!from || typeof from !== "object") return "";
  const record = from as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof record[key] === "string" ? (record[key] as string) : undefined;
  // New entries store the stage id ("in-review"); read it as its label.
  const stageId = text("stage");
  const stage = stageId
    ? stageId.charAt(0).toUpperCase() + stageId.slice(1).replace(/-/g, " ")
    : undefined;
  if (stage) {
    const phase = text("phase");
    const phaseTitle =
      phase && Object.hasOwn(TASK_PHASE_TITLES, phase)
        ? TASK_PHASE_TITLES[phase as keyof typeof TASK_PHASE_TITLES]
        : undefined;
    return phaseTitle && phaseTitle !== stage
      ? ` from ${stage} (${phaseTitle})`
      : ` from ${stage}`;
  }
  const state = text("state") ?? text("phase");
  if (!state) return "";
  const label = Object.hasOwn(LEGACY_FROM_LABELS, state)
    ? LEGACY_FROM_LABELS[state]
    : state;
  const kind = text("awaitingKind");
  return kind ? ` from ${label} (${kind})` : ` from ${label}`;
}

/** One audit entry as a single line (`harbormaster events`). */
export function formatAuditLine(entry: AuditEntry): string {
  const task = entry.taskId ? ` task/${entry.taskId}` : "";
  switch (entry.kind) {
    case "event":
      return `${entry.at} event ${entry.event.type}${task}`;
    case "action": {
      const input = entry.with ? ` ${JSON.stringify(entry.with)}` : "";
      const detail = entry.detail ? ` (${entry.detail})` : "";
      const from = formatAuditFrom(entry.from);
      const label = entry.ruleLabel ? ` [${entry.ruleLabel}]` : "";
      return `${entry.at} ${entry.outcome} ${entry.action}${input}${from}${task} because ${entry.eventType} matched automation ${entry.ruleId}${label} (${entry.file}:${entry.line})${detail}`;
    }
    case "warning": {
      const where = entry.ruleId
        ? ` [automation ${entry.ruleId}${entry.file ? ` ${entry.file}:${entry.line ?? "?"}` : ""}]`
        : "";
      return `${entry.at} warning${task}${where}: ${entry.message}`;
    }
  }
}

const inboxList: OpDefinition = {
  name: "inbox_list",
  title: "List inbox items (automation items + message approvals)",
  inputSchema: {
    type: "object",
    properties: {
      tab: { type: "string", enum: ["priority", "other"] },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const tab = str(args, "tab");
    if (tab && tab !== "priority" && tab !== "other") {
      throw new Error("tab must be priority or other");
    }
    const entries = (await listOpsInbox(commands)).filter(
      (entry) =>
        !tab || (tab === "priority" ? entry.priority : !entry.priority),
    );
    return { text: formatInboxText(entries), details: { items: entries } };
  },
};

const inboxResolve: OpDefinition = {
  name: "inbox_resolve",
  title: "Resolve an inbox item by pressing one of its buttons",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      button: { type: "string" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, commands) {
    const id = str(args, "id");
    if (!id) throw new Error("id is required");
    const pressed = str(args, "button")?.trim();
    if (id.startsWith(APPROVAL_ITEM_PREFIX)) {
      const messageId = id.slice(APPROVAL_ITEM_PREFIX.length);
      const verb = pressed?.toLowerCase();
      if (verb === "approve") {
        const message = await commands.approveMessage(messageId);
        return {
          text:
            message.status === "failed"
              ? `Not delivered: ${message.failureReason ?? "the target can no longer receive it"}`
              : `Approved (${message.status})`,
          details: { message },
        };
      }
      if (
        verb === APPROVE_BOTH_WAYS_BUTTON ||
        verb === "approve and allow both ways"
      ) {
        const message = await commands.approveMessage(messageId, {
          allowBothWays: true,
        });
        return {
          text:
            message.status === "failed"
              ? `Not delivered: ${message.failureReason ?? "the target can no longer receive it"}. No direct messages were allowed.`
              : `Approved (${message.status}); the two tasks may now message each other directly${
                  message.releasedCount
                    ? `; also released ${message.releasedCount} waiting message${message.releasedCount === 1 ? "" : "s"} between them`
                    : ""
                }`,
          details: { message },
        };
      }
      if (verb === "reject") {
        const message = await commands.rejectMessage(messageId);
        return { text: "Rejected", details: { message } };
      }
      throw new Error(
        `an approval resolves with approve, ${APPROVE_BOTH_WAYS_BUTTON} (task messages only) or reject`,
      );
    }
    const item = (
      await commands.listInbox({ includeSnoozed: true, includeResolved: true })
    ).find((candidate) => candidate.id === id);
    if (!item) throw new Error(`Inbox item not found: ${id}`);
    const button = pressed
      ? item.buttons.find(
          (candidate) =>
            candidate.id === pressed ||
            candidate.label.toLowerCase() === pressed.toLowerCase(),
        )
      : undefined;
    if (pressed && !button && pressed.toLowerCase() !== "dismiss") {
      throw new Error(
        `Inbox item ${id} has no button "${pressed}" (buttons: ${item.buttons.map((b) => `${b.id} ${b.label}`).join(", ") || "none"}; or dismiss)`,
      );
    }
    const result = await commands.resolveInboxItem(
      id,
      button ? { buttonId: button.id } : {},
    );
    const what = button ? button.label : "Dismissed";
    return {
      text: result.taskId ? `${what}: task ${result.taskId}` : what,
      details: result,
    };
  },
};

const events: OpDefinition = {
  name: "events",
  title: "The automations audit log (events and automation actions)",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string" },
      automation: { type: "string" },
      rule: {
        type: "string",
        description: "Deprecated alias of automation.",
      },
      file: { type: "string" },
      since: { type: "string" },
      limit: { type: "string" },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const taskId = str(args, "task");
    // `rule` is the deprecated alias of `automation` (one release, A16).
    const automationId = str(args, "automation") ?? str(args, "rule");
    const file = str(args, "file");
    const since = str(args, "since");
    const limit = int(args, "limit");
    const entries = await commands.listEvents({
      ...(taskId ? { taskId } : {}),
      ...(automationId ? { automationId } : {}),
      ...(file ? { file } : {}),
      ...(since ? { since } : {}),
      ...(limit ? { limit } : {}),
    });
    return {
      text: entries.length
        ? entries.map(formatAuditLine).join("\n")
        : "No events recorded.",
      details: { entries },
    };
  },
};

const FOLDER_LABELS = {
  worktree: "own worktree",
  "pr-checkout": "PR checkout",
  "in-place": "in place",
} as const;

/**
 * `automations list` text: on/off, then each type (its folder, stages and
 * automations), General, and any moved-aside legacy per-repository files that
 * are not loaded.
 */
export function formatAutomationsListing(listing: AutomationsListing): string {
  const head = `Automations are ${listing.enabled ? "on" : "off"}${listing.enabled ? "" : " (loaded but never run)"}; activity over the last ${listing.activityWindowDays} days.`;
  const automationLines = (file: AutomationsListing["general"]): string[] =>
    file.automations.flatMap((automation) => {
      const last = automation.activity
        ? `last ${automation.activity.lastOutcome} ${automation.activity.lastAt}${automation.activity.lastTaskId ? ` task/${automation.activity.lastTaskId}` : ""}${automation.activity.lastDetail ? ` (${automation.activity.lastDetail})` : ""}; ${automation.activity.count} action${automation.activity.count === 1 ? "" : "s"}`
        : "never fired";
      return [
        `  ${automation.label}  [${automation.id}, line ${automation.line}]  on ${automation.on.join(", ")}`,
        `    ${last}`,
      ];
    });
  const problemLines = (file: AutomationsListing["general"]): string[] =>
    file.problems.map((problem) => `  ! ${problem}`);
  const types = listing.types.map(({ type, file, taskCount }) => {
    const stages = type.stages
      .map((stage) => {
        const phase = TASK_PHASE_TITLES[stage.phase];
        return stage.label === phase
          ? stage.label
          : `${stage.label} (${phase})`;
      })
      .join(" → ");
    return [
      `${type.label} [${type.id}]  ${file.file}  ${file.path}  (${FOLDER_LABELS[type.folder]}; ${taskCount} task${taskCount === 1 ? "" : "s"})`,
      `  Stages: ${stages}`,
      ...automationLines(file),
      ...problemLines(file),
    ].join("\n");
  });
  const general = [
    `General  ${listing.general.file}  ${listing.general.path}`,
    ...automationLines(listing.general),
    ...problemLines(listing.general),
  ].join("\n");
  const legacy = listing.legacy.length
    ? [
        "Not loaded (per-repository files moved aside by the migration):",
        ...listing.legacy.map((file) => `  ${file.file}  ${file.path}`),
      ].join("\n")
    : undefined;
  return [head, ...types, general, ...(legacy ? [legacy] : [])].join("\n");
}

const automationsList: OpDefinition = {
  name: "automations_list",
  title:
    "Every type's and General's automations as loaded, with their problems and each automation's last activity",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args, commands) {
    const listing = await commands.listAutomations();
    return { text: formatAutomationsListing(listing), details: listing };
  },
};

const automationsEnable: OpDefinition = {
  name: "automations_enable",
  title: "Turn the automations on or off (config.automation)",
  inputSchema: {
    type: "object",
    properties: { enabled: { type: "boolean" } },
    required: ["enabled"],
    additionalProperties: false,
  },
  async handler(args, commands) {
    const value = args.enabled;
    const enabled =
      value === true || value === "true"
        ? true
        : value === false || value === "false"
          ? false
          : undefined;
    if (enabled === undefined) throw new Error("enabled must be true or false");
    await commands.setAutomationsEnabled(enabled);
    return {
      text: enabled ? "Automations are on." : "Automations are off.",
      details: { enabled },
    };
  },
};

const automationsCheck: OpDefinition = {
  name: "automations_check",
  title: "Dry run: what the current automations would do over recorded events",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string" },
      replay: { type: "string" },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const taskId = str(args, "task");
    const replayFrom = str(args, "replay");
    const result = await commands.automationsCheck({
      ...(taskId ? { taskId } : {}),
      ...(replayFrom ? { replayFrom } : {}),
    });
    const lines = result.plans.map(
      (plan) =>
        `${plan.eventTime} ${plan.outcome} ${plan.action}${plan.with ? ` ${JSON.stringify(plan.with)}` : ""}${plan.taskId ? ` task/${plan.taskId}` : ""} because ${plan.eventType} matched automation ${plan.ruleId} (${plan.file}:${plan.line})${plan.detail ? ` (${plan.detail})` : ""}`,
    );
    const warnings = result.warnings.map((warning) => `! ${warning}`);
    return {
      text: [
        `Replayed ${result.events} event${result.events === 1 ? "" : "s"}; ${result.plans.length} action${result.plans.length === 1 ? "" : "s"} would run.`,
        ...lines,
        ...warnings,
      ].join("\n"),
      details: result,
    };
  },
};

const addonsList: OpDefinition = {
  name: "addons_list",
  title: "Built-in sources and installed addons",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args, commands) {
    const addons = await commands.listAddons();
    const text = addons
      .map((addon) => {
        const flags = [
          addon.builtin ? "built-in" : undefined,
          addon.loaded ? undefined : "skipped",
        ]
          .filter(Boolean)
          .join(", ");
        const sources = addon.sources.map((source) => source.id).join(", ");
        const problems = addon.problems.map((problem) => `  ! ${problem}`);
        return [
          `${addon.name} ${addon.version}${flags ? ` (${flags})` : ""}${sources ? `  sources: ${sources}` : ""}`,
          ...problems,
        ].join("\n");
      })
      .join("\n");
    return { text: text || "No addons.", details: { addons } };
  },
};

const taskHold: OpDefinition = {
  name: "task_hold",
  title:
    "Put a task on hold (PR care sends no nudges and makes no moves) or release it",
  inputSchema: {
    type: "object",
    properties: { task: { type: "string" }, hold: { type: "boolean" } },
    required: ["task", "hold"],
    additionalProperties: false,
  },
  async handler(args, commands) {
    const taskId = str(args, "task");
    if (!taskId) throw new Error("task is required");
    const value = args.hold;
    const hold =
      value === true || value === "true"
        ? true
        : value === false || value === "false"
          ? false
          : undefined;
    if (hold === undefined) throw new Error("hold must be true or false");
    const task = await commands.setTaskHold(taskId, hold);
    return {
      text: hold
        ? `"${task.title}" is on hold: PR care leaves it alone.`
        : `"${task.title}" is no longer on hold.`,
      details: { taskId: task.id, hold: task.hold === true },
    };
  },
};

/** The calling task, or a clear error when the caller is not a task session. */
function callerTask(caller: ToolCaller, op: string): string {
  if (!caller.taskId) {
    throw new Error(
      `${op} must run inside a Harbormaster task session (HARBORMASTER_TASK_ID is not set)`,
    );
  }
  return caller.taskId;
}

const openUrl: OpDefinition = {
  name: "open_url",
  title:
    "Open a loopback URL in the calling task's Harbormaster tab (the agent's browser handler)",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string" },
      source: { type: "string", enum: ["plannotator", "browser"] },
    },
    required: ["url"],
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const url = str(args, "url");
    if (!url) throw new Error("url is required");
    const source = str(args, "source");
    if (source && source !== "plannotator" && source !== "browser") {
      throw new Error("source must be plannotator or browser");
    }
    const taskId = callerTask(caller, "open_url");
    await commands.openTaskUrl({
      taskId,
      url,
      ...(source ? { source: source as "plannotator" | "browser" } : {}),
    });
    return { text: `Opened ${url} in Harbormaster`, details: { taskId, url } };
  },
};

const turnBoundary: OpDefinition = {
  name: "turn_boundary",
  title:
    "Report the calling task's turn boundary from its agent's lifecycle hook (stop / prompt / tool)",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["stop", "prompt", "tool"] },
    },
    required: ["kind"],
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const kind = str(args, "kind");
    if (kind !== "stop" && kind !== "prompt" && kind !== "tool") {
      throw new Error("kind must be stop, prompt or tool");
    }
    const taskId = callerTask(caller, "turn_boundary");
    await commands.reportTurnBoundary(taskId, { kind });
    return {
      text: `Turn boundary ${kind} recorded`,
      details: { taskId, kind },
    };
  },
};

const sessionStart: OpDefinition = {
  name: "session_start",
  title:
    "Bind the calling task to the session its agent just started (a session-start hook: the session id and transcript file)",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { type: "string" },
      sessionPath: { type: "string" },
    },
    required: ["sessionId", "sessionPath"],
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const sessionId = str(args, "sessionId");
    const sessionPath = str(args, "sessionPath");
    if (!sessionId || !sessionPath) {
      throw new Error("sessionId and sessionPath are required");
    }
    const taskId = callerTask(caller, "session_start");
    const recorded = await commands.recordTaskSession(taskId, {
      sessionId,
      sessionPath,
    });
    return {
      text: recorded
        ? `Session ${sessionId} recorded for task ${taskId}`
        : `Session ${sessionId} not recorded (the task is bound to another session)`,
      details: { taskId, sessionId, recorded },
    };
  },
};

const hookPresence: OpDefinition = {
  name: "hook_presence",
  title:
    "Report the calling task's presence from its agent's lifecycle hook (a harness that reports no status on its terminal: start / prompt / tool / stop)",
  inputSchema: {
    type: "object",
    properties: {
      event: { type: "string", enum: ["start", "prompt", "tool", "stop"] },
      status: { type: "string" },
      generation: { type: "string" },
    },
    required: ["event"],
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const event = str(args, "event");
    if (
      event !== "start" &&
      event !== "prompt" &&
      event !== "tool" &&
      event !== "stop"
    ) {
      throw new Error("event must be start, prompt, tool or stop");
    }
    const status = str(args, "status");
    const generation = str(args, "generation");
    const taskId = callerTask(caller, "hook_presence");
    await commands.reportHookPresence(taskId, {
      event,
      ...(status ? { status } : {}),
      ...(generation ? { generation } : {}),
    });
    return {
      text: `Hook presence ${event} recorded`,
      details: { taskId, event },
    };
  },
};

const turnUsage: OpDefinition = {
  name: "turn_usage",
  title:
    "Record one turn's token usage reported by the calling task's agent hook (a harness that writes none into its transcript)",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { type: "string" },
      generation: { type: "string" },
      model: { type: "string" },
      input: { type: "integer", minimum: 0 },
      output: { type: "integer", minimum: 0 },
      cacheRead: { type: "integer", minimum: 0 },
      cacheWrite: { type: "integer", minimum: 0 },
    },
    required: ["sessionId", "generation"],
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const sessionId = str(args, "sessionId");
    const generation = str(args, "generation");
    if (!sessionId || !generation) {
      throw new Error("sessionId and generation are required");
    }
    const taskId = callerTask(caller, "turn_usage");
    const count = (key: string) => {
      const value = Number(args[key] ?? 0);
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    };
    await commands.recordTurnUsage(taskId, {
      sessionId,
      generation,
      model: str(args, "model") ?? "unknown",
      input: count("input"),
      output: count("output"),
      cacheRead: count("cacheRead"),
      cacheWrite: count("cacheWrite"),
    });
    return {
      text: `Turn usage recorded for session ${sessionId}`,
      details: { taskId, sessionId, generation },
    };
  },
};

const requestReview: OpDefinition = {
  name: "request_review",
  title:
    "Start a Plannotator code review in the calling task's session (default: its PR, else local changes)",
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", enum: ["local", "pr"] },
      task: { type: "string" },
    },
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const target = str(args, "target");
    if (target && target !== "local" && target !== "pr") {
      throw new Error("target must be local or pr");
    }
    const taskId = str(args, "task") ?? callerTask(caller, "request_review");
    const result = await commands.requestReview({
      taskId,
      ...(target ? { target: target as "local" | "pr" } : {}),
    });
    return {
      text: `Sent ${JSON.stringify(result.command)} to task ${taskId}`,
      details: { taskId, ...result },
    };
  },
};

/** A task's target environment as one line: the override, else the PR's tag. */
export function formatTargetEnvironment(task: Task): string {
  const override = task.targetEnvironment;
  const fromPr = task.pr?.targetEnvironment;
  if (override) {
    const pr = fromPr && fromPr !== override ? `; the PR says ${fromPr}` : "";
    return `Task ${task.id}: target environment ${override} (set on the task${pr})`;
  }
  if (fromPr) {
    return `Task ${task.id}: target environment ${fromPr} (from the PR's target-env tag)`;
  }
  return `Task ${task.id}: no target environment (deploys through the whole pipeline)`;
}

const targetEnv: OpDefinition = {
  name: "target_env",
  title:
    "Show, set or clear where a task's deployment ends (its target environment; none = no deployment after merge)",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string" },
      env: {
        type: "string",
        description:
          "An environment id or alias of the task's repository, production / pre / staging, or none",
      },
      clear: { type: "boolean" },
    },
    additionalProperties: false,
  },
  async handler(args, commands, caller) {
    const taskId = str(args, "task") ?? callerTask(caller, "target_env");
    const env = str(args, "env");
    const clear = args.clear === true || args.clear === "true";
    if (env && clear) throw new Error("pass env or clear, not both");
    const task =
      env || clear
        ? await commands.setTaskTargetEnvironment(taskId, env ?? null)
        : await commands.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return {
      text: formatTargetEnvironment(task),
      details: {
        taskId,
        targetEnvironment: task.targetEnvironment ?? null,
        pullRequestTargetEnvironment: task.pr?.targetEnvironment ?? null,
      },
    };
  },
};

/** One `usage` row as a text line: tokens, `~$` (estimate, labelled), status, task. */
export function formatUsageLine(row: TaskUsageRow): string {
  const { usage } = row;
  const tokens =
    usage.status === "ready"
      ? `${formatTokenCount(totalTokens(usage.totals))} tok`
      : usage.status === "pending"
        ? "pending"
        : `unavailable${usage.reason ? ` (${usage.reason})` : ""}`;
  const cost =
    usage.cost !== undefined
      ? `  ~$${usage.cost.toFixed(2)} est. by ${usage.costSource ?? "harness"}`
      : "";
  const subtasks = row.subtaskUsage
    ? `  incl. ${row.subtaskUsage.count} subtask${row.subtaskUsage.count === 1 ? "" : "s"} (${formatTokenCount(totalTokens(row.subtaskUsage))} tok)`
    : "";
  return `${tokens}${cost}  ${row.harness}  ${row.taskId}  ${row.title}${subtasks}`;
}

const jiraList: OpDefinition = {
  name: "jira_list",
  title:
    "Open Jira tickets (assigned to you, not Done, plus keys linked from tasks)",
  inputSchema: {
    type: "object",
    properties: {
      refresh: {
        type: "boolean",
        description: "Bypass the in-memory cache and read Jira again",
      },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const refresh = args.refresh === true || args.refresh === "true";
    const result = await commands.listJiraTickets(
      refresh ? { refresh: true } : {},
    );
    const rows = result.rows ?? [];
    const line = (row: (typeof rows)[number]) =>
      `${row.key}\t${row.status}\t${row.summary}`;
    return {
      text:
        result.status === "ok"
          ? rows.length
            ? rows.map(line).join("\n")
            : "No open Jira tickets."
          : (result.message ?? "Could not list Jira tickets."),
      details: result,
    };
  },
};

const usageList: OpDefinition = {
  name: "usage",
  title:
    "Per-task token usage (docs/costs.md), most tokens first; $ only where the agent recorded an estimate",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "ISO time or YYYY-MM-DD" },
      to: { type: "string", description: "ISO time or YYYY-MM-DD" },
      repository: { type: "string" },
      harness: { type: "string" },
      model: { type: "string" },
      includeArchived: { type: "boolean" },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const raw = args.includeArchived;
    const includeArchived = raw === true || raw === "true";
    if (
      raw !== undefined &&
      raw !== null &&
      typeof raw !== "boolean" &&
      raw !== "true" &&
      raw !== "false"
    ) {
      throw new Error("includeArchived must be a boolean");
    }
    const query: TaskUsageQuery = {};
    for (const key of [
      "from",
      "to",
      "repository",
      "harness",
      "model",
    ] as const) {
      const value = str(args, key);
      if (value) query[key] = value;
    }
    if (includeArchived) query.includeArchived = true;
    const rows = await commands.listTaskUsage(query);
    return {
      text: rows.length
        ? rows.map(formatUsageLine).join("\n")
        : "No task usage recorded.",
      details: { rows },
    };
  },
};

const usageRefresh: OpDefinition = {
  name: "usage_refresh",
  title: "Recompute one task's token usage from its session files",
  inputSchema: {
    type: "object",
    properties: { task: { type: "string" } },
    required: ["task"],
    additionalProperties: false,
  },
  async handler(args, commands) {
    const taskId = str(args, "task");
    if (!taskId) throw new Error("task is required");
    const usage = await commands.refreshTaskUsage(taskId);
    return {
      text: usage
        ? `Task ${taskId}: ${usage.status === "ready" ? `${formatTokenCount(totalTokens(usage.totals))} tokens` : usage.status}`
        : `Task ${taskId}: no session recorded yet`,
      details: { taskId, ...(usage ? { usage } : {}) },
    };
  },
};

const importPrOps: OpDefinition = {
  name: "import_pr_ops",
  title: "Import unfinished PR Ops tasks and open escalations (one-time)",
  inputSchema: {
    type: "object",
    properties: {
      state: {
        type: "string",
        description:
          "Absolute path to PR Ops state.json (default: PR_OPS_HOME)",
      },
      dryRun: { type: "boolean" },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const statePath = str(args, "state");
    const dryRun = args.dryRun === true;
    const result = await commands.importPrOps({
      ...(statePath ? { statePath } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    });
    return { text: formatImportPrOpsText(result), details: result };
  },
};

/** Every operation, in display order. */
const doctor: OpDefinition = {
  name: "doctor",
  title:
    "Read-only setup self-check: tools, agents, state files, repositories, disk, socket, PATH",
  inputSchema: {
    type: "object",
    properties: {
      loginShellPath: {
        type: "string",
        description:
          "The caller's shell PATH, compared with the PATH the app resolves commands on",
      },
      probeAllRemotes: {
        type: "boolean",
        description:
          "Probe every repository's remote (default: only repositories with an active task)",
      },
    },
    additionalProperties: false,
  },
  async handler(args, commands) {
    const loginShellPath = str(args, "loginShellPath");
    const probeAllRemotes = args.probeAllRemotes;
    if (probeAllRemotes !== undefined && typeof probeAllRemotes !== "boolean") {
      throw new Error("probeAllRemotes must be a boolean");
    }
    const report = await commands.doctor({
      ...(loginShellPath ? { loginShellPath } : {}),
      ...(probeAllRemotes ? { probeAllRemotes: true } : {}),
    });
    return { text: formatDoctorReport(report), details: report };
  },
};

export const OPS_CATALOG: readonly OpDefinition[] = [
  inboxList,
  inboxResolve,
  events,
  automationsList,
  automationsEnable,
  automationsCheck,
  addonsList,
  taskHold,
  doctor,
  openUrl,
  turnBoundary,
  sessionStart,
  hookPresence,
  turnUsage,
  requestReview,
  targetEnv,
  jiraList,
  usageList,
  usageRefresh,
  importPrOps,
];

/**
 * The pre-rename op names, accepted for one release (docs/automations.md
 * A16): skills, scripts and older `harbormaster` binaries may still send them.
 */
export const OP_ALIASES: Readonly<Record<string, string>> = {
  rules_list: "automations_list",
  rules_enable: "automations_enable",
  rules_check: "automations_check",
};

/** Runs one operation against the command API. */
export async function dispatchOpCall(
  commands: CoreCommands,
  name: string,
  args: unknown,
  caller: ToolCaller = {},
): Promise<ToolResult> {
  const resolved = Object.hasOwn(OP_ALIASES, name)
    ? (OP_ALIASES[name] ?? name)
    : name;
  const op = OPS_CATALOG.find((candidate) => candidate.name === resolved);
  if (!op) {
    throw new Error(
      `Unknown operation "${name}". Available: ${OPS_CATALOG.map((o) => o.name).join(", ")}`,
    );
  }
  const record =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  return op.handler(record, commands, caller);
}
