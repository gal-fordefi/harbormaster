// The agent tool catalog (decision #18, docs/release-plan.md "Tools: one
// catalog, two faces"): every tool an agent session can call, defined ONCE.
// Two thin clients expose it without hand-rolling a subset: `harbormaster
// mcp` (an MCP stdio server) and the `harbormaster <tool>` CLI, both
// forwarding over the app's local socket (see `transport/`), where
// `dispatchToolCall` runs the handler against the command API.
//
// Caller identity (which task is calling) is NEVER a tool argument: it comes
// from the calling process's environment (`HARBORMASTER_TASK_ID`,
// `HARBORMASTER_SESSION_ID`, set by the harness adapter's launch spec) and
// travels as `ToolCaller` next to the arguments.

import type { CoreCommands, LaunchTaskInput } from "../contracts/commands.js";
import type { ImportItemSelection } from "../contracts/import.js";
import {
  buildChildStatusEntry,
  countActiveTasks,
  formatChildStatusText,
} from "./child-status.js";
import {
  formatImportListText,
  formatImportResultText,
  formatResumeListText,
  formatResumeResultText,
  formatUndoImportText,
} from "./import-format.js";
import {
  type FormattedInboxMessage,
  formatInboxMessage,
} from "./inbox-format.js";
import {
  buildLaunchResultText,
  isBuiltinLaunchType,
  launchKindOfType,
  launchRepositoryLabel,
  pullRequestMention,
  resolveLaunchRepository,
  resolveLaunchType,
  resolveLaunchTypeId,
} from "./launch-repository.js";
import {
  deriveMessageSender,
  formatTaskSearchText,
  placeSearchResults,
  resolveAttachmentPaths,
} from "./task-search.js";

/** Who is calling, from the calling process's environment (never from tool arguments). */
export interface ToolCaller {
  /** The task whose session is calling; absent for a plain (non-task) session. */
  taskId?: string;
  /** The harness session id the launch spec assigned. */
  sessionId?: string;
  /** The caller's working directory (relative attachment paths resolve against it). */
  cwd?: string;
}

/** A JSON Schema object describing a tool's arguments. */
export interface ToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

/** What a tool call hands back: agent-facing text plus structured details. */
export interface ToolResult {
  text: string;
  details?: unknown;
}

export interface ToolContext {
  commands: CoreCommands;
  caller: ToolCaller;
}

export interface ToolDefinition {
  /** Stable snake_case name (MCP tool name and CLI subcommand). */
  name: string;
  /** Short human title. */
  title: string;
  description: string;
  inputSchema: ToolInputSchema;
  handler(
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolResult>;
}

/** What `inbox_claim` returns in `details`. */
export interface InboxClaimDetails {
  messages: FormattedInboxMessage[];
}

// --- argument readers -------------------------------------------------------

function readString(
  args: Record<string, unknown>,
  key: string,
  required: true,
): string;
function readString(
  args: Record<string, unknown>,
  key: string,
  required?: false,
): string | undefined;
function readString(
  args: Record<string, unknown>,
  key: string,
  required = false,
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw new Error(`${key} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

function readEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  required: boolean,
): T | undefined {
  const value = required ? readString(args, key, true) : readString(args, key);
  if (value === undefined) return undefined;
  if (!allowed.includes(value as T)) {
    throw new Error(`${key} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function readBoolean(
  args: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function readStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${key} must be an array of strings`);
  }
  return value as string[];
}

function readStringMap(
  args: Record<string, unknown>,
  key: string,
): Record<string, string> {
  const value = args[key];
  if (value === undefined || value === null) return {};
  if (
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value as object).some((item) => typeof item !== "string")
  ) {
    throw new Error(`${key} must be an object of strings`);
  }
  return value as Record<string, string>;
}

function requireTaskCaller(caller: ToolCaller, tool: string): string {
  if (!caller.taskId) {
    throw new Error(
      `${tool} is only available inside a Harbormaster task session.`,
    );
  }
  return caller.taskId;
}

// --- the catalog -----------------------------------------------------------

const reportStatus: ToolDefinition = {
  name: "report_status",
  title: "Harbormaster report status",
  description:
    "Report the terminal outcome of this Harbormaster task run. Call this as your FINAL action when working autonomously: status 'done' with a one-line summary of what was delivered, or 'blocked' with the concrete blocker. If this task has a parent, this also notifies it with your summary, so do not send a separate send_to_task \"I'm done\" message. If this task launched child tasks, call subtask_status first and name any child still waiting on the user in your summary. The session stays open after this call (it is not ended): the user sees your task as 'your move'. Only valid inside a session linked to a Harbormaster task.",
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["done", "blocked"],
        description:
          "done = objective delivered; blocked = cannot proceed without help",
      },
      note: {
        type: "string",
        description:
          "One-line summary (done) or the concrete blocker (blocked)",
      },
    },
    required: ["status"],
    additionalProperties: false,
  },
  async handler(args, { commands, caller }) {
    const taskId = requireTaskCaller(caller, "report_status");
    const status = readEnum(args, "status", ["done", "blocked"] as const, true);
    if (!status) throw new Error("status is required");
    const note = readString(args, "note")?.trim() || undefined;
    const { parentNotice } = await commands.reportTaskOutcome(taskId, {
      status,
      ...(note ? { note } : {}),
    });
    const recorded = `Recorded ${status}${note ? `: ${note}` : ""}`;
    if (!parentNotice) return { text: recorded };
    return {
      text: parentNotice.notified
        ? `${recorded}\nYour parent task was notified.`
        : `${recorded}\nYour parent task was not notified: ${parentNotice.reason}`,
      details: { parentNotice },
    };
  },
};

const proposeCommit: ToolDefinition = {
  name: "propose_commit",
  title: "Harbormaster propose commit",
  description:
    'Propose the commit message for your STAGED changes when this task\'s repository uses the "I sign and push" commit policy (your kickoff contract says so): stage with `git add` first and never run `git commit` or `git push` yourself. The user reviews the staged diff and message in the Harbormaster inbox and signs & pushes it; the draft pull request opens after the push. Calling it again replaces the earlier proposal. Then finish with report_status as usual. Only valid inside a Harbormaster task session.',
  inputSchema: {
    type: "object",
    properties: {
      message: {
        type: "string",
        description:
          "The full commit message: a short subject line, a blank line, then the body.",
      },
    },
    required: ["message"],
    additionalProperties: false,
  },
  async handler(args, { commands, caller }) {
    const taskId = requireTaskCaller(caller, "propose_commit");
    const message = readString(args, "message", true);
    const result = await commands.proposeCommit(taskId, { message });
    const { files, insertions, deletions } = result.staged;
    return {
      text: `Proposed a commit of ${files} staged file${files === 1 ? "" : "s"} (+${insertions} -${deletions}) on ${result.branch}. The user signs and pushes it from the inbox; do not commit or push yourself.`,
      details: result,
    };
  },
};

const launchTask: ToolDefinition = {
  name: "launch_task",
  title: "Harbormaster launch task",
  description:
    'Launch a new Harbormaster task that starts running immediately in the background, in its own git worktree/branch and its own session, never in this one. `type` is the kind of work, the same choice as the app\'s "+ New task" menu: "development" (default) gets its own branch and worktree, "review" works on an existing pull request, "chat" runs in place with no worktree; a user-defined type id also works. To review or continue an EXISTING pull request, ALWAYS pass pullRequest (with type "review" to review it): without it the task gets a fresh branch off the default branch, never sees the PR\'s code, and is not linked to the PR on the board. `relation` is REQUIRED with no default; choose explicitly every time: "child" ONLY when the work is part of / depends on the current task (nested under it on the board; poll it with subtask_status; tasks can nest only up to the user\'s max nesting depth, and a launch from a task already at that depth is refused, so then do the work yourself or launch a standalone task); "standalone" for an independent fix, a different repository, or an unrelated follow-up that parts ways from this one. A "child" requires calling this from a Harbormaster task session. The launch is QUEUED: it starts in the background once the Harbormaster app picks it up, so never assume the work has begun. Call this tool once per task; call it again (with a fresh prompt) to launch several.',
  inputSchema: {
    type: "object",
    properties: {
      relation: {
        type: "string",
        enum: ["child", "standalone"],
        description:
          'No default: "child" only when the work is part of / depends on the current task; "standalone" for independent fixes, other repositories, or unrelated follow-ups.',
      },
      type: {
        type: "string",
        description:
          '"development" (default): its own branch + worktree, ending in a draft PR (or, with pullRequest, pushing to that existing PR as its author). "review": works on an existing pull request (pullRequest required), checked out in its own worktree; as reviewer it never commits, pushes or opens a PR. "chat": no worktree, runs in place in the repository\'s primary checkout or the folder (edits land there directly); no pullRequest. Any other value is the id of a user-defined type, which launches the way its folder setup says (its own worktree, a PR checkout, or in place).',
      },
      mode: {
        type: "string",
        enum: ["task", "review", "chat"],
        description:
          'Deprecated alias of type, read only when type is absent ("task" = "development"); it will be removed in a later release.',
      },
      pullRequest: {
        type: "string",
        description:
          'For type "review" (required) or "development" (continue that PR as its author): a PR URL (https://github.com/org/repo/pull/12; it also supplies repository when omitted) or a PR number together with repository. "none" = the prompt only mentions a PR and this is new work (a launch naming a PR without pullRequest is refused). To review a PR, prefer review_pull_request.',
      },
      role: {
        type: "string",
        enum: ["author", "reviewer"],
        description:
          'With pullRequest: "reviewer" (review only: never commit, push or open a PR) or "author". Type "review" defaults from GitHub (whether you authored the PR); type "development" is always "author".',
      },
      title: { type: "string", description: "Short task title for the board." },
      prompt: {
        type: "string",
        description:
          "Self-sufficient instructions for the launched agent: it starts a fresh session with no other context than this prompt (and, for a child, the launching task's title/id).",
      },
      repository: {
        type: "string",
        description:
          'Required unless pullRequest is a PR URL. "none" for no repository (a scratch task), a discovered repository id (e.g. "github.com/org/repo") or its unique short name, a registered folder\'s name or absolute path (a git folder gets a worktree, a plain folder runs in place), or a git clone URL to clone a new one.',
      },
      baseBranch: {
        type: "string",
        enum: ["default", "parent"],
        description:
          '"parent" (stacked work, off the parent\'s branch) is only valid for a "child" launched in the SAME repository as its parent, once the parent has a branch; never for "standalone". Omit or use "default" to branch off the repository\'s default branch.',
      },
      model: {
        type: "string",
        description:
          "Provider/model override for this task's first session; falls back to the configured default, then the harness default.",
      },
      harness: {
        type: "string",
        description:
          'Agent id to run the task on: a built-in agent or a configured custom agent (an unknown id fails with the list of available ones). Omit to use the launching task\'s agent for a "child", else the repository/app default.',
      },
      bypassPermissions: {
        type: "boolean",
        description:
          "Whether the launched agent skips its permission prompts (background tasks do by default; the repository or app setting decides when omitted). Pass false to keep the prompts.",
      },
    },
    required: ["relation", "title", "prompt"],
    additionalProperties: false,
  },
  handler: (args, context) => launchFromArgs(args, context, "launch_task"),
};

async function launchFromArgs(
  args: Record<string, unknown>,
  { commands, caller }: ToolContext,
  tool: "launch_task" | "review_pull_request",
): Promise<ToolResult> {
  const relation = readEnum(
    args,
    "relation",
    ["child", "standalone"] as const,
    true,
  );
  if (!relation) throw new Error("relation is required");
  const title = readString(args, "title", true);
  const prompt = readString(args, "prompt", true);
  // `type` wins; the deprecated `mode` alias is read only when it is absent.
  const typeArg = readString(args, "type");
  const modeArg = readEnum(
    args,
    "mode",
    ["task", "review", "chat"] as const,
    false,
  );
  const typeId = resolveLaunchTypeId({ type: typeArg, mode: modeArg });
  // Neither given: core derives the type from what the launch binds (a
  // repository-less scratch task is a Chat, docs/automations.md "Accepted
  // implementation deviations"), so only an explicit choice is sent.
  const explicitType = Boolean(typeArg?.trim() || modeArg);
  const kind = launchKindOfType(
    typeId,
    isBuiltinLaunchType(typeId) ? [] : await commands.listTaskTypes(),
  );
  const pullRequestArg = readString(args, "pullRequest");
  const mentioned =
    tool === "launch_task" && !pullRequestArg && kind !== "chat"
      ? pullRequestMention(title, prompt)
      : undefined;
  if (mentioned) {
    throw new Error(
      `This launch names pull request ${mentioned} but passes no pullRequest, so the task would get a fresh branch off the default branch, never see the PR's code, and show no PR link. To review it, call review_pull_request (pullRequest: "${mentioned}"). To continue it as its author, pass pullRequest. If the task only mentions the PR and is new work, pass pullRequest: "none".`,
    );
  }
  if (tool === "review_pull_request" && kind !== "review") {
    throw new Error(
      `review_pull_request launches a type that works on a pull request ("review" or a user type with a PR checkout); "${typeId}" does not. Use launch_task for it.`,
    );
  }
  const resolvedType = resolveLaunchType({
    kind,
    type: typeId,
    repository: readString(args, "repository"),
    pullRequest: pullRequestArg,
    role: readEnum(args, "role", ["author", "reviewer"] as const, false),
  });
  const baseBranch = readEnum(
    args,
    "baseBranch",
    ["default", "parent"] as const,
    false,
  );
  const model = readString(args, "model")?.trim() || undefined;
  const harness = readString(args, "harness")?.trim() || undefined;
  const bypassPermissions = readBoolean(args, "bypassPermissions");
  const fromTaskId = caller.taskId;
  if (relation === "child" && !fromTaskId) {
    throw new Error(
      "child requires launching from a Harbormaster task session",
    );
  }
  const [repositories, locations] = await Promise.all([
    commands.listRepositories(),
    commands.listLocations(),
  ]);
  const repository = resolveLaunchRepository(
    resolvedType.repository,
    repositories,
    locations,
  );
  const input: LaunchTaskInput = {
    relation,
    ...(fromTaskId ? { fromTaskId } : {}),
    title,
    prompt,
    repository,
    ...(explicitType ? { type: typeId } : {}),
    ...(resolvedType.inPlace ? { inPlace: true } : {}),
    ...(resolvedType.pullRequest !== undefined
      ? { pullRequest: resolvedType.pullRequest }
      : {}),
    ...(resolvedType.role ? { role: resolvedType.role } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(model ? { model } : {}),
    ...(harness ? { harness } : {}),
    ...(bypassPermissions !== undefined ? { bypassPermissions } : {}),
  };
  const task = await commands.launchTask(input);
  return {
    text: buildLaunchResultText({
      title: task.title,
      id: task.id,
      relation,
      repositoryLabel: launchRepositoryLabel(repository),
    }),
    details: { task },
  };
}

const reviewPullRequest: ToolDefinition = {
  name: "review_pull_request",
  title: "Harbormaster review pull request",
  description:
    'Launch a Harbormaster task that REVIEWS an existing pull request: the PR\'s head is checked out in its own worktree, the board card links the PR, and the reviewer never commits, pushes or opens a PR. Use this (not launch_task) whenever the work is reviewing a PR. Starts in the background like launch_task; poll a "child" with subtask_status.',
  inputSchema: {
    type: "object",
    properties: {
      pullRequest: {
        type: "string",
        description:
          "The PR to review: its URL (https://github.com/org/repo/pull/12; it also supplies the repository), or its number together with repository.",
      },
      prompt: {
        type: "string",
        description:
          "Self-sufficient review instructions (scope, focus, what to report back): the reviewer starts a fresh session with only this.",
      },
      title: {
        type: "string",
        description: 'Short board title. Default: "Review PR #<number>".',
      },
      type: {
        type: "string",
        description:
          'Default "review". Only a user-defined type that checks out a pull request is accepted instead; "development" and "chat" are refused (use launch_task).',
      },
      relation: {
        type: "string",
        enum: ["child", "standalone"],
        description:
          'Default "child" from a Harbormaster task session (nested under it, polled with subtask_status), else "standalone".',
      },
      repository: {
        type: "string",
        description: "Only with a PR number: the repository it belongs to.",
      },
      role: {
        type: "string",
        enum: ["reviewer", "author"],
        description:
          'Default "reviewer", also for your own PR: review only, on a detached checkout of the PR head (never the branch, which another task may hold). "author" continues the PR instead (it can commit and push); use launch_task with pullRequest for that.',
      },
      model: {
        type: "string",
        description: "Provider/model override for the reviewer's session.",
      },
      harness: {
        type: "string",
        description:
          "Agent id to run the review on (a built-in or configured custom agent). Default: the launching task's agent for a child.",
      },
      bypassPermissions: {
        type: "boolean",
        description:
          "Whether the reviewer skips its permission prompts (background tasks do by default).",
      },
    },
    required: ["pullRequest", "prompt"],
    additionalProperties: false,
  },
  handler: (input, context) => {
    const pullRequest = readString(input, "pullRequest", true);
    const number = pullRequest.match(/(\d+)\/?$/)?.[1];
    return launchFromArgs(
      {
        ...input,
        type: readString(input, "type")?.trim() || "review",
        role: readString(input, "role") ?? "reviewer",
        relation:
          readString(input, "relation") ??
          (context.caller.taskId ? "child" : "standalone"),
        title:
          readString(input, "title")?.trim() ||
          (number ? `Review PR #${number}` : "Review PR"),
      },
      context,
      "review_pull_request",
    );
  },
};

const subtaskStatus: ToolDefinition = {
  name: "subtask_status",
  title: "Harbormaster subtask status",
  description:
    'List this task\'s DIRECT child tasks (launched with relation "child"; not grandchildren): title, id, type, stage (and its phase: Backlog / In progress / Waiting / Done, plus "dropped" when a Done task was dropped), PR info when opened, run state (queued / interrupted / running / your move / not running), the reported outcome, how many tasks below that child (any depth) are not Done yet (e.g. "2 tasks below not done yet"), and the question a child is waiting on the user to answer ("waiting on the user"). A child with tasks of its own tracks those itself: call subtask_status from that child\'s session. Check it before report_status and name any such child in your summary. Only valid inside a Harbormaster task session.',
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args, { commands, caller }) {
    const taskId = requireTaskCaller(caller, "subtask_status");
    const [children, types] = await Promise.all([
      commands.listChildren(taskId),
      commands.listTaskTypes(),
    ]);
    const entries = await Promise.all(
      children.map(async (child) =>
        buildChildStatusEntry(
          child,
          await commands.getPresence(child.id),
          countActiveTasks(await commands.listDescendants(child.id)),
          types,
        ),
      ),
    );
    return {
      text: formatChildStatusText(entries),
      details: { children: entries },
    };
  },
};

const findTasks: ToolDefinition = {
  name: "find_tasks",
  title: "Harbormaster find tasks",
  description:
    'Find Harbormaster tasks by plain words (title, repository, branch, PR number like #412, or id prefix; every word must match). Use it to resolve a task the user names to its exact id before send_to_task. Each match shows id, title, type, stage (and its phase: Backlog / In progress / Waiting / Done, plus "dropped" when a Done task was dropped), run state, relation to this task (self / parent / child / sibling / unrelated), whether a message from this task would be "direct" (delivered at once) or "needs approval" (waits for the user), and repository/branch/PR when present. Finished (Done) tasks are left out unless includeDone is true.',
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Plain words to match, e.g. a title fragment or PR number.",
      },
      includeDone: {
        type: "boolean",
        description: "Also search Done tasks (default false).",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async handler(args, { commands, caller }) {
    const query = readString(args, "query", true);
    const includeDone = readBoolean(args, "includeDone");
    const results = await commands.findTasks(query, {
      ...(caller.taskId ? { fromTaskId: caller.taskId } : {}),
      ...(includeDone ? { includeDone: true } : {}),
    });
    const entries = placeSearchResults(results, await commands.listTaskTypes());
    return {
      text: formatTaskSearchText(entries, query),
      details: { results: entries },
    };
  },
};

const sendToTask: ToolDefinition = {
  name: "send_to_task",
  title: "Harbormaster send to task",
  description:
    'Send a message to another Harbormaster task\'s agent. taskId must be an EXACT task id (use find_tasks first; never guess). Whether the message is delivered at once or waits for the user\'s approval depends on the user\'s setting (and any pair they allowed), not on anything you choose: find_tasks marks each task "direct" or "needs approval" for you, and a message to your own parent or child is always direct. Send approval-route messages ONLY when the user explicitly asked you to; any send from a plain non-task session needs approval. The result says plainly whether the message was "delivered" or is "waiting for the user\'s approval". mode: "steer" lands after the target\'s current step (use for corrections); "followUp" lands after the target finishes its current work (the default for questions to your parent). When you ask your PARENT a question and end your turn to wait for the answer, set expectsReply: true (it then shows you as waiting on your parent); omit it for reports and results ("done, here is the PR"), which need no answer. Do not poll for a reply. attachments are file paths (e.g. pasted screenshots) that are copied and, for images, shown to the target; everything else is text only.',
  inputSchema: {
    type: "object",
    properties: {
      taskId: {
        type: "string",
        description:
          "Exact id of the target task (from find_tasks, launch_task or subtask_status).",
      },
      message: { type: "string", description: "The message text." },
      mode: {
        type: "string",
        enum: ["steer", "followUp"],
        description:
          "steer = after the target's current step (corrections); followUp = after it finishes its current work. Default: steer to a child, followUp to your parent or any other task.",
      },
      expectsReply: {
        type: "boolean",
        description:
          "true when this is a question you will end your turn to wait on; leave out (false) for reports and results. Default false.",
      },
      attachments: {
        type: "array",
        items: { type: "string" },
        description:
          "File paths to attach (relative paths resolve against the current directory).",
      },
    },
    required: ["taskId", "message"],
    additionalProperties: false,
  },
  async handler(args, { commands, caller }) {
    const targetTaskId = readString(args, "taskId", true);
    const text = readString(args, "message", true);
    const mode = readEnum(args, "mode", ["steer", "followUp"] as const, false);
    const expectsReply = readBoolean(args, "expectsReply");
    const cwd = caller.cwd ?? process.cwd();
    const attachments = resolveAttachmentPaths(
      readStringArray(args, "attachments"),
      cwd,
    );
    const result = await commands.sendTaskMessage({
      from: deriveMessageSender({
        sessionIsTask: !!caller.taskId,
        taskId: caller.taskId,
        cwd,
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
      }),
      targetTaskId,
      text,
      ...(mode ? { mode } : {}),
      ...(expectsReply !== undefined ? { expectsReply } : {}),
      ...(attachments ? { attachments } : {}),
    });
    return {
      text: result.note,
      details: {
        messageId: result.message.id,
        route: result.message.route,
        status: result.message.status,
        willWake: result.willWake,
      },
    };
  },
};

const inboxClaim: ToolDefinition = {
  name: "inbox_claim",
  title: "Harbormaster inbox claim",
  description:
    "Claim this task's pending inbox messages (messages other tasks sent to it), formatted for delivery. Used by the agent's inbox glue (the Pi extension, the Claude Code hooks); agents normally never need to call it. idle=false claims only messages meant to land mid-turn (steer); idle=true (default) claims everything deliverable. Only valid inside a Harbormaster task session.",
  inputSchema: {
    type: "object",
    properties: {
      idle: {
        type: "boolean",
        description:
          "Whether the session is idle (default true): followUps are only claimed when idle.",
      },
    },
    additionalProperties: false,
  },
  async handler(args, { commands, caller }) {
    const taskId = requireTaskCaller(caller, "inbox_claim");
    const idle = readBoolean(args, "idle") ?? true;
    const claimed = await commands.claimInboxMessages(taskId, { idle });
    // The reminder depends on the receiver (this task), not the sender.
    const receiverHasParent =
      claimed.length > 0 &&
      Boolean((await commands.getTask(taskId))?.parentTaskId);
    const messages = await Promise.all(
      claimed.map((message) =>
        formatInboxMessage(
          message,
          (messageId, index) =>
            commands.readMessageAttachment(messageId, index),
          { receiverHasParent },
        ),
      ),
    );
    const details: InboxClaimDetails = { messages };
    return {
      text: messages.map((message) => message.text).join("\n\n---\n\n"),
      details,
    };
  },
};

const IMPORT_WARNING =
  "This brings the USER's existing agent sessions (Claude Code, Codex, Pi, Cursor, herdr workspaces) onto the board as tasks. Only run it when the user asked you to import their existing work.";

const importList: ToolDefinition = {
  name: "import_list",
  title: "Harbormaster import: list existing work",
  description: `List the user's existing agent work that could be imported into Harbormaster, grouped by repository, newest first: one item per folder (worktree or checkout) with its sessions, branch, PR, and why an item is blocked (already on the board, running elsewhere) or hidden. Read-only. ${IMPORT_WARNING} Items are listed for the last 30 days (includeOlder for more); hidden items (tiny sessions, missing folders) only show with includeHidden.`,
  inputSchema: {
    type: "object",
    properties: {
      includeOlder: {
        type: "boolean",
        description: "Also list items last active more than 30 days ago.",
      },
      includeHidden: {
        type: "boolean",
        description:
          "Also show hidden items (tiny sessions, missing folders, ...).",
      },
    },
    additionalProperties: false,
  },
  async handler(args, { commands }) {
    const includeOlder = readBoolean(args, "includeOlder");
    const includeHidden = readBoolean(args, "includeHidden");
    const listing = await commands.listImportCandidates(
      includeOlder ? { includeOlder: true } : {},
    );
    return {
      text: formatImportListText(listing, { includeHidden: !!includeHidden }),
      details: listing,
    };
  },
};

const importApply: ToolDefinition = {
  name: "import_apply",
  title: "Harbormaster import: import existing work as tasks",
  description: `Import items from import_list as tasks (one folder + its sessions = one task; nothing is launched, the session resumes when the user opens the task). ${IMPORT_WARNING} Pass candidateIds (the ids import_list shows) and/or preselected=true (every pre-ticked item). Optional: titles and sessions map a candidateId to a title / the session id to bind (default: the most recent); forks lists candidateIds to import as a fork of their session (for one running elsewhere; not every agent can fork); moveHere lists candidateIds whose session is open in an idle herdr pane: it CLOSES that herdr pane (the user's own terminal pane) and then imports the session, so only pass it when the user asked to move that session. A checkout or plain folder lists one item per session. The result names a batch id for import_undo.`,
  inputSchema: {
    type: "object",
    properties: {
      candidateIds: {
        type: "array",
        items: { type: "string" },
        description: "Candidate ids from import_list.",
      },
      preselected: {
        type: "boolean",
        description: "Also import every pre-ticked candidate.",
      },
      titles: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "candidateId → title.",
      },
      sessions: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "candidateId → session id to bind.",
      },
      forks: {
        type: "array",
        items: { type: "string" },
        description: "candidateIds to import as a fork of their session.",
      },
      moveHere: {
        type: "array",
        items: { type: "string" },
        description:
          "candidateIds to Move here: closes the herdr pane that holds the session (only offered for an idle agent), waits until it let go, then imports the session itself. Never with forks.",
      },
      includeOlder: {
        type: "boolean",
        description: "Resolve ids among items older than 30 days too.",
      },
    },
    additionalProperties: false,
  },
  async handler(args, { commands }) {
    const ids = new Set(readStringArray(args, "candidateIds") ?? []);
    const includeOlder = readBoolean(args, "includeOlder") === true;
    const titles = readStringMap(args, "titles");
    const sessions = readStringMap(args, "sessions");
    const forks = new Set(readStringArray(args, "forks") ?? []);
    const moves = new Set(readStringArray(args, "moveHere") ?? []);
    const listing = await commands.listImportCandidates(
      includeOlder ? { includeOlder: true } : {},
    );
    const all = listing.groups.flatMap((group) => group.candidates);
    if (readBoolean(args, "preselected") === true) {
      for (const candidate of all)
        if (candidate.preselected) ids.add(candidate.id);
    }
    if (ids.size === 0)
      throw new Error("pass candidateIds and/or preselected=true");
    // core's importItems validates every selection (blocked, missing, fork).
    const items: ImportItemSelection[] = [...ids].map((id) => {
      const candidate = all.find((entry) => entry.id === id);
      return {
        candidateId: id,
        sessionId: sessions[id] ?? candidate?.defaultSessionId ?? "",
        title: titles[id]?.trim() || candidate?.title || id,
        ...(forks.has(id) ? { fork: true } : {}),
        ...(moves.has(id) ? { moveHere: true } : {}),
      };
    });
    const result = await commands.importItems({
      items,
      ...(includeOlder ? { includeOlder: true } : {}),
    });
    return { text: formatImportResultText(result), details: result };
  },
};

const RESUME_WARNING =
  "This puts one of the USER's existing conversations (Claude Code, Codex, Pi, Cursor, herdr) on the board as a task bound to resume that session. Only run it when the user asked you to resume a conversation.";

const resumeList: ToolDefinition = {
  name: "resume_list",
  title: "Harbormaster resume: list recent conversations",
  description: `List the user's recent agent conversations, one row per session, newest first (title, folder, agent, age, whether it is running elsewhere or already a task). Read-only. ${RESUME_WARNING} Optional query filters title, folder and agent (case-insensitive); includeOlder lists conversations older than 30 days too.`,
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Only rows whose title, folder or agent contains this text.",
      },
      includeOlder: {
        type: "boolean",
        description:
          "Also list conversations last active more than 30 days ago.",
      },
    },
    additionalProperties: false,
  },
  async handler(args, { commands }) {
    const query = readString(args, "query");
    const includeOlder = readBoolean(args, "includeOlder") === true;
    const listing = await commands.listResumableSessions(
      includeOlder ? { includeOlder: true } : {},
    );
    const needle = query?.trim().toLowerCase();
    const sessions = needle
      ? listing.sessions.filter((row) =>
          [
            row.displayTitle,
            row.title,
            row.folderPath,
            row.groupLabel,
            row.harness,
          ]
            .filter(Boolean)
            .some((text) => (text as string).toLowerCase().includes(needle)),
        )
      : listing.sessions;
    const filtered = { ...listing, sessions };
    return {
      text: formatResumeListText(filtered, { filtered: !!needle }),
      details: filtered,
    };
  },
};

const resumeSession: ToolDefinition = {
  name: "resume_session",
  title: "Harbormaster resume: resume a conversation as a task",
  description: `Create the task for one conversation from resume_list (a linked worktree becomes a Development task, a checkout or plain folder a Chat) bound to resume that exact session, or return the task that already has it. Nothing is launched: tell the user to open the task in Harbormaster to continue. ${RESUME_WARNING} Pass sessionId and optionally candidateId (from resume_list; looked up from the session id when omitted). fork resumes a copy instead (for a session running elsewhere; not every agent can fork). moveHere CLOSES the herdr pane that holds the session (only offered when its agent is idle), waits until it let go, then resumes it; never pass it unless the user asked for that. fork and moveHere cannot be combined.`,
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description: "The session id from resume_list.",
      },
      candidateId: {
        type: "string",
        description: "The candidate id from resume_list (optional).",
      },
      fork: { type: "boolean", description: "Resume a fork of the session." },
      moveHere: {
        type: "boolean",
        description: "Close the herdr pane that holds the session first.",
      },
      includeOlder: {
        type: "boolean",
        description:
          "Resolve the session among conversations older than 30 days too.",
      },
    },
    required: ["sessionId"],
    additionalProperties: false,
  },
  async handler(args, { commands }) {
    const sessionId = readString(args, "sessionId", true);
    const includeOlder = readBoolean(args, "includeOlder") === true;
    let candidateId = readString(args, "candidateId");
    if (!candidateId) {
      const listing = await commands.listResumableSessions(
        includeOlder ? { includeOlder: true } : {},
      );
      const matches = listing.sessions.filter(
        (row) => row.sessionId === sessionId,
      );
      if (matches.length === 0) {
        throw new Error(
          `No conversation with session id ${sessionId}: run resume_list`,
        );
      }
      candidateId = (matches[0] as { candidateId: string }).candidateId;
    }
    const result = await commands.resumeSession({
      candidateId,
      sessionId,
      ...(readBoolean(args, "fork") === true ? { fork: true } : {}),
      ...(readBoolean(args, "moveHere") === true ? { moveHere: true } : {}),
      ...(includeOlder ? { includeOlder: true } : {}),
    });
    return { text: formatResumeResultText(result), details: result };
  },
};

const importUndo: ToolDefinition = {
  name: "import_undo",
  title: "Harbormaster import: undo an import batch",
  description:
    "Undo an import batch (the batch id import_apply printed): tasks not opened or changed since are removed (folders, branches and sessions are never touched); touched ones are kept and listed. Only run it when the user asked to undo an import.",
  inputSchema: {
    type: "object",
    properties: {
      batchId: {
        type: "string",
        description: "The batch id from import_apply.",
      },
    },
    required: ["batchId"],
    additionalProperties: false,
  },
  async handler(args, { commands }) {
    const batchId = readString(args, "batchId", true);
    const result = await commands.undoImport(batchId);
    return { text: formatUndoImportText(result), details: result };
  },
};

const slackDraft: ToolDefinition = {
  name: "slack_draft",
  title: "Harbormaster Slack draft",
  description:
    "Draft a Slack message for the user to approve; this NEVER sends anything. The draft becomes a Priority item in the user's Harbormaster inbox showing where it goes and the exact text, with Send and Dismiss: only the user's Send posts it (as the user, with their Slack token). Pass permalink to reply in that message's thread, or channelId (C…, G… or D…) for a top-level message; inside a task waiting on a Slack thread both may be omitted and the task's thread permalink is used. Write the text exactly as it should appear in Slack (Slack mrkdwn).",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "The message text, exactly as it should be posted.",
      },
      permalink: {
        type: "string",
        description:
          "A Slack message permalink (https://<workspace>.slack.com/archives/<channel>/p<digits>): the draft replies in its thread.",
      },
      channelId: {
        type: "string",
        description:
          "A Slack channel id for a top-level message when there is no permalink.",
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
  async handler(args, { commands, caller }) {
    const text = readString(args, "text", true);
    const permalink = readString(args, "permalink")?.trim() || undefined;
    const channelId = readString(args, "channelId")?.trim() || undefined;
    const { item } = await commands.draftSlackReply({
      text,
      ...(permalink ? { permalink } : {}),
      ...(channelId ? { channelId } : {}),
      ...(caller.taskId ? { taskId: caller.taskId } : {}),
    });
    return {
      text: `Drafted, not sent: the user approves it in the Harbormaster inbox ("${item.title}"). ${item.body?.split("\n", 1)[0] ?? ""}`.trim(),
      details: { inboxItemId: item.id },
    };
  },
};

/** Every tool, in display order. The MCP server and the CLI enumerate exactly this. */
export const TOOL_CATALOG: readonly ToolDefinition[] = [
  reportStatus,
  proposeCommit,
  launchTask,
  reviewPullRequest,
  subtaskStatus,
  findTasks,
  sendToTask,
  inboxClaim,
  importList,
  importApply,
  importUndo,
  resumeList,
  resumeSession,
  slackDraft,
];

export function findTool(name: string): ToolDefinition | undefined {
  return TOOL_CATALOG.find((tool) => tool.name === name);
}

/** Runs one catalog call against the command API; rejects with an agent-actionable message. */
export async function dispatchToolCall(
  commands: CoreCommands,
  name: string,
  args: unknown,
  caller: ToolCaller,
): Promise<ToolResult> {
  const tool = findTool(name);
  if (!tool) {
    throw new Error(
      `Unknown tool "${name}". Available: ${TOOL_CATALOG.map((t) => t.name).join(", ")}`,
    );
  }
  const record =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  return tool.handler(record, { commands, caller });
}
