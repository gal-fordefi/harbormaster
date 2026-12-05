// Electron main process entry — see /AGENTS.md for the fixed UI stack.
import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  readFileSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  join,
  resolve as resolvePath,
} from "node:path";
import { is } from "@electron-toolkit/utils";
import type {
  AutomationsCheckInput,
  BoardColumn,
  BoardView,
  ChangeTaskTypeOptions,
  CreateTaskActionInput,
  CreateTaskInput,
  ImportItemsInput,
  ImportOrchestratorRecord,
  ImportPaneControl,
  ImportPaneState,
  ImportProcessAccess,
  ImportSourceReader,
  InboxFormatOptions,
  InboxPriorityInput,
  LaunchTaskInput,
  ListEventsFilter,
  ListImportCandidatesInput,
  ListInboxOptions,
  ListSlashCommandsInput,
  MessageMode,
  ReopenTaskInput,
  ResolveInboxItemOptions,
  ResumeSessionInput,
  RunningAgentProcess,
  SettingsPatch,
  StageMoveOptions,
  Task,
  TaskOutcome,
  TaskTypeId,
  TaskUsageQuery,
  UpdateTaskInput,
} from "@harbormaster/core";
import {
  consoleCoreLogger,
  createCore,
  createHarnessRegistry,
  DEFAULT_STATE_DIR,
  execFileRunner,
  type HarnessAdapter,
  HOOK_PRESENCE_STARTING,
  HttpVersionAccess,
  harnessLaunchCommand,
  isConnectivityError,
  JiraRestAccess,
  PI_HARNESS_ID,
  PTY_TYPING_CHANNEL,
  parsePullRequestUrl,
  probeSocketOwner,
  resolveSocketPath,
  resolveStatePaths,
  setProcessRunner,
  startToolSocketServer,
  type ToolSocketServer,
} from "@harbormaster/core";
import type { WebContents } from "electron";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  Notification,
  net,
  powerMonitor,
  shell,
  utilityProcess,
} from "electron";
import type {
  InstalledUpdate,
  MessagingChangedPayload,
  PresenceChangedPayload,
  PresenceSnapshot,
  TerminalCreateOptions,
  TerminalCreateResult,
  ToDoneForce,
} from "../preload/api";
import {
  installPiExtension,
  PI_EXTENSION_FILE,
  piExtensionsDir,
  resolvePiExtensionSource,
  type ToolingLocations,
} from "./agent-tooling";
import { createAppBundleGuard, replacedAppPrompt } from "./app-bundle-guard";
import { appClipboard } from "./app-clipboard";
import {
  createAppLog,
  installConsoleTee,
  installQuitLogFlush,
} from "./app-log";
import { isCloseTabChord, isSidebarCycleChord } from "./app-shortcuts";
import { createBackgroundLauncher } from "./background-launcher";
import { resolveCliPath } from "./cli-path";
import type { ConnectivityState } from "./connectivity-loop";
import { createConnectivityLoop } from "./connectivity-loop";
import { debugLog } from "./debug-log";
import {
  buildDiagnosticsState,
  buildDiagnosticsZip,
  buildEnvironmentInfo,
  buildTasksSummary,
  diagnosticsFileName,
} from "./diagnostics";
import {
  agentProcessStats,
  rendererDiagnostics,
  runtimeTargets,
  sessionFileStats,
} from "./diagnostics-runtime";
import {
  type DoctorHostFacts,
  diagnosticsSummary,
  doctorForDiagnostics,
  registerDoctorIpc,
} from "./doctor-ipc";
import {
  githubHostsFromRepositoryIds,
  isAllowedExternalUrl,
  jiraHostFromSiteUrl,
} from "./external-url";
import { FRAME_COOKIES_FILE, registerFrameCookieIpc } from "./frame-cookies";
import {
  deliverableMessages,
  HarnessDeliveries,
  queueTextFor,
} from "./harness-delivery";
import {
  decideStartup,
  describeStartupDecision,
  type StartupDecision,
} from "./instance-guard";
import { jiraE2eFetch } from "./jira-e2e-fetch";
import { launchRefusal } from "./launch-prepare";
import { createLogDedupe } from "./log-dedupe";
import { applyLoginShellPath, loginShellPathAtStart } from "./login-shell-path";
import {
  installIpcTiming,
  installRunSentinel,
  profileMainNow,
  profilesDir,
  recordFrameStats,
  startMainHealthMonitor,
} from "./main-health";
import {
  createDedupedPusher,
  createIntervalGate,
  isMessagesLogChange,
  PRUNE_INTERVAL_MS,
} from "./messaging-push";
import { registerOnboardingIpc } from "./onboarding-ipc";
import {
  availableOpenInApps,
  buildOpenInArgv,
  currentOpenInPlatform,
  getOpenInApp,
  OPEN_IN_APPS,
  type OpenInAppSummary,
  type OpenInResult,
  runOpenInArgv,
} from "./open-in";
import {
  closeReviewSession,
  countUnsentReviewComments,
  isLoopbackUrl,
  probeLoopbackUrl,
  resolveOpenUrlHandler,
} from "./open-url";
import { passTimer } from "./pass-timer";
import { wirePowerGating } from "./power-gating";
import { corroboratePresence } from "./presence-corroboration";
import { createPushDedupe, createSingleFlight } from "./presence-push";
import { resolvePrimaryLaunch } from "./primary-launch";
import { ptyTraffic } from "./pty-traffic";
import {
  acknowledgeSessionData,
  activeSessionCwds,
  activeSessionPids,
  attachPrimarySession,
  commandExists,
  createBackgroundPrimarySession,
  createSession,
  detachPrimarySession,
  disposeAllSessions,
  disposeSession,
  disposeSessionsUnder,
  getSession,
  lookupPanePid,
  primarySessionTail,
  resizeSession,
  resolveCommandPath,
  sessionCounts,
  sessionSizes,
  setProgramStatusListener,
  setReadyUrlListener,
  stopTaskAgent,
  tapPrimaryOutput,
  writeToPrimarySession,
  writeToSession,
} from "./ptySessions";
import { canonicalLocalPath, isAllowedRevealPath } from "./reveal-path";
import {
  agentAtPrompt,
  createCommandRejectedMatcher,
  decideReviewTransport,
  QueuedReviews,
  REVIEW_REJECT_WATCH_MS,
  type ReviewDelivery,
  type ReviewPresence,
  typeCommand,
  typedCommandText,
  typeText,
} from "./review-transport";
import { getLastUncleanExit, listRecentCrashReports } from "./run-sentinel";
import { createSpawnHostRunner } from "./spawn-host-client";
import { stopTaskAgents } from "./stop-task-agents";
import { systemFetch } from "./system-fetch";
import { registerTerminalHostIpc } from "./terminal-host-ipc";
import {
  createUpdateChecker,
  DEFAULT_UPDATE_URL,
  type UpdateInfo,
} from "./update-check";
import { createWakeLog, isWakeLogWorthy } from "./wake-log";
import { WarmSessionCache } from "./warm-sessions";

// Surface main-process crashes to stderr instead of letting Electron's
// default "uncaught exception" dialog pop up in front of the user. Node only
// performs that default dialog-and-possibly-exit behavior when there is *no*
// listener registered, so this also doubles as the fix for pty/IPC bugs that
// would otherwise crash-dialog on a destroyed-window race.
process.on("uncaughtException", (error) => {
  console.error("[main] uncaughtException:", error);
});

// Tracks which pty session ids belong to which renderer webContents, so a
// destroyed window/webContents can never be the target of a dangling
// `webContents.send()` and every session it owns is torn down with it —
// even if the renderer never got the chance to call `terminal.dispose()`
// (force-close, crash, app quit mid-session, etc).
const sessionsByWebContentsId = new Map<number, Set<string>>();

function trackSession(webContentsId: number, sessionId: string): void {
  let ids = sessionsByWebContentsId.get(webContentsId);
  if (!ids) {
    ids = new Set();
    sessionsByWebContentsId.set(webContentsId, ids);
  }
  ids.add(sessionId);
}

function untrackSession(webContentsId: number, sessionId: string): void {
  sessionsByWebContentsId.get(webContentsId)?.delete(sessionId);
}

/** Task ids whose agent was mid-turn at the last presence tick (eviction skips them). */
let runningTaskIds = new Set<string>();

/**
 * Closed-tab task primaries kept warm for an instant reopen (see
 * warm-sessions.ts and `pty:release`). Only an explicit tab close feeds it:
 * a window reload detaches every pane at once (`releaseSessionsFor`) and
 * must keep them all to re-attach.
 */
const warmSessions = new WarmSessionCache({
  isWarm: (id) => {
    const session = getSession(id);
    return Boolean(session && !session.attached);
  },
  taskIdOf: (id) => getSession(id)?.taskId,
  isRunning: (taskId) => runningTaskIds.has(taskId),
  dispose: (id) => disposeSession(id),
});

/**
 * The renderer behind `webContentsId` started over without its panes
 * running their cleanup (window reload, renderer crash: the webContents
 * survives, so no 'destroyed' fires). Task primaries go back to the
 * background so the reloaded panes re-attach to the same pi; every other
 * pty (split shells) is disposed as the old pane is gone.
 */
function releaseSessionsFor(webContentsId: number): void {
  const ids = sessionsByWebContentsId.get(webContentsId);
  if (!ids) return;
  for (const id of [...ids]) {
    if (!detachPrimarySession(id)) disposeSession(id);
  }
  sessionsByWebContentsId.delete(webContentsId);
}

function disposeSessionsFor(webContentsId: number): void {
  const ids = sessionsByWebContentsId.get(webContentsId);
  if (!ids) return;
  for (const id of [...ids]) disposeSession(id);
  sessionsByWebContentsId.delete(webContentsId);
}

function safeSend(
  webContents: WebContents,
  channel: string,
  payload: unknown,
): void {
  if (webContents.isDestroyed()) return;
  webContents.send(channel, payload);
}

// Adopt the login shell's PATH before anything resolves a command (agent
// detection, launch specs, `gh`, the pty env): a Dock-launched app only has
// macOS's minimal PATH. See login-shell-path.ts. e2e keeps the PATH it was
// given so fake binaries stay first.
if (!process.env.HARBORMASTER_WINDOW_OFFSCREEN) {
  applyLoginShellPath();
}

// Headless core command API, hosted in the main process (see
// /docs/design-decisions.md "Brain placement"). `HARBORMASTER_STATE_DIR` lets
// e2e tests point this at a fresh tmpdir per run instead of the real
// per-user state dir; unset in normal app use, where `createCore` falls back
// to its own default (`~/.harbormaster`).
const activeStateDir = process.env.HARBORMASTER_STATE_DIR ?? DEFAULT_STATE_DIR;

// Isolate Electron's own profile (localStorage with the sidebar's persisted
// width/collapse, window state, caches) the same way: without this, e2e runs
// share the developer's real profile and a crashed run can leave the rail
// collapsed for every later run, and for the developer.
if (process.env.HARBORMASTER_USER_DATA_DIR) {
  app.setPath("userData", process.env.HARBORMASTER_USER_DATA_DIR);
}

// Persistent rotating main-process log (`<userData>/logs/main.log`, see
// app-log.ts): as early as possible so nothing that happens from here on
// (PATH resolution, core/harness setup, pty spawns) is lost the way a
// packaged, Dock-launched app's stdout is. Every `console.log/info/warn/
// error` call is teed here in addition to its normal stdout/stderr
// destination, so the `[main] uncaughtException` stdout grep e2e relies on
// keeps working unchanged.
const mainLogPath = join(app.getPath("userData"), "logs", "main.log");
const appLog = createAppLog(
  mainLogPath,
  undefined,
  // Identical lines within 60 s are written once (see log-dedupe.ts).
  { dedupe: createLogDedupe() },
);
installConsoleTee(appLog);
// `app.exit`, not `app.quit`: every quit event has already run once.
installQuitLogFlush(
  appLog,
  (listener) => app.on("will-quit", listener),
  () => app.exit(0),
);
console.log(`[main] Harbormaster ${app.getVersion()} starting`);
// IPC timing (see main-health.ts): before any handler registers. The
// crash sentinel waits for the single-instance guard (`guardSingleInstance`):
// it lives in userData, and a duplicate must leave the holder's alone.
installIpcTiming(ipcMain);
// After the tee, so it lands in main.log. Logged once, every run (including e2e, which keeps the PATH it was
// given so its fake binaries stay first): the actual PATH a launch
// resolves commands against; where each agent's command was found on it
// is logged once the agent registry exists (below).
console.log(`[main] PATH: ${process.env.PATH ?? ""}`);
process.on("unhandledRejection", (reason) => {
  console.error("[main] unhandledRejection:", reason);
});
// Core's `git`/`gh` child processes spawn in a utility process, never on
// this event loop (see spawn-host-client.ts). Installed before the core is
// created; a run issued before app-ready (none today) spawns in-process.
const spawnHost = createSpawnHostRunner({
  fork: () =>
    app.isReady()
      ? utilityProcess.fork(join(__dirname, "spawn-host.js"), [], {
          serviceName: "harbormaster-spawn-host",
          stdio: "inherit",
        })
      : undefined,
  fallback: execFileRunner,
});
setProcessRunner(spawnHost.run);
app.on("will-quit", () => spawnHost.dispose());

// The bundled Pi extension is what `doctor`'s agents.pi-extension check
// compares the installed copy with.
const bundledPiExtension = resolvePiExtensionSource({
  env: process.env,
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  mainDir: __dirname,
});
// Core's operation log (`[core:<scope>] …` lines) goes through console, so
// it lands in main.log with everything else.
// `harbormaster-open-url` (docs/plannotator.md): exported to every task
// session as PLANNOTATOR_BROWSER, so a Plannotator review opens in the
// task's workspace. Absent: sessions launch without it and the pty
// fallback below watches for Plannotator's ready line instead.
const openUrlHandler = resolveOpenUrlHandler({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  mainDir: __dirname,
});
if (!openUrlHandler) {
  console.error(
    "[main] harbormaster-open-url not found: reviews fall back to the pty ready line",
  );
}
// Version endpoints go through Chromium's network stack so a TLS-inspecting
// proxy's root CA in the macOS keychain is trusted (see system-fetch.ts).
const versionAccess = new HttpVersionAccess(
  undefined,
  undefined,
  undefined,
  systemFetch,
);
// Import existing work (docs/import.md): e2e points every reader at a temp
// home and the process table at a JSON file, so a test never reads the
// developer's real agent stores, herdr state or processes. The packaged app
// never sets these.
/** `HARBORMASTER_IMPORT_PROCESSES_FILE`: a JSON array of `RunningAgentProcess`, re-read per listing so a spec can change it. */
function staticImportProcesses(file: string): ImportProcessAccess {
  return {
    async listRunningAgents(): Promise<RunningAgentProcess[]> {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
        return Array.isArray(parsed) ? (parsed as RunningAgentProcess[]) : [];
      } catch {
        return [];
      }
    },
    // The fake pane's processes are never alive (nothing real was started).
    async alivePids(): Promise<number[]> {
      return [];
    },
  };
}
/**
 * `HARBORMASTER_IMPORT_PANES_FILE` (e2e only): `{ orchestration, pane }`, a
 * fake herdr pane (an `ImportOrchestratorRecord` and the `ImportPaneState`
 * `inspectPane` returns). Closing it appends its pane id to `<file>.closed`
 * and drops it from later listings. No real herdr is touched.
 */
function fakeImportPanes(file: string): {
  reader: ImportSourceReader;
  control: ImportPaneControl;
} {
  const closedFile = `${file}.closed`;
  const closed = (): boolean => existsSync(closedFile);
  const read = (): {
    orchestration: ImportOrchestratorRecord;
    pane: ImportPaneState;
  } => JSON.parse(readFileSync(file, "utf8"));
  return {
    reader: {
      id: "herdr",
      label: "herdr",
      async read() {
        return {
          sessions: [],
          orchestrations: closed() ? [] : [read().orchestration],
        };
      },
    },
    control: {
      async inspectPane() {
        return closed() ? undefined : read().pane;
      },
      async closePane(target) {
        appendFileSync(closedFile, `${target.paneId}\n`);
      },
    },
  };
}
const importHome = process.env.HARBORMASTER_IMPORT_HOME;
const importProcessesFile = process.env.HARBORMASTER_IMPORT_PROCESSES_FILE;
const importPanesFile = process.env.HARBORMASTER_IMPORT_PANES_FILE;
const fakePanes = importPanesFile
  ? fakeImportPanes(importPanesFile)
  : undefined;
const importOptions = {
  ...(importHome ? { home: importHome } : {}),
  ...(fakePanes
    ? { extraReaders: [fakePanes.reader], paneControl: fakePanes.control }
    : {}),
  ...(importProcessesFile
    ? { processes: staticImportProcesses(importProcessesFile) }
    : {}),
};
const jiraFixture = process.env.HARBORMASTER_E2E_JIRA_FIXTURE;
const core = createCore({
  stateDir: activeStateDir,
  ...(Object.keys(importOptions).length > 0 ? { import: importOptions } : {}),
  ...(jiraFixture
    ? {
        jira: new JiraRestAccess({
          fetch: jiraE2eFetch(jiraFixture),
          env: {
            HARBORMASTER_JIRA_EMAIL:
              process.env.HARBORMASTER_JIRA_EMAIL ?? "e2e@acme.dev",
            HARBORMASTER_JIRA_TOKEN:
              process.env.HARBORMASTER_JIRA_TOKEN ?? "e2e-token",
          },
        }),
      }
    : {}),
  logger: consoleCoreLogger(console),
  // The `errors` source watches this log (and its rotated siblings).
  appLogFile: mainLogPath,
  versions: versionAccess,
  // Hand edits of config.json reach open windows (docs/settings.md S4).
  watchConfig: true,
  ...(bundledPiExtension ? { piExtensionSource: bundledPiExtension } : {}),
  ...(openUrlHandler ? { openUrlHandler } : {}),
});
app.on("will-quit", () => core.close());

/** The open-url handler half of a launch's options (`captureAgentBrowser` read fresh per launch). */
async function openUrlLaunchOptions(): Promise<{
  openUrlHandler?: string;
  captureBrowser?: boolean;
}> {
  if (!openUrlHandler) return {};
  const settings = await core.commands
    .getLaunchSettings()
    .catch(() => undefined);
  return {
    openUrlHandler,
    ...(settings?.captureAgentBrowser ? { captureBrowser: true } : {}),
  };
}
/** App-only facts for the `doctor` command (Setup screen, Export Diagnostics). */
const doctorFacts: DoctorHostFacts = {
  loginShellPath: loginShellPathAtStart,
  appPath: app.getAppPath(),
  appVersion: app.getVersion(),
};
/** "Copy summary" text of the last diagnostics export (see the export toast). */
let lastDiagnosticsSummary = "";

// Where the app's agent-facing pieces live (the `harbormaster` CLI, the Pi
// inbox extension): absolute paths, the app's PATH is not the shell's.
const toolingLocations: ToolingLocations = {
  env: process.env,
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  mainDir: __dirname,
};
const cliPath = resolveCliPath({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  appPath: app.getAppPath(),
  override: process.env.HARBORMASTER_CLI_PATH,
});
if (!cliPath) {
  console.error(
    "[main] harbormaster CLI not found: task sessions start without the Harbormaster tools (build packages/cli)",
  );
}

// The agent registry (decision R8): builds each task's pane launch spec with
// the adapter of the agent the task runs on (Pi, Claude Code, or a
// configured custom CLI), all pointed at the absolute CLI path. Core never
// spawns processes itself (accessor separation) — main only ever calls
// `buildLaunchSpec`/`presence`, never the presence access layer directly.
const harnesses = createHarnessRegistry({
  stateDir: activeStateDir,
  ...(cliPath ? { cliPath } : {}),
});
// Presence is the same for every agent (OSC 7501 reports + pid liveness),
// so one adapter reads it for all tasks.
const harness = harnesses.resolve(undefined);

/** Each built-in agent's launch command and where it resolves on this PATH (a terminal shim is named as such). */
function builtinAgentCommands(): Array<{
  id: string;
  /** The descriptor's own command name (`claude`), for log lines. */
  name: string;
  command: string;
  resolved?: string;
  shim?: boolean;
}> {
  return harnesses.list().map((adapter) => {
    const command = harnessLaunchCommand(adapter);
    const resolved = resolveCommandPath(command);
    return {
      id: adapter.id,
      name: adapter.descriptor.commands[0]?.join(" ") ?? adapter.id,
      command,
      ...(resolved ? { resolved } : {}),
      ...(resolved && adapter.descriptor.isShim(resolved)
        ? { shim: true }
        : {}),
    };
  });
}
// Where each agent's command was found (or that it wasn't): exactly what
// "nothing happened, no session ever created" needs to rule in or out.
for (const agent of builtinAgentCommands()) {
  console.log(
    `[main] ${agent.name} resolved to: ${agent.resolved ?? "not found"}${agent.shim ? " (a terminal shim, not the agent)" : ""}`,
  );
}

/** The adapter a task's pane launches with: the task's own agent (custom agents come from the current config). */
async function harnessForTask(taskId: string): Promise<HarnessAdapter> {
  const [task, settings] = await Promise.all([
    core.commands.getTask(taskId),
    core.commands.getLaunchSettings(),
  ]);
  return harnesses.resolve(task?.harness, settings.customAgents);
}

// Program status (OSC 7501, decision #18): the pty layer parses it out of a
// task primary's output; core records it. Each report also pushes fresh
// presence right away instead of waiting out the poll interval.
setProgramStatusListener({
  onReport: (taskId, pid, report) => {
    // A queued delivery (`codex queue`) is confirmed by the turn it starts.
    if (report.state === "working") {
      void harnessDeliveries.confirm(taskId).catch(() => {});
    }
    void core.commands
      .reportPresence(taskId, {
        state: report.state,
        ...(report.message ? { message: report.message } : {}),
        pid,
      })
      .then(() => pollPresenceOnce())
      .catch((error: unknown) => {
        console.error(`[presence] report for ${taskId} failed:`, error);
      });
  },
  // A harness that reports through hooks (Cursor, docs/harness-additions.md
  // C3/C9): starting until its session-start hook (or, on a resume, its
  // pty settling) says it is ready; nothing is typed into it before.
  onHookStart: (taskId, pid) => {
    void core.commands
      .reportPresence(taskId, {
        state: "working",
        message: HOOK_PRESENCE_STARTING,
        pid,
      })
      .then(() => pollPresenceOnce())
      .catch((error: unknown) => {
        console.error(`[presence] start for ${taskId} failed:`, error);
      });
  },
  onHookReady: (taskId) => {
    void core.commands
      .reportHookPresence(taskId, { event: "start" })
      .then(() => pollPresenceOnce())
      .catch((error: unknown) => {
        console.error(`[presence] ready for ${taskId} failed:`, error);
      });
  },
  onExit: (taskId, pid) => {
    void core.commands
      .endPresence(taskId, { pid })
      .then(() => pollPresenceOnce())
      .catch((error: unknown) => {
        console.error(`[presence] end for ${taskId} failed:`, error);
      });
  },
});

// The Review button's transport (docs/plannotator.md "Transport", see
// review-transport.ts): typed into the task's primary pty when its agent is
// at its prompt, else queued as a user steer and typed once it settles.
async function typeReviewCommand(
  taskId: string,
  command: string,
): Promise<boolean> {
  const stopWatching = watchReviewRejection(taskId, command);
  const typed = await typeCommand(
    (data) => writeToPrimarySession(taskId, data),
    typedCommandText(command),
  );
  // The user's own submit (the button), like Enter in the pane.
  if (typed) void core.commands.recordUserInput(taskId).catch(() => {});
  else stopWatching();
  return typed;
}

/**
 * Typing is not running: an agent without the command (Claude Code with no
 * Plannotator skills) answers "Unknown command". Watch the primary pty for
 * that briefly and tell the review tab, instead of it spinning until the
 * 60 s "No review session appeared".
 */
function watchReviewRejection(taskId: string, command: string): () => void {
  const rejected = createCommandRejectedMatcher(command);
  let stop = (): void => {};
  const untap = tapPrimaryOutput(taskId, (data) => {
    if (!rejected(data)) return;
    stop();
    console.log(`[review] agent rejected the review command for ${taskId}`);
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "core:review-rejected", { taskId, command });
    }
  });
  const timer = setTimeout(() => stop(), REVIEW_REJECT_WATCH_MS);
  stop = () => {
    clearTimeout(timer);
    untap();
  };
  return stop;
}

// Follow-ups, idle wake-ups and the Review command through the harness's
// own deliver command (Codex: `codex queue`, docs/harness-additions.md X5),
// see harness-delivery.ts: pending until the agent's next turn confirms it,
// else typed after a minute at its prompt.
const harnessDeliveries = new HarnessDeliveries({
  now: () => Date.now(),
  run: (command) =>
    new Promise((resolve) => {
      execFile(
        command.command,
        command.args,
        { timeout: 15_000, maxBuffer: 256 * 1024 },
        (error, _stdout, stderr) => {
          if (error) {
            console.error(
              `[delivery] ${basename(command.command)} ${command.args[0] ?? ""} failed: ${
                String(stderr || error.message)
                  .trim()
                  .split("\n")[0]
              }`,
            );
          }
          resolve(!error);
        },
      );
    }),
  claim: async (taskId, messageIds) =>
    (
      await core.commands.claimInboxMessages(taskId, {
        idle: true,
        messageIds,
      })
    ).length,
  // Typing an agent's message is not the user typing (it would reset the
  // loop cap and end "waiting on parent"); only the Review command is.
  type: (taskId, text) =>
    typeText((data) => writeToPrimarySession(taskId, data), text),
  recordUserInput: (taskId) => {
    void core.commands.recordUserInput(taskId).catch(() => {});
  },
  onEvent: (event, details) =>
    console.log(`[delivery] ${event} ${JSON.stringify(details)}`),
});

/**
 * Hands the Review command to the agent through its deliver command when
 * the harness has one and knows its session (`messageId` = the pending
 * message it settles, if any); whether it did. Otherwise the caller types.
 */
async function queueReviewCommand(
  taskId: string,
  command: string,
  messageId: string | undefined,
): Promise<boolean> {
  const deliver = await core.commands
    .harnessDeliverCommand(taskId, "wakeIdle", command)
    .catch(() => undefined);
  if (!deliver) return false;
  return harnessDeliveries.send(
    taskId,
    deliver,
    command,
    messageId ? [messageId] : [],
    { userInput: true },
  );
}

/**
 * One wake pass for harnesses with a deliver command: every task whose
 * agent sits at its prompt in a live pane of ours and has pending messages
 * gets them as one queued delivery; overdue ones fall back to typing.
 */
let deliveryPassRunning = false;
async function runHarnessDeliveryPass(
  presence: Record<string, ReviewPresence | undefined>,
): Promise<void> {
  if (deliveryPassRunning) return;
  deliveryPassRunning = true;
  try {
    const state = (taskId: string) => ({
      pane: Boolean(lookupPanePid(taskId)),
      atPrompt: agentAtPrompt(presence[taskId]),
    });
    await harnessDeliveries.tick(state);
    const ready = Object.keys(presence).filter((taskId) => {
      const { pane, atPrompt } = state(taskId);
      return pane && atPrompt && !harnessDeliveries.has(taskId);
    });
    if (ready.length === 0) return;
    const pendingTargets = new Set(
      await core.commands.listTasksWithPendingMessages(),
    );
    for (const taskId of ready) {
      if (!pendingTargets.has(taskId)) continue;
      const messages = deliverableMessages(
        taskId,
        await core.commands.listMessages({ taskId }),
      );
      if (messages.length === 0) continue;
      // Decided by the receiver: a task with a parent is reminded to report.
      const format = {
        receiverHasParent: Boolean(
          (await core.commands.getTask(taskId))?.parentTaskId,
        ),
      };
      const text = queueTextFor(messages, format);
      const deliver = await core.commands.harnessDeliverCommand(
        taskId,
        "wakeIdle",
        text,
      );
      if (!deliver) {
        // No deliver command, but the harness takes a message typed at
        // its prompt (Cursor, docs/harness-additions.md C4; Claude Code):
        // claim, type.
        await typeIdleMessages(taskId, messages, text, format);
        continue;
      }
      await harnessDeliveries.send(
        taskId,
        deliver,
        text,
        messages.map((message) => message.id),
      );
    }
  } catch (error) {
    console.error("[delivery] pass failed:", error);
  } finally {
    deliveryPassRunning = false;
  }
}

/**
 * The idle wake-up of a harness whose only way into an idle session is its
 * pane (`channels.wakeIdle === PTY_TYPING_CHANNEL`: Cursor, Claude Code): the messages
 * are claimed first (a hook may have taken them meanwhile), then typed as
 * one prompt. Called only while the agent is at its prompt, which for a
 * hooks-reporting harness is never before it said it is ready (C9).
 */
async function typeIdleMessages(
  taskId: string,
  messages: readonly { id: string }[],
  text: string,
  format: InboxFormatOptions,
): Promise<void> {
  const adapter = await harnessForTask(taskId).catch(() => undefined);
  if (adapter?.capabilities.delivery.channels.wakeIdle !== PTY_TYPING_CHANNEL) {
    return;
  }
  const claimed = await core.commands
    .claimInboxMessages(taskId, {
      idle: true,
      messageIds: messages.map((message) => message.id),
    })
    .catch(() => []);
  if (claimed.length === 0) return;
  const typed = await typeText(
    (data) => writeToPrimarySession(taskId, data),
    claimed.length === messages.length ? text : queueTextFor(claimed, format),
  );
  console.log(
    `[delivery] typed ${JSON.stringify({ taskId, messages: claimed.length, typed })}`,
  );
  // Not recordUserInput: this is an agent's message, not the user typing.
}

const queuedReviews = new QueuedReviews({
  claim: async (taskId, messageId) =>
    (
      await core.commands.claimInboxMessages(taskId, {
        idle: true,
        messageIds: [messageId],
      })
    ).length > 0,
  // Claimed already: a harness with a deliver command gets it that way.
  type: async (taskId, command) =>
    (await queueReviewCommand(taskId, command, undefined)) ||
    typeReviewCommand(taskId, command),
  onError: (taskId, error) =>
    console.error(`[review] queued review for ${taskId} failed:`, error),
});

async function requestReviewFromButton(input: {
  taskId: string;
  target?: "local" | "pr";
}): Promise<{ command: string; delivery: ReviewDelivery }> {
  const request = {
    taskId: input.taskId,
    ...(input.target ? { target: input.target } : {}),
  };
  const pane = lookupPanePid(input.taskId);
  const presence = pane
    ? corroboratePresence(await harness.presence(input.taskId), pane)
    : undefined;
  const transport = decideReviewTransport({ pane: !!pane, presence });
  if (transport === "type") {
    // A harness with a deliver command (Codex) gets the command that way,
    // as a pending message settled by its next turn (X5, X9).
    const { command } = await core.commands.requestReview({
      ...request,
      deliver: "none",
    });
    const deliver = await core.commands
      .harnessDeliverCommand(input.taskId, "wakeIdle", command)
      .catch(() => undefined);
    if (deliver) {
      const result = await core.commands.requestReview({
        ...request,
        deliver: "message",
      });
      const ids = result.messageId ? [result.messageId] : [];
      if (
        await harnessDeliveries.send(input.taskId, deliver, command, ids, {
          userInput: true,
        })
      ) {
        void core.commands.recordUserInput(input.taskId).catch(() => {});
        return { command, delivery: "typed" };
      }
      if (result.messageId) {
        queuedReviews.add(input.taskId, result.messageId, command);
        return { command, delivery: "queued" };
      }
      return { command, delivery: "message" };
    }
    if (await typeReviewCommand(input.taskId, command)) {
      return { command, delivery: "typed" };
    }
    // The pty went away in between: inbox delivery after all.
  }
  const result = await core.commands.requestReview({
    ...request,
    deliver: "message",
  });
  if (transport === "queue" && result.messageId) {
    queuedReviews.add(input.taskId, result.messageId, result.command);
    return { command: result.command, delivery: "queued" };
  }
  return { command: result.command, delivery: "message" };
}

// The local tool socket (decision #18, R5): `harbormaster mcp` and the CLI
// reach core through it. Started once the app is ready; closed on quit.
let toolSocket: ToolSocketServer | undefined;
async function startToolSocket(): Promise<void> {
  try {
    toolSocket = await startToolSocketServer({
      socketPath: resolveSocketPath(activeStateDir),
      commands: core.commands,
      // Answered on `ping`: lets another starting build name this one.
      host: { version: app.getVersion(), pid: process.pid },
      // Never logs call arguments (could carry prompt/message text) — only
      // the tool name and, on failure, the error message.
      onCall: (tool, outcome) => {
        if (!outcome.ok) {
          console.error(`[tool-socket] ${tool} failed: ${outcome.error}`);
        }
      },
    });
  } catch (error) {
    console.error("[main] tool socket failed to start:", error);
  }
}
app.on("will-quit", () => {
  void toolSocket?.close();
});

/**
 * First-run install (decision R13): when Pi is installed, copy the bundled
 * inbox extension into Pi's extensions dir if it is missing or older. A
 * test instance (`HARBORMASTER_WINDOW_OFFSCREEN`) only ever installs into an
 * explicit `HARBORMASTER_PI_EXTENSIONS_DIR`, never the real `~/.pi`.
 */
function ensurePiExtensionInstalled(): void {
  const env = process.env;
  if (
    env.HARBORMASTER_WINDOW_OFFSCREEN &&
    !env.HARBORMASTER_PI_EXTENSIONS_DIR
  ) {
    return;
  }
  const pi = harnesses.get(PI_HARNESS_ID);
  if (!pi || !commandExists(harnessLaunchCommand(pi, env))) return;
  try {
    const outcome = installPiExtension({
      sourcePath: resolvePiExtensionSource(toolingLocations),
      targetDir: piExtensionsDir(env),
    });
    if (outcome === "installed" || outcome === "updated") {
      console.log(`[main] Pi inbox extension ${outcome}`);
    }
  } catch (error) {
    console.error("[main] installing the Pi inbox extension failed:", error);
  }
}

/** Every task across every board column, flattened (groups carry no ordering meaning here). */
function flattenTasks(columns: BoardColumn[]): Task[] {
  return columns.flatMap((column) =>
    column.groups.flatMap((group) => group.tasks),
  );
}

/**
 * Actually starts one claimed launch's background pty (wave-2 task brief
 * point 1): shares the exact launch-spec resolution the renderer-driven
 * `pty:create` primary path uses (`resolvePrimaryLaunch`), so a background
 * launch resumes/forks/news the same conversation a manual open would. A
 * task whose binding has no worktree yet, or whose harness command is
 * missing, is logged and left alone with a `lastError` "-" background
 * launches never fall back to a shell. Resolves `true` only once the pty
 * actually exists (registered as the task's primary, so a pane opened from
 * here on attaches to it instead of spawning a second pi).
 */
async function startBackgroundLaunch(taskId: string): Promise<boolean> {
  await promptReleases.get(taskId);
  // Decision R7: a launched task skips permission prompts when its launch
  // recorded that (the default); a message wake of any other task does not.
  const task = await core.commands.getTask(taskId);
  const resolution = await resolvePrimaryLaunch(
    taskId,
    activeStateDir,
    core.commands,
    harnessForTask,
    {
      permissions: task?.launch?.bypassPermissions ? "bypass" : "default",
      ...(await openUrlLaunchOptions()),
    },
  );
  if (!resolution.binding?.worktreePath) {
    console.error(
      `[background-launcher] task ${taskId} has no worktree to launch in`,
    );
    await core.commands
      .updateTaskState(taskId, {
        lastError: "Launch failed: no worktree is bound to this task yet.",
      })
      .catch(() => {});
    return false;
  }
  if (resolution.worktreeMissing) {
    console.error(
      `[background-launcher] task ${taskId}: worktree ${resolution.binding.worktreePath} no longer exists; refusing to launch into a missing directory`,
    );
    await core.commands
      .updateTaskState(taskId, {
        lastError:
          "Launch failed: this task's worktree folder is missing. Recreate it from the task's branch to resume.",
      })
      .catch(() => {});
    return false;
  }
  if (resolution.sessionBusy) {
    console.error(
      `[background-launcher] task ${taskId}: ${resolution.sessionBusy}`,
    );
    await core.commands
      .updateTaskState(taskId, { lastError: resolution.sessionBusy })
      .catch(() => {});
    return false;
  }
  if (resolution.commandMissing || !resolution.spec) {
    console.error(
      `[background-launcher] task ${taskId}: harness command not found; refusing to fall back to a shell for a background launch`,
    );
    await core.commands
      .updateTaskState(taskId, {
        lastError: `Launch failed: the ${resolution.agentCommand ?? "agent"} command could not be found on PATH.`,
      })
      .catch(() => {});
    return false;
  }
  const refused = launchRefusal(resolution.spec);
  if (refused) {
    console.error(`[background-launcher] task ${taskId}: ${refused}`);
    await core.commands
      .updateTaskState(taskId, { lastError: refused })
      .catch(() => {});
    return false;
  }
  console.log(
    `[background-launcher] primary-launch resolved for ${taskId}: harness=${resolution.harnessId ?? "-"} sessionMode=${resolution.sessionMode ?? "-"}`,
  );
  const spawnedAtMs = Date.now();
  createBackgroundPrimarySession(
    taskId,
    resolution.spec,
    (_exitCode) => {
      // Died right after spawn (a managed Mac's endpoint security killed
      // it within ~50 ms): its prompt likely never reached a session, and
      // the pane about to open would resume an empty one. Core hands the
      // prompt out again unless a session file says otherwise.
      if (
        resolution.carriesInitialPrompt &&
        Date.now() - spawnedAtMs < DIED_AT_LAUNCH_MS
      ) {
        releasePromptOf(taskId, Date.now() - spawnedAtMs);
      }
      void pollPresenceOnce();
      void backgroundLauncher.runPass();
    },
    resolution.harnessId ? { harness: resolution.harnessId } : undefined,
  );
  return true;
}

/**
 * In-flight `releaseInitialPrompt` calls by task: every primary launch
 * waits for its task's release first, so a pane opened right after a dead
 * background launch claims the released prompt instead of racing it.
 */
const promptReleases = new Map<string, Promise<void>>();
/** An agent gone this soon after spawn never got to its prompt (a kill at exec lands within ~100 ms). */
const DIED_AT_LAUNCH_MS = 5_000;
/** Tasks whose prompt was already released once this run: a second early death is reported, never retried. */
const promptReleasedOnce = new Set<string>();

function releasePromptOf(taskId: string, livedMs: number): void {
  if (promptReleasedOnce.has(taskId)) {
    const lastError = `The agent exited ${livedMs} ms after starting, again (the retry died the same way). Something on this machine is stopping it at launch; check the pane and the app log.`;
    console.error(`[background-launcher] ${taskId}: ${lastError}`);
    void core.commands.updateTaskState(taskId, { lastError }).catch(() => {});
    return;
  }
  promptReleasedOnce.add(taskId);
  const release = core.commands
    .releaseInitialPrompt(taskId)
    .then((released) => {
      if (released) {
        console.log(
          `[background-launcher] ${taskId}: launch died before its session began; prompt released for the next launch`,
        );
      }
    })
    .catch(() => {})
    .finally(() => {
      if (promptReleases.get(taskId) === release) promptReleases.delete(taskId);
    });
  promptReleases.set(taskId, release);
}

/**
 * A launched task's background pty just started: every window adds it to
 * its sidebar rail (attached, never focused; see App.tsx's
 * `onTaskLaunched`). Pushed only after the pty exists, so the pane the
 * renderer mounts attaches to it rather than racing it with a second pi.
 */
function broadcastTaskLaunched(taskId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    safeSend(win.webContents, "app:task-launched", taskId);
  }
}

const untimedBackgroundLauncher = createBackgroundLauncher({
  listStartedLaunches: async () =>
    flattenTasks(await core.commands.listBoard()).filter(
      (task) => task.launch?.status === "started",
    ),
  getLaunchSettings: () => core.commands.getLaunchSettings(),
  hasLivePane: (taskId) => Boolean(lookupPanePid(taskId)),
  getPresence: async (taskId) => {
    const status = await harness.presence(taskId);
    return {
      runningTurn: status.runningTurn,
      hasPresenceRecord: status.record !== undefined,
      live: status.live,
    };
  },
  listPendingMessageTargets: async () => {
    const [ids, columns] = await Promise.all([
      core.commands.listTasksWithPendingMessages(),
      core.commands.listBoard(),
    ]);
    const byId = new Map(flattenTasks(columns).map((task) => [task.id, task]));
    return ids.flatMap((id) => {
      const task = byId.get(id);
      return task ? [task] : [];
    });
  },
  claimPendingLaunches: (limit) => core.commands.claimPendingLaunches(limit),
  startSession: async (task) => {
    if (await startBackgroundLaunch(task.id)) broadcastTaskLaunched(task.id);
  },
  // A message target with no live session resumes through the very same
  // path a launch uses (task-messaging decision 5). A wake is not a launch:
  // it never opens a rail row.
  wakeSession: async (taskId) => {
    await startBackgroundLaunch(taskId);
  },
  onStartError: (task, error) => {
    console.error(
      `[background-launcher] starting task ${task.id} failed:`,
      error,
    );
  },
  onEvent: (event, details) => {
    console.log(`[background-launcher] ${event} ${JSON.stringify(details)}`);
  },
});
// Every trigger's pass is timed (`[pass] launcher`, see pass-timer.ts).
const backgroundLauncher = {
  runPass: () => passTimer.run("launcher", untimedBackgroundLauncher.runPass),
};

function registerCoreIpc(): void {
  ipcMain.handle("core:listBoard", (_event, view?: BoardView) => {
    // A window that fetched the board itself may now hold a snapshot newer
    // than the last push; never let the watcher's unchanged-board skip
    // (see `pushBoardToWindows`) suppress the next push against it. Only the
    // All tasks listing is what pushes replace: a type's view is a separate
    // fetch the renderer re-runs on every push.
    if (!view || view.kind === "all") lastPushedBoardJson = undefined;
    return passTimer.run(
      "listBoard",
      () => core.commands.listBoard(view),
      (columns) => flattenTasks(columns).length,
    );
  });
  ipcMain.handle("core:getTask", (_event, id: string) =>
    core.commands.getTask(id),
  );
  ipcMain.handle("core:createTask", (_event, input: CreateTaskInput) =>
    core.commands.createTask(input),
  );
  ipcMain.handle("core:listRepositories", () =>
    core.commands.listRepositories(),
  );
  ipcMain.handle("core:listLocations", () => core.commands.listLocations());
  ipcMain.handle("core:addLocation", (_event, path: string) =>
    core.commands.addLocation(path),
  );
  ipcMain.handle("core:listBranches", (_event, repositoryId: string) =>
    core.commands.listBranches(repositoryId),
  );
  ipcMain.handle("core:listModels", () => core.commands.listModels());
  ipcMain.handle(
    "core:listSlashCommands",
    (_event, input: ListSlashCommandsInput) =>
      core.commands.listSlashCommands(input),
  );
  ipcMain.handle("core:listHarnessDescriptors", () =>
    core.commands.listHarnessDescriptors(),
  );
  // The composer's "Open folder…" (see /docs/new-task-composer.md "Where"):
  // a native directory picker. e2e sets HARBORMASTER_E2E_PICK_FOLDER to
  // answer it without a real dialog (an empty value = cancelled).
  ipcMain.handle("app:pickFolder", async (event): Promise<string | null> => {
    const stub = process.env.HARBORMASTER_E2E_PICK_FOLDER;
    if (stub !== undefined) return stub || null;
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "Open folder",
      properties: ["openDirectory", "createDirectory"] as Array<
        "openDirectory" | "createDirectory"
      >,
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  ipcMain.handle("core:getTaskWorkspace", (_event, taskId: string) =>
    core.commands.getTaskWorkspace(taskId),
  );
  // The refresh tick's stored worktree pass: no git runs here.
  ipcMain.handle("core:listWorktreeStatus", () =>
    core.commands.listWorktreeStatus(),
  );
  ipcMain.handle("core:listTaskTypes", () => core.commands.listTaskTypes());
  ipcMain.handle("core:listStageOptions", (_event, taskId: string) =>
    core.commands.listStageOptions(taskId),
  );
  ipcMain.handle(
    "core:moveTask",
    (
      _event,
      id: string,
      stageId: string,
      options: StageMoveOptions | undefined,
    ) => core.commands.moveTask(id, stageId, options),
  );
  ipcMain.handle(
    "core:changeTaskType",
    (
      _event,
      taskId: string,
      typeId: TaskTypeId,
      options: ChangeTaskTypeOptions | undefined,
    ) => core.commands.changeTaskType(taskId, typeId, options),
  );
  ipcMain.handle(
    "core:continueAsType",
    (_event, taskId: string, typeId: TaskTypeId) =>
      core.commands.continueAsType(taskId, typeId),
  );
  // Main owns the ptys, so it (not the renderer) supplies the live pane
  // cwds core must never remove a worktree out from under. Archive is the
  // same verb for a task not yet Done (it completes on the way), so both
  // share this path.
  const completeTask =
    (verb: "toDone" | "archiveTask") =>
    async (
      _event: unknown,
      taskId: string,
      options: { force?: ToDoneForce; outcome?: TaskOutcome } | undefined,
    ) => {
      // Drop = `outcome: "dropped"`; absent = completed (core's default).
      const outcome = options?.outcome ? { outcome: options.outcome } : {};
      // `stopDescendants` is the app's own answer: main stops the agents
      // itself, so core only ever hears `leaveChildren` (it cannot stop a
      // process, and never gets a flag it cannot honour).
      const stopDescendants = options?.force?.stopDescendants === true;
      const force = {
        confirmed: options?.force?.confirmed === true,
        leaveChildren:
          options?.force?.leaveChildren === true || stopDescendants,
      };
      if (!force.confirmed) {
        // The question only. A closed tab's warm pi is no pane the user can
        // see, so it never adds the "pane will be closed" line (it ends on
        // confirm like every other process in the worktree).
        const warm = new Set(
          warmSessions.ids().filter((id) => getSession(id)?.taskId === taskId),
        );
        return core.commands[verb](taskId, {
          protectedPaths: activeSessionCwds({ excludeIds: warm }),
          force,
          ...outcome,
        });
      }
      const [task, binding] = await Promise.all([
        core.commands.getTask(taskId).catch(() => undefined),
        core.commands.getTaskWorkspace(taskId).catch(() => undefined),
      ]);
      // Archiving a task already Done only flags it: its Done cleanup ran
      // (or keeps retrying) on its own, so nothing in its worktree ends here.
      if (verb === "archiveTask" && task && task.phase === "done") {
        return core.commands.archiveTask(taskId, {
          protectedPaths: activeSessionCwds(),
          force,
        });
      }
      // Confirmed: Done is final and the housekeeping is the app's. End the
      // task's warm pi and every pty still running in its worktree (the
      // renderer closes the task's panes too) so nothing keeps the worktree
      // "open in a live session"; core then lands the task and force-cleans.
      warmSessions.disposeForTask(taskId);
      // "Also stop these N tasks": the agents of every active task below
      // go (their tasks stay on the board, worktrees untouched).
      let notStopped: string[] = [];
      if (stopDescendants) {
        const active = (await core.commands.listDescendants(taskId)).filter(
          (descendant) => descendant.phase !== "done",
        );
        const result = await stopTaskAgents(
          active.map((descendant) => descendant.id),
          {
            presence: (id) => harness.presence(id),
            markInterrupted: (ids) =>
              core.commands.markLaunchesInterrupted(ids),
            stop: stopTaskAgent,
          },
        );
        const titles = new Map(active.map((d) => [d.id, d.title]));
        notStopped = result.notStopped.map((id) => titles.get(id) ?? id);
      }
      // Only a repository worktree is removed: a scratch dir or a folder
      // task's own folder stays, and so do the panes running in it.
      if (task?.repositoryId && binding?.worktreePath) {
        disposeSessionsUnder(binding.worktreePath);
      }
      const landed = await core.commands[verb](taskId, {
        protectedPaths: activeSessionCwds(),
        force,
        ...outcome,
      });
      // Tell the user about agents this app could not stop (a terminal elsewhere).
      if (notStopped.length > 0 && !("requiresConfirmation" in landed)) {
        const note = `Could not stop ${notStopped.join(", ")}: not running in this app's terminals, so still running.`;
        return {
          ...landed,
          warning: landed.warning ? `${landed.warning} ${note}` : note,
        };
      }
      return landed;
    };
  ipcMain.handle("core:toDone", completeTask("toDone"));
  // Import existing work (docs/import.md): thin pass-throughs.
  ipcMain.handle(
    "core:listImportCandidates",
    (_event, input?: ListImportCandidatesInput) =>
      core.commands.listImportCandidates(input),
  );
  ipcMain.handle(
    "core:listResumableSessions",
    (_event, input?: ListImportCandidatesInput) =>
      core.commands.listResumableSessions(input),
  );
  ipcMain.handle("core:resumeSession", (_event, input: ResumeSessionInput) =>
    core.commands.resumeSession(input),
  );
  ipcMain.handle("core:importItems", (_event, input: ImportItemsInput) =>
    core.commands.importItems(input),
  );
  ipcMain.handle("core:undoImport", (_event, batchId: string) =>
    core.commands.undoImport(batchId),
  );
  // Like Done: main owns the ptys, so it names the live cwds core must not
  // remove a folder from under, and closes panes in the folder on confirm.
  ipcMain.handle(
    "core:removeExternalWorktree",
    async (
      _event,
      taskId: string,
      options: { force?: ToDoneForce } | undefined,
    ) => {
      const confirmed = options?.force?.confirmed === true;
      const force = { confirmed, leaveChildren: false };
      if (!confirmed) {
        return core.commands.removeExternalWorktree(taskId, {
          protectedPaths: activeSessionCwds(),
          force,
        });
      }
      warmSessions.disposeForTask(taskId);
      const binding = await core.commands
        .getTaskWorkspace(taskId)
        .catch(() => undefined);
      if (binding?.worktreePath) disposeSessionsUnder(binding.worktreePath);
      return core.commands.removeExternalWorktree(taskId, {
        protectedPaths: activeSessionCwds(),
        force,
      });
    },
  );
  ipcMain.handle("core:archiveTask", completeTask("archiveTask"));
  ipcMain.handle("core:retryDoneCleanup", (_event, taskId: string) =>
    core.commands.retryDoneCleanup(taskId, {
      protectedPaths: activeSessionCwds(),
    }),
  );
  ipcMain.handle("core:abandonDoneCleanup", (_event, taskId: string) =>
    core.commands.abandonDoneCleanup(taskId),
  );
  ipcMain.handle(
    "core:reopenTask",
    (_event, taskId: string, input: ReopenTaskInput | undefined) =>
      core.commands.reopenTask(taskId, input),
  );
  // The one launch primitive (see /docs/design-decisions.md "Launching tasks from an agent"): creates a
  // task and queues it for the background launcher below. Wave 3's launch
  // dialog calls this; it never starts a pty itself "-" `backgroundLauncher`
  // picks the queued task up on its next pass (triggered right after, so a
  // launch starts promptly instead of waiting for the next external trigger).
  ipcMain.handle("core:launchTask", async (_event, input: LaunchTaskInput) => {
    const task = await core.commands.launchTask(input);
    void backgroundLauncher.runPass();
    return task;
  });
  ipcMain.handle("core:listChildren", (_event, parentTaskId: string) =>
    core.commands.listChildren(parentTaskId),
  );
  ipcMain.handle(
    "core:setTaskParent",
    (_event, taskId: string, parentTaskId: string | null) =>
      core.commands.setTaskParent(taskId, parentTaskId),
  );
  ipcMain.handle("core:setTaskHold", (_event, taskId: string, hold: boolean) =>
    core.commands.setTaskHold(taskId, hold),
  );
  // Costs (docs/costs.md): read-only usage rows and the popover's
  // one-task recompute (which persists and pushes board-changed itself).
  ipcMain.handle(
    "core:listTaskUsage",
    (_event, query: TaskUsageQuery | undefined) =>
      core.commands.listTaskUsage(query),
  );
  ipcMain.handle("core:listJiraTickets", (_event, options) =>
    core.commands.listJiraTickets(options),
  );
  ipcMain.handle("core:refreshTaskUsage", (_event, taskId: string) =>
    core.commands.refreshTaskUsage(taskId),
  );
  ipcMain.handle("core:getLaunchSettings", (_event, repositoryId?: string) =>
    core.commands.getLaunchSettings(
      typeof repositoryId === "string" ? repositoryId : undefined,
    ),
  );
  // Sidebar inline rename (Orca polish item 4): patches title (or any other
  // non-state field) and publishes the same `board-changed` event every
  // other mutation does "-" the board card picks up the new title through
  // the normal event flow, no extra plumbing needed here.
  ipcMain.handle(
    "core:updateTaskState",
    (_event, id: string, patch: UpdateTaskInput) =>
      core.commands.updateTaskState(id, patch),
  );
  // Goes through the same connectivity-loop state machine the automation
  // timer runs on (see connectivityLoop.runOnce below) so a manually-
  // triggered refresh (tests, the board's "g"/Refresh button) surfaces both
  // warnings and the offline/restored banner identically instead of only
  // returning warnings to this one caller.
  // Slow (du over every orphan): the renderer calls it at startup and every
  // few hours, never on the refresh tick.
  ipcMain.handle("core:scanOrphanWorktrees", () =>
    passTimer.run(
      "scanOrphanWorktrees",
      () => core.commands.scanOrphanWorktrees(),
      (report) => report.orphans.length,
    ),
  );
  ipcMain.handle("core:refresh", async (): Promise<{ warnings: string[] }> => {
    const outcome = await connectivityLoop.runOnce();
    return { warnings: outcome.warnings };
  });
  ipcMain.handle(
    "core:presence",
    async (_event, taskId: string): Promise<PresenceSnapshot> => {
      const status = await harness.presence(taskId);
      const ownedByApp = status.record
        ? activeSessionPids().has(status.record.pid)
        : false;
      return {
        live: status.live,
        runningTurn: status.runningTurn,
        ...(status.record ? { record: status.record } : {}),
        ownedByApp,
      };
    },
  );

  // Task messaging (see /docs/task-messaging.md "App"): the approval inbox's
  // commands. Each mutation pushes fresh messaging state to every window
  // right away (the state-file watcher would only catch it ~150ms later).
  ipcMain.handle("core:listPendingApprovals", () => {
    messagingPusher.invalidate();
    return core.commands.listPendingApprovals();
  });
  ipcMain.handle("core:getMessagingStates", () => {
    messagingPusher.invalidate();
    return core.commands.getMessagingStates();
  });
  ipcMain.handle(
    "core:approveMessage",
    async (
      _event,
      messageId: string,
      edits?: { text?: string; mode?: MessageMode; allowBothWays?: boolean },
    ) => {
      try {
        return await core.commands.approveMessage(messageId, edits);
      } finally {
        void messagingPusher.push();
        void backgroundLauncher.runPass();
      }
    },
  );
  ipcMain.handle(
    "core:revokePairGrant",
    async (_event, taskId: string, otherTaskId: string) => {
      try {
        await core.commands.revokePairGrant(taskId, otherTaskId);
      } finally {
        void messagingPusher.push();
      }
    },
  );
  ipcMain.handle("core:rejectMessage", async (_event, messageId: string) => {
    try {
      return await core.commands.rejectMessage(messageId);
    } finally {
      void messagingPusher.push();
    }
  });
  ipcMain.handle(
    "core:readMessageAttachment",
    (_event, messageId: string, index: number) =>
      core.commands.readMessageAttachment(messageId, index),
  );
  ipcMain.handle("core:listMessages", (_event, filter?: { taskId?: string }) =>
    core.commands.listMessages(filter),
  );

  // The inbox view (docs/release-plan.md "Inbox"): persisted rule items,
  // the priority filter, ready-to-land, and the rules audit log / listings.
  ipcMain.handle("core:listInbox", (_event, options?: ListInboxOptions) =>
    core.commands.listInbox(options),
  );
  ipcMain.handle(
    "core:resolveInboxItem",
    async (_event, itemId: string, options?: ResolveInboxItemOptions) => {
      const result = await core.commands.resolveInboxItem(itemId, options);
      // A created task may be a background launch to start.
      void backgroundLauncher.runPass();
      return result;
    },
  );
  ipcMain.handle(
    "core:evaluateInboxPriority",
    (_event, items: InboxPriorityInput[]) =>
      core.commands.evaluateInboxPriority(items),
  );
  ipcMain.handle("core:listReadyToLand", () => core.commands.listReadyToLand());
  ipcMain.handle(
    "core:createTaskFromAction",
    (_event, input: CreateTaskActionInput) =>
      core.commands.createTaskFromAction(input),
  );
  ipcMain.handle("core:parsePullRequestUrl", (_event, url: unknown) =>
    typeof url === "string" ? (parsePullRequestUrl(url) ?? null) : null,
  );
  ipcMain.handle("core:previewPullRequest", (_event, url: unknown) =>
    core.commands.previewPullRequest(typeof url === "string" ? url : ""),
  );
  // The inbox's "Retry" on a failed / interrupted launch: the very same
  // background start a launch uses (no pane, attach later), after clearing
  // the failure so the item leaves. Resolves whether a pty started.
  ipcMain.handle("core:retryLaunch", async (_event, taskId: string) => {
    const task = await core.commands.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (lookupPanePid(taskId)) return true;
    if (task.lastError) {
      await core.commands.updateTaskState(taskId, { lastError: "" });
    }
    const started = await startBackgroundLaunch(taskId);
    if (started) broadcastTaskLaunched(taskId);
    return started;
  });
  ipcMain.handle("core:listEvents", (_event, filter?: ListEventsFilter) =>
    core.commands.listEvents(filter),
  );
  ipcMain.handle(
    "core:automationsCheck",
    (_event, input?: AutomationsCheckInput) =>
      core.commands.automationsCheck(input),
  );
  ipcMain.handle("core:listAutomations", () => core.commands.listAutomations());
  ipcMain.handle("core:setAutomationsEnabled", (_event, enabled: unknown) =>
    core.commands.setAutomationsEnabled(enabled === true),
  );
  ipcMain.handle("core:listAddons", () => core.commands.listAddons());
  // The last lines of a paneless task's screen (main's headless mirror);
  // `null` when a pane shows it (the renderer reads its own xterm then).
  ipcMain.handle(
    "core:terminalTail",
    (_event, taskId: unknown, count: unknown) =>
      typeof taskId === "string"
        ? (primarySessionTail(
            taskId,
            typeof count === "number" && count > 0 ? Math.min(count, 500) : 30,
          ) ?? null)
        : null,
  );
  core.events.on("inbox-changed", () => {
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "core:inbox-changed", undefined);
    }
  });

  // Code review (docs/plannotator.md).
  ipcMain.handle(
    "core:openTaskUrl",
    (
      _event,
      input: {
        taskId: string;
        url: string;
        source?: "plannotator" | "browser";
      },
    ) => core.commands.openTaskUrl(input),
  );
  // The Review button / Review again / Try again: main picks the transport.
  ipcMain.handle(
    "core:requestReview",
    (_event, input: { taskId: string; target?: "local" | "pr" }) =>
      requestReviewFromButton(input),
  );
  ipcMain.handle(
    "core:reviewSupport",
    (_event, options?: { refresh?: boolean }) =>
      core.commands.reviewSupport(
        options?.refresh === true ? { refresh: true } : undefined,
      ),
  );
  ipcMain.handle("core:setCaptureAgentBrowser", (_event, enabled: unknown) =>
    core.commands.setCaptureAgentBrowser(enabled === true),
  );
  // Settings (docs/settings.md): the renderer never touches config.json.
  ipcMain.handle("core:getSettings", () => core.commands.getSettings());
  ipcMain.handle("core:updateSettings", (_event, patch: unknown) =>
    core.commands.updateSettings(
      patch && typeof patch === "object" && !Array.isArray(patch)
        ? (patch as SettingsPatch)
        : {},
    ),
  );
  core.events.on("config-changed", (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "core:config-changed", payload);
    }
  });
  // The review tab polls this while open: a Plannotator server exits once
  // its feedback is sent. Loopback only (see open-url.ts).
  ipcMain.handle("app:probeUrl", (_event, url: unknown) =>
    typeof url === "string" ? probeLoopbackUrl(url) : false,
  );
  // Closing a live review tab closes its Plannotator session
  // (docs/plannotator.md decision 9): count what would be lost, then close.
  ipcMain.handle("app:countUnsentReviewComments", (_event, url: unknown) =>
    typeof url === "string" ? countUnsentReviewComments(url) : null,
  );
  ipcMain.handle("app:closeReviewSession", (_event, url: unknown) =>
    typeof url === "string" ? closeReviewSession(url) : false,
  );
  core.events.on("task-url-opened", (payload) => {
    if (!isLoopbackUrl(payload.url)) return;
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "core:task-url-opened", payload);
    }
  });
  // Pty fallback: a task pty we did not export the handler into printed
  // Plannotator's ready line (see ptySessions.ts `readyLineWatcher`).
  setReadyUrlListener((taskId, url) => {
    void core.commands
      .openTaskUrl({ taskId, url, source: "plannotator" })
      .catch((error: unknown) => {
        console.error(`[review] opening ${url} for ${taskId} failed:`, error);
      });
  });

  // Push channel: forward every core event to every live window. `safeSend`
  // guards against sending to a webContents destroyed mid-flight (window
  // closed, app quitting) — same guard the pty IPC uses above.
  core.events.on("board-changed", (payload) => {
    pushBoardToWindows(payload.columns, { force: true });
    // A board change can mean a launch was just queued (or a launched
    // task's slot just freed up elsewhere) "-" see
    // background-launcher.ts's "on every core 'board-changed' event" trigger.
    void backgroundLauncher.runPass();
  });

  // In-process message writes (send/approve/claim here, including every
  // agent tool call over the tool socket) announce themselves; any other
  // core instance's writes arrive through `watchMessagingFiles` instead.
  core.events.on("messages-changed", () => {
    void messagingPusher.push();
    // A pending message may have a target to wake.
    void backgroundLauncher.runPass();
  });

  // Agents reach core through the tool socket (in this process), but any
  // other core instance over the same state dir (tests, a future second
  // client) emits events only in *its* process. Watch the state files and
  // republish a fresh board so such writes reflect here in ~moments instead
  // of on the next 30s refresh tick.
  watchStateFiles();
  watchMessagingFiles();
  watchInboxFile();
}

let inboxWatchDebounce: ReturnType<typeof setTimeout> | undefined;
/**
 * Another core instance over the same state dir (a test, a future second
 * client) writes inbox items without our `inbox-changed` event: watch
 * `<stateDir>/inbox/items.json` and tell the windows to re-read.
 */
function watchInboxFile(): void {
  let watcher: FSWatcher;
  try {
    const inboxDir = dirname(resolveStatePaths(activeStateDir).inboxFile);
    mkdirSync(inboxDir, { recursive: true });
    watcher = watch(inboxDir, (_event, filename) => {
      if (filename !== "items.json") return;
      clearTimeout(inboxWatchDebounce);
      inboxWatchDebounce = setTimeout(() => {
        for (const win of BrowserWindow.getAllWindows()) {
          safeSend(win.webContents, "core:inbox-changed", undefined);
        }
      }, 150);
    });
  } catch {
    return;
  }
  app.on("before-quit", () => watcher.close());
}

// What the approval inbox and the task chips render: awaiting-approval
// messages plus derived per-task messaging state. Pushed on every change
// (deduped, see messaging-push.ts); a window that fetches it itself
// invalidates the dedupe so it is never skipped against a snapshot that
// window may not hold.
const messagingPusher = createDedupedPusher<MessagingChangedPayload>({
  load: async () => {
    const [approvals, states] = await Promise.all([
      core.commands.listPendingApprovals(),
      core.commands.getMessagingStates(),
    ]);
    return { approvals, states };
  },
  send: (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "core:messaging-changed", payload);
    }
  },
  onError: () => {
    // A half-written messages.json mid-atomic-rename can fail a read; the
    // next change (the rename completing) pushes again.
  },
});

let messagingWatchDebounce: ReturnType<typeof setTimeout> | undefined;
/**
 * The pi extension (and any other core instance) writes messages through
 * its own core, which never emits our `messages-changed` event: watch
 * `<stateDir>/messages` for `messages.json` and push + run a launcher pass
 * (a freshly pending message may need its target woken). The doorbell and
 * attachment subfolders change on every send/claim and are ignored.
 */
function watchMessagingFiles(): void {
  let watcher: FSWatcher;
  try {
    const messagesDir = resolveStatePaths(activeStateDir).messagesDir;
    mkdirSync(messagesDir, { recursive: true });
    watcher = watch(messagesDir, (_event, filename) => {
      if (!isMessagesLogChange(filename)) return;
      clearTimeout(messagingWatchDebounce);
      messagingWatchDebounce = setTimeout(() => {
        void messagingPusher.push();
        void backgroundLauncher.runPass();
      }, 150);
    });
  } catch {
    return;
  }
  app.on("before-quit", () => watcher.close());
}

// Serialized form of the last board pushed to windows. The state-file
// watcher fires for *every* write to tasks.json/workspace-bindings.json -
// this process's own mutations (already pushed through core's
// `board-changed` event) and an extension re-saving unchanged bindings
// mid-turn alike - and each push replaces the board wholesale in every
// renderer hook (App, Sidebar, Board, each TaskWorkspace), re-rendering the
// whole UI. Measured ~2-3 redundant pushes/s while an agent streams (see
// e2e/perf-flood.spec.ts); the watcher path skips a board identical to the
// last one pushed.
let lastPushedBoardJson: string | undefined;

function pushBoardToWindows(
  columns: BoardColumn[],
  options: { force?: boolean } = {},
): void {
  const json = JSON.stringify(columns);
  if (!options.force && json === lastPushedBoardJson) return;
  lastPushedBoardJson = json;
  for (const win of BrowserWindow.getAllWindows()) {
    safeSend(win.webContents, "core:board-changed", { columns });
  }
}

let stateWatchDebounce: ReturnType<typeof setTimeout> | undefined;
function watchStateFiles(): void {
  let watcher: FSWatcher;
  try {
    // A fresh install has no state dir until core's first write; watch()
    // throws ENOENT on a missing path and the watcher would never arm.
    mkdirSync(activeStateDir, { recursive: true });
    watcher = watch(activeStateDir, (_event, filename) => {
      if (!filename || !/^(tasks|workspace-bindings)\.json$/.test(filename)) {
        return;
      }
      clearTimeout(stateWatchDebounce);
      stateWatchDebounce = setTimeout(() => {
        void core.commands
          .listBoard()
          .then((columns) => pushBoardToWindows(columns))
          .catch(() => {
            // A half-written file mid-atomic-rename can fail a read; the next
            // watch event (the rename completing) retries.
          });
        // An external core instance's launchTask never emits our
        // `board-changed` event "-" this state-file watcher push is this
        // process's only signal that such a launch may be waiting (see
        // background-launcher.ts's matching trigger).
        void backgroundLauncher.runPass();
      }, 150);
    });
  } catch {
    return; // state dir may not exist yet on a totally fresh install
  }
  app.on("before-quit", () => watcher.close());
}

let presencePollTimer: ReturnType<typeof setInterval> | undefined;

/**
 * Presence pushes skip a window whose last push was identical (most ticks:
 * heartbeats are ~60s apart), sparing three renderer subscribers a
 * wholesale state replace + re-render every 5s. The renderer has no initial
 * presence fetch, so the dedupe is per window, reset when it (re)loads, and
 * an identical payload is still re-sent after 30s (see `createPushDedupe`).
 */
const presencePushDedupe = createPushDedupe({ maxSuppressMs: 30_000 });

let presencePoll: (() => Promise<void>) | undefined;

/**
 * Runs (or joins) a presence poll tick (`pollPresenceTick`), single-flighted:
 * the interval and pty-exit triggers never run it concurrently — a trigger
 * mid-tick schedules one trailing tick instead — and a failed tick is
 * logged, never an unhandled rejection.
 */
function pollPresenceOnce(): Promise<void> {
  presencePoll ??= createSingleFlight(
    async () => {
      await passTimer.run("presence", pollPresenceTick, (n) => n);
    },
    (error) => {
      console.error("[presence] poll failed:", error);
    },
  );
  return presencePoll();
}

/**
 * One poll tick: presence for every non-done task, pushed as a single
 * taskId -> {live, runningTurn} map to every open window. Stops itself (and
 * is restarted by `startPresencePolling`) once no window is left open, so
 * exactly one timer ever runs regardless of window count.
 */
async function pollPresenceTick(): Promise<number> {
  const windows = BrowserWindow.getAllWindows();
  if (windows.length === 0) {
    stopPresencePolling();
    return 0;
  }
  const columns = await core.commands.listBoard();
  const tasks = columns
    .filter((column) => column.phase !== "done")
    .flatMap((column) => column.groups.flatMap((group) => group.tasks));
  const entries = await Promise.all(
    tasks.map(async (task) => {
      const status = await harness.presence(task.id);
      // Outside-observation corroboration (see presence-corroboration.ts):
      // cross-checks the reported presence record against the
      // app's own pane-pid registry before trusting its turn/outcome
      // semantics.
      const corroborated = corroboratePresence(status, lookupPanePid(task.id));
      const ended = corroborated.ended;
      return [
        task.id,
        {
          live: corroborated.live,
          runningTurn: corroborated.runningTurn,
          corroboration: corroborated.corroboration,
          ...(corroborated.heartbeatAt
            ? { heartbeatAt: corroborated.heartbeatAt }
            : {}),
          // Status + note only: `ended.notified` is main's own one-shot
          // bookkeeping (see access/session-presence-access.ts) and never
          // crosses the bridge.
          ...(ended
            ? {
                ended: {
                  status: ended.status,
                  ...(ended.note ? { note: ended.note } : {}),
                },
              }
            : {}),
          // Live self-reported done/blocked verdict (distinct from `ended`
          // "-" see `CorroboratedPresence.outcome`'s doc comment).
          ...(corroborated.outcome ? { outcome: corroborated.outcome } : {}),
          ...(corroborated.status ? { status: corroborated.status } : {}),
        },
      ] as const;
    }),
  );
  const payload: PresenceChangedPayload = Object.fromEntries(entries);
  // A queued Review whose agent is at its prompt again gets typed now.
  void queuedReviews.retry((taskId) => ({
    pane: Boolean(lookupPanePid(taskId)),
    presence: payload[taskId],
  }));
  // Messages for an idle agent with a deliver command (Codex: `codex queue`).
  void runHarnessDeliveryPass(payload);
  // Warm closed-tab sessions: remember who is mid-turn (never evicted), and
  // end any whose task left the active set (Done, deleted) so a merged
  // task's worktree cleanup isn't blocked by a lingering pi.
  runningTaskIds = new Set(
    entries.filter(([, p]) => p.runningTurn).map(([taskId]) => taskId),
  );
  warmSessions.reconcile(new Set(tasks.map((task) => task.id)));
  const json = JSON.stringify(payload);
  for (const win of windows) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    if (!presencePushDedupe.shouldSend(win.webContents.id, json)) continue;
    safeSend(win.webContents, "core:presence-changed", payload);
  }
  // Launched tasks' running-ness can only change here between other
  // triggers (a turn started/ended with no board/pty-exit event of its
  // own) "-" see background-launcher.ts's "on each presence poll tick".
  void backgroundLauncher.runPass();
  // Diagnostics: warn when a `new` session never wrote its file (~20 s).
  void core.commands.checkPendingSessionFiles().catch(() => {});
  debugLog(
    "presence",
    `tasks=${tasks.length} live=${entries.filter(([, p]) => p.live).length} running=${runningTaskIds.size} windows=${windows.length}`,
  );
  return tasks.length;
}

/**
 * Presence poll interval in milliseconds. Configurable via
 * `HARBORMASTER_PRESENCE_POLL_MS` so e2e tests can use a short interval
 * (e.g. 250ms) without changing production behaviour (default: 5000ms).
 */
const PRESENCE_POLL_MS = Math.max(
  100,
  Number(process.env.HARBORMASTER_PRESENCE_POLL_MS ?? 5_000),
);

function startPresencePolling(): void {
  if (presencePollTimer) return;
  presencePollTimer = setInterval(() => {
    void pollPresenceOnce();
  }, PRESENCE_POLL_MS);
  void pollPresenceOnce();
}

function stopPresencePolling(): void {
  if (!presencePollTimer) return;
  clearInterval(presencePollTimer);
  presencePollTimer = undefined;
}

// Last warning string pushed to windows, so an unbroken run of identical
// failures (a real gh/API error, never connectivity -- see below) never
// spams the same banner every tick -- only a changed (or newly-cleared)
// warning is pushed again.
let lastPushedRefreshWarning: string | undefined;

function pushRefreshWarning(warning: string | undefined): void {
  if (warning === lastPushedRefreshWarning) return;
  const previous = lastPushedRefreshWarning;
  lastPushedRefreshWarning = warning;
  // The toast's text in main.log (once per change, like the push): the
  // diagnostics bundle otherwise only shows a warning count per tick.
  if (warning === undefined) {
    if (previous !== undefined) console.log("[refresh] warning cleared");
    return;
  }
  console.warn(`[refresh] warning: ${truncateLogText(warning, 1000)}`);
  for (const win of BrowserWindow.getAllWindows()) {
    safeSend(win.webContents, "core:refresh-warning", warning);
  }
}

// Every finished refresh tick: views derived from refresh-time state (the
// Rules page's listing and activity) re-read on it. Not deduped: it is
// the tick itself.
function pushRefreshed(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    safeSend(win.webContents, "core:refreshed", undefined);
  }
}

// Last connectivity state pushed to windows, deduped the same way as
// refresh warnings: a long run of identical ticks (every offline poll, or
// every healthy 30s tick) never re-announces a state the renderer's banner
// is already showing.
let lastPushedConnectivityState: ConnectivityState | undefined;

function pushConnectivityState(state: ConnectivityState): void {
  if (state === lastPushedConnectivityState) return;
  lastPushedConnectivityState = state;
  for (const win of BrowserWindow.getAllWindows()) {
    safeSend(win.webContents, "core:connectivity", state);
  }
}

// One refresh: calls the core's refresh() (PR status + movers + archive
// sweep; see CoreCommands.refresh) and pushes any warning to every open
// window, deduped against the immediately preceding push. Connectivity-class
// failures (offline, DNS down, ...) never reach `warnings` -- core's
// refresh() already separates those into `result.connectivity` (see
// engines/connectivity.ts); this only has to forward that marker instead of
// ever turning it into a warning toast. refresh() itself never throws on a
// single task's PR failure, but a harder failure (gh entirely missing,
// config load failure, ...) can still reject the promise -- caught here so
// the single automation timer (see /AGENTS.md "Movers tick only in the
// app") never dies and keeps ticking regardless; a thrown connectivity-
// shaped message is classified the same way a per-task one would be.
// Shared by the connectivity loop and the `core:refresh` IPC handler, so a
// manually-triggered refresh pushes (and returns) warnings exactly the same
// way.
async function performRefresh(): Promise<{
  warnings: string[];
  connectivity?: { offline: true; failedChecks: number };
}> {
  try {
    // Live pane cwds: neither a mover-driven landing nor the done-cleanup
    // retry may remove a worktree a pane is still running in. Overlapping
    // calls (timer + manual `g`) are joined by core's single-flight refresh.
    const result = await core.commands.refresh({
      protectedPaths: activeSessionCwds(),
    });
    pushRefreshWarning(
      result.warnings.length > 0 ? result.warnings.join("; ") : undefined,
    );
    pushRefreshed();
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isConnectivityError(message)) {
      return { warnings: [], connectivity: { offline: true, failedChecks: 1 } };
    }
    console.error("[main] refresh failed:", error);
    pushRefreshWarning(message);
    pushRefreshed();
    return { warnings: [message] };
  }
}

// Drives the 30s/10s refresh cadence and the offline/reconnecting/restored
// banner state (see connectivity-loop.ts for the pure state machine this
// wires up). `net.isOnline()` is a fast local hint checked before any gh
// work: offline, every task's `gh` call is skipped outright instead of each
// failing individually with "check your internet".
const pruneGate = createIntervalGate(PRUNE_INTERVAL_MS);

/** Hourly message-attachment prune (task-messaging decision 12), riding the refresh loop; failures are logged, never thrown. */
function maybePruneMessageAttachments(): void {
  if (!pruneGate.tryAcquire()) return;
  core.commands.pruneMessageAttachments().catch((error: unknown) => {
    console.error("[main] message attachment prune failed:", error);
  });
}

const connectivityLoop = createConnectivityLoop({
  isOnline: () => net.isOnline(),
  performRefresh: () =>
    passTimer.run("refresh", async () => {
      maybePruneMessageAttachments();
      const result = await performRefresh();
      return {
        offline: Boolean(result.connectivity),
        warnings: result.warnings,
      };
    }),
  onStateChange: pushConnectivityState,
});

function startRefreshLoop(): void {
  connectivityLoop.start();
}

function stopRefreshLoop(): void {
  connectivityLoop.stop();
}

// Sleep/wake: a closed laptop lid stops both timers outright (no point
// polling presence or hammering gh while asleep) and restarts them ~3s
// after wake, since the network interface needs a beat to come back up --
// an immediate tick right on resume would just fail the same way it did
// before this feature existed. The real `suspend`/`resume` events are
// main-process-only and exercised for real only by hand (sleep the laptop);
// `wirePowerGating`'s state machine is what's unit-tested. Wired inside
// `app.whenReady()` below: `powerMonitor` is only usable once Electron is
// ready.
function wireSleepWakeGating(): void {
  wirePowerGating({
    onSuspend: (cb) => powerMonitor.on("suspend", cb),
    onResume: (cb) => powerMonitor.on("resume", cb),
    stopAll: () => {
      stopRefreshLoop();
      stopPresencePolling();
    },
    startAll: () => {
      startRefreshLoop();
      startPresencePolling();
    },
  });
}

// Wake / crash breadcrumbs in <userData>/logs/wake.log: power and lock
// events, renderer and GPU process exits, and the renderer's console errors
// plus `[terminal]` lines. Display trouble after sleep can't be reproduced
// in tests, so each real occurrence must leave evidence behind.
const wakeLog = createWakeLog(
  join(app.getPath("userData"), "logs", "wake.log"),
);

function wireWakeLog(): void {
  powerMonitor.on("suspend", () => wakeLog("power: suspend"));
  powerMonitor.on("resume", () => wakeLog("power: resume"));
  powerMonitor.on("lock-screen", () => wakeLog("power: lock-screen"));
  powerMonitor.on("unlock-screen", () => wakeLog("power: unlock-screen"));
  app.on("child-process-gone", (_event, details) => {
    if (details.type === "GPU") wakeLog(`gpu-process-gone: ${details.reason}`);
    console.error(
      `[main] child-process-gone: type=${details.type} reason=${details.reason}`,
    );
  });
}

function registerPtyIpc(): void {
  ipcMain.handle(
    "pty:create",
    async (
      event,
      options: TerminalCreateOptions,
    ): Promise<TerminalCreateResult> => {
      const sender = event.sender;
      // e2e only: a slow create, like a restart restoring many panes at once
      // (each ~600 ms), so a spec can resize a pane while it is in flight.
      const createDelayMs = Number(
        process.env.HARBORMASTER_E2E_PTY_CREATE_DELAY_MS,
      );
      if (createDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, createDelayMs));
      }
      if (options.primary && options.taskId) {
        await promptReleases.get(options.taskId);
      }

      // Only a task workspace's first ("primary") panel ever runs pi, and
      // only when the task has a workspace binding (a worktree to run it
      // in); split panels and scratch tasks always get a plain
      // `$SHELL` in the same cwd (see AGENTS.md: harnesses are adapters,
      // core only ever hands back a launch spec "-" this is the one place
      // that spec is turned into a pty). Shared with the background
      // launcher (see primary-launch.ts) so a task launches identically
      // whichever path started it.
      const resolution =
        options.primary && options.taskId
          ? await resolvePrimaryLaunch(
              options.taskId,
              activeStateDir,
              core.commands,
              harnessForTask,
              // An interactive pane never bypasses permissions (R7).
              { permissions: "default", ...(await openUrlLaunchOptions()) },
            )
          : undefined;
      const launchRefused =
        resolution?.sessionBusy ??
        (resolution?.spec ? launchRefusal(resolution.spec) : undefined);
      if (launchRefused && options.taskId) {
        console.error(
          `[primary-launch] task ${options.taskId}: ${launchRefused}`,
        );
        void core.commands
          .updateTaskState(options.taskId, { lastError: launchRefused })
          .catch(() => {});
      }
      const spec = launchRefused ? undefined : resolution?.spec;
      // A primary pane whose worktree directory has vanished must not spawn
      // pi (or a shell) into that dead cwd — that is the bare `[process
      // exited with code 1]`. Drop the cwd so the pane opens a shell in the
      // app's own directory and tell the renderer to explain the situation.
      const worktreeMissing = resolution?.worktreeMissing === true;
      const effectiveCwd = worktreeMissing ? undefined : options.cwd;
      if (options.primary && options.taskId) {
        if (worktreeMissing) {
          console.error(
            `[primary-launch] task ${options.taskId}: worktree missing, opening a shell instead`,
          );
        } else if (resolution?.commandMissing) {
          console.error(
            `[primary-launch] task ${options.taskId}: harness command not found, falling back to a shell`,
          );
        } else if (resolution) {
          console.log(
            `[primary-launch] task ${options.taskId}: harness=${resolution.harnessId ?? "-"} sessionMode=${resolution.sessionMode ?? "-"}`,
          );
        }
      }

      const spawnedAtMs = Date.now();
      const { id, fellBackToShell } = createSession(
        options.cols,
        options.rows,
        {
          onData: (data) => safeSend(sender, "pty:data", { id, data }),
          onExit: (exitCode) => {
            // Same rule as a background launch (startBackgroundLaunch): a
            // prompt-carrying agent that died right after spawn gets its
            // prompt back once; a repeat is reported on the task.
            if (
              spec &&
              options.taskId &&
              resolution?.carriesInitialPrompt &&
              Date.now() - spawnedAtMs < DIED_AT_LAUNCH_MS
            ) {
              releasePromptOf(options.taskId, Date.now() - spawnedAtMs);
            }
            safeSend(sender, "pty:exit", { id, exitCode });
            untrackSession(sender.id, id);
            // Instant death: the pane-pid registry entry is already gone by
            // now (ptySessions drops it synchronously on the process's own
            // exit, ahead of this callback) "- re-run the full presence
            // computation right away instead of waiting out the ~5s poll
            // tick, so a task whose primary pane just died (or ended) shows
            // idle/ended immediately. `usePresenceMap` replaces its state
            // wholesale on every push, so this must recompute every task,
            // not just this one.
            if (options.primary && options.taskId) {
              void pollPresenceOnce();
              // A primary pty exiting frees a launch slot "-" see
              // background-launcher.ts's "on each ... pty exit" trigger.
              void backgroundLauncher.runPass();
            }
          },
        },
        {
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(spec ? { spec } : {}),
          ...(options.taskId ? { taskId: options.taskId } : {}),
          ...(options.primary ? { primary: options.primary } : {}),
          ...(resolution?.harnessId ? { harness: resolution.harnessId } : {}),
        },
      );
      // Tracked per webContents: if it is torn down before the renderer
      // calls `terminal.dispose()` (window force-closed, crashed, or the app
      // quits mid-session), `createWindow`'s single per-window 'destroyed'
      // listener disposes every pty it owns - no per-session listener (one
      // per spawn/attach piled up past MaxListeners across reloads).
      trackSession(sender.id, id);

      return {
        id,
        fellBackToShell,
        worktreeMissing,
        ...(launchRefused ? { launchRefused } : {}),
        ...(fellBackToShell && resolution?.agentCommand
          ? { missingCommand: resolution.agentCommand }
          : {}),
      };
    },
  );

  // Attach (wave-2 task brief point 4): the primary TerminalPane tries this
  // first. If the task has a live app-owned primary pty with no renderer
  // attached yet (a background launch nobody has opened), rebind its
  // data/exit callbacks to this webContents "-" same safeSend/track/
  // destroyed-cleanup semantics as `pty:create` "-" and return its
  // snapshot + pid. `undefined` when there is nothing to attach to (never
  // launched, already exited, or already attached); the renderer falls
  // back to `pty:create` exactly as it would for a task launched the
  // ordinary way. The takeover guard treats this as "ours" because
  // `core:presence`'s `ownedByApp` is already true the moment the
  // background session starts (it is in the same pane-pid registry a
  // renderer-launched primary uses) "-" it never shows the takeover dialog
  // for a paneless app-owned pty, and never spawns a second pi for the same
  // task.
  ipcMain.handle(
    "pty:attachPrimary",
    (
      event,
      taskId: string,
      cols: number,
      rows: number,
    ): { id: string; snapshot: string } | undefined => {
      const sender = event.sender;
      // `attachPrimarySession` resolves (and may deliver pty output) fully
      // synchronously from here, but the callbacks it's given need the
      // session id it's about to return "-" captured through this mutable
      // box instead of a forward reference to the not-yet-assigned result.
      const ref: { id: string } = { id: "" };
      const attached = attachPrimarySession(taskId, cols, rows, {
        onData: (data) => safeSend(sender, "pty:data", { id: ref.id, data }),
        onExit: (exitCode) => {
          safeSend(sender, "pty:exit", { id: ref.id, exitCode });
          untrackSession(sender.id, ref.id);
          void pollPresenceOnce();
          void backgroundLauncher.runPass();
        },
      });
      if (!attached) return undefined;
      ref.id = attached.id;
      // Reopened with a pane again: it is no longer a warm closed-tab session.
      warmSessions.forget(attached.id);
      // Same per-window 'destroyed' cleanup as `pty:create` (see there).
      trackSession(sender.id, attached.id);
      return { id: attached.id, snapshot: attached.snapshot };
    },
  );

  ipcMain.on("pty:write", (_event, id: string, data: string) => {
    writeToSession(id, data);
    // The user submitting input into a task's agent (decision #18: this
    // signal comes from the pty input path, not the agent): resets the
    // message loop cap and ends "waiting on parent". Enter only, so a
    // keystroke never costs a state write.
    const taskId = getSession(id)?.taskId;
    if (taskId && data.includes("\r")) {
      void core.commands.recordUserInput(taskId).catch(() => {});
    }
  });

  ipcMain.on("pty:resize", (_event, id: string, cols: number, rows: number) => {
    resizeSession(id, cols, rows);
  });

  // Flow control (see main/pty-data-batcher.ts): the pane acks each chunk
  // once xterm has parsed it.
  ipcMain.on("pty:ack", (_event, id: string, chars: number) => {
    acknowledgeSessionData(id, chars);
  });

  ipcMain.handle("pty:dispose", (event, id: string) => {
    untrackSession(event.sender.id, id);
    disposeSession(id);
  });

  // A pane closed by the user (tab close) releases its pty instead of
  // killing it: a task's primary goes back to the background (headless
  // screen mirror, same path as a window reload's `releaseSessionsFor`) so
  // reopening the tab re-attaches to the SAME pi instead of cold-starting a
  // new one (resume + MCP reconnect took several seconds), and closing the
  // tab of a running task no longer kills its agent mid-run. It stays
  // tracked to this webContents so the window's 'destroyed'/'closed' cleanup
  // (and app quit) still disposes it. Everything that is not a task primary
  // (split shells, shell fallbacks) is disposed as before.
  ipcMain.handle("pty:release", (event, id: string, screen?: unknown) => {
    if (
      detachPrimarySession(id, typeof screen === "string" ? screen : undefined)
    ) {
      warmSessions.add(id);
      return;
    }
    untrackSession(event.sender.id, id);
    disposeSession(id);
  });

  ipcMain.handle("pty:exists", (_event, id: string) => Boolean(getSession(id)));
}

function createWindow(): void {
  // E2e runs on a developer's live desktop: park fixture windows far
  // offscreen so a human can't wander into a throwaway instance and "use" it
  // (it happened — a real task was typed into a test window's fake board).
  const offscreen = Boolean(process.env.HARBORMASTER_WINDOW_OFFSCREEN);
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    // focusable:false matters as much as the position: an offscreen window
    // that takes key focus swallows the developer's real keystrokes into
    // test fixtures (observed: stray typed chars inside an e2e task title).
    // Playwright input is CDP-synthetic and needs no OS focus.
    // enableLargerThanScreen (macOS): a CI runner's small display must not
    // clamp the sizes specs ask for (`setSize(1280, 1000)` came out 646 px
    // tall), so layouts match a developer's machine.
    ...(offscreen
      ? {
          x: -4200,
          y: -4200,
          skipTaskbar: true,
          focusable: false,
          enableLargerThanScreen: true,
        }
      : {}),
    // The --background design token (#1e1e1e): no flash before first paint.
    backgroundColor: "#1e1e1e",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The preload also runs in the URL pane's iframes, where it installs
      // only a cookie jar and never the API (preload/frame-cookies-shim.ts).
      nodeIntegrationInSubFrames: true,
    },
  });

  // Capture the id up front: by the time 'closed' fires, `win.webContents`
  // may already be destroyed/inaccessible.
  const webContentsId = win.webContents.id;

  if (offscreen) {
    // The constructor's size is still clamped to a small display (a CI
    // runner's): set it again now that enableLargerThanScreen applies, so
    // every spec starts at 1280x800 like on a developer's machine.
    win.setBounds({ x: -4200, y: -4200, width: 1280, height: 800 });
    // Test mode is fully invisible, not just off to the side: macOS may
    // clamp an offscreen window back onto the screen. Opacity 0 keeps it
    // composited (frames, rAF, screenshots all work) but unseen, and
    // ignoring mouse events stops an invisible window eating real clicks.
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
  }
  win.once("ready-to-show", () =>
    offscreen ? win.showInactive() : win.show(),
  );
  win.on("focus", () => {
    checkInstalledUpdate();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  // Cmd+W (mac) or Ctrl+W (other) closes the focused task workspace, not the
  // window.  Using `isCloseTabChord` scopes Ctrl+W to mac-only for pty
  // (delete-word-backward) — it must not be intercepted on darwin.
  win.webContents.on("before-input-event", (event, input) => {
    if (isCloseTabChord(input, process.platform)) {
      event.preventDefault();
      safeSend(win.webContents, "app:close-tab", undefined);
      return;
    }
    // Sidebar keyboard cycling: Cmd+Shift+Up/Down on mac, Ctrl+Shift elsewhere.
    // Scoped to Cmd-only on darwin so Ctrl+Shift+Up/Down reaches the pty.
    if (isSidebarCycleChord(input, process.platform)) {
      event.preventDefault();
      const direction = input.key === "ArrowUp" ? "up" : "down";
      safeSend(win.webContents, "app:cycle-task", direction);
    }
  });

  // Navigation guard (checklist §0.7): prevent Chromium from navigating the
  // renderer to file:// URLs (e.g. when the user drops a Finder file onto
  // the window outside a handled drop zone).  Allow the dev-server URL.
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  win.webContents.on("will-navigate", (navEvent, url) => {
    const current = win.webContents.getURL();
    if (url === current) return;
    if (rendererUrl && url.startsWith(rendererUrl)) return;
    navEvent.preventDefault();
  });

  // Dispose this window's ptys as soon as it closes, and (belt-and-
  // suspenders, deliberately redundant) when its webContents is destroyed
  // by any other route — so pty processes never outlive the window whose
  // panels owned them. Exactly one listener of each per window, however
  // many ptys it spawns or attaches (`disposeSessionsFor` is idempotent).
  win.on("closed", () => {
    disposeSessionsFor(webContentsId);
    presencePushDedupe.reset(webContentsId);
  });
  win.webContents.once("destroyed", () => disposeSessionsFor(webContentsId));

  // Every (re)load starts a renderer with empty presence state and no fetch
  // of its own: forget what this window was last sent and push right away.
  win.webContents.on("did-finish-load", () => {
    presencePushDedupe.reset(webContentsId);
    void pollPresenceOnce();
  });

  // A reload (dev full reload, Cmd+R) or a crashed renderer keeps this
  // webContents alive, so the per-window 'destroyed' cleanup never runs and
  // the panes' own unmount cleanup never ran either. Without this, every
  // reload spawned a second pi per task on the same session file while the
  // old one kept running invisibly.
  win.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      releaseSessionsFor(webContentsId);
    }
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    wakeLog(`render-process-gone: ${details.reason}`);
    console.error(`[main] render-process-gone: reason=${details.reason}`);
    releaseSessionsFor(webContentsId);
  });
  win.webContents.on("console-message", (_event, level, message) => {
    if (isWakeLogWorthy(level, message)) wakeLog(`renderer: ${message}`);
  });

  if (is.dev && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

/**
 * The renderer's only way to open a link in the user's default browser (it
 * has no Node/shell access). Every URL is checked against the allowlist in
 * external-url.ts first (github.com, plus the GitHub Enterprise hosts of
 * discovered repositories); anything else resolves `false` and is never
 * handed to the OS.
 */
function registerShellIpc(): void {
  ipcMain.handle(
    "shell:openExternal",
    async (_event, url: unknown): Promise<boolean> => {
      if (!isAllowedExternalUrl(url)) {
        // Not github.com: allow a GitHub Enterprise host only when a
        // discovered repository actually lives there, and the configured
        // Jira site (both looked up on demand).
        const [repositories, settings] = await Promise.all([
          core.commands.listRepositories().catch((error: unknown) => {
            console.warn(
              "[main] shell:openExternal could not list repositories:",
              error,
            );
            return [];
          }),
          core.commands.getSettings().catch((error: unknown) => {
            console.warn(
              "[main] shell:openExternal could not read settings:",
              error,
            );
            return undefined;
          }),
        ]);
        const jiraHost = jiraHostFromSiteUrl(
          settings?.sources.find((source) => source.id === "jira")?.settings
            .siteUrl,
        );
        const hosts = [
          ...githubHostsFromRepositoryIds(repositories.map((repo) => repo.id)),
          ...(jiraHost ? [jiraHost] : []),
        ];
        if (!isAllowedExternalUrl(url, hosts)) return false;
      }
      try {
        await shell.openExternal(url);
        return true;
      } catch (error) {
        console.error("[main] shell.openExternal failed:", error);
        return false;
      }
    },
  );

  // "Reveal in Finder" (Orca polish item 6 context menu): same allowlist
  // shape as openExternal above, but for local paths "-" only a worktree
  // path inside a known checkout or its parent, or anything under this
  // app's own state dir (task worktrees included), is ever handed to the OS file manager (see reveal-path.ts).
  ipcMain.handle(
    "shell:revealInFolder",
    async (_event, targetPath: unknown): Promise<boolean> => {
      const roots = await allowedLocalPathRoots();
      if (typeof targetPath !== "string" || !targetPath) return false;
      if (!isAllowedRevealPath(canonicalLocalPath(targetPath), roots)) {
        return false;
      }
      shell.showItemInFolder(targetPath);
      return true;
    },
  );

  // "Open in …" (see open-in.ts): the apps on this host that can open a
  // task's worktree folder, probed once per process (an app installed
  // mid-session shows up after a restart).
  ipcMain.handle("app:openConfigFile", (_event, appId: unknown) =>
    openConfigFile(appId),
  );

  ipcMain.handle("app:openInApps", (): OpenInAppSummary[] => {
    openInAppsCache ??= openInStubFile()
      ? // E2E stub: the whole catalog, so tests never depend on what the
        // machine running them has installed.
        OPEN_IN_APPS.map(({ id, label, kind }) => ({ id, label, kind }))
      : availableOpenInApps({
          platform: currentOpenInPlatform(),
          homeDir: homedir(),
          exists: existsSync,
          which: whichSync,
        });
    return openInAppsCache;
  });

  // Same allowlist as reveal above, plus: the target must be an existing
  // directory and the id a catalog entry (no fallback to the OS default
  // handler). With HARBORMASTER_OPEN_IN_STUB=<file>, the argv that would
  // run is appended to <file> (one JSON array per line) instead.
  ipcMain.handle(
    "app:openIn",
    async (
      _event,
      targetPath: unknown,
      appId: unknown,
    ): Promise<OpenInResult> => {
      const app = getOpenInApp(appId);
      if (!app) return { ok: false, error: "Unknown app" };
      const roots = await allowedLocalPathRoots();
      if (
        typeof targetPath !== "string" ||
        !targetPath ||
        !isAllowedRevealPath(canonicalLocalPath(targetPath), roots)
      ) {
        console.warn(
          "[main] open-in refused a path outside the allowlist:",
          targetPath,
        );
        return { ok: false, error: "Path is outside the allowed folders" };
      }
      let dir = resolvePath(targetPath);
      let openable = false;
      try {
        const stat = statSync(dir);
        // A file (the Rules page's "Open in editor" on a rules YAML): an
        // editor opens the file itself, any other app its folder.
        openable = stat.isDirectory() || stat.isFile();
        if (stat.isFile() && app.kind !== "editor") dir = dirname(dir);
      } catch {
        // missing: refused below
      }
      if (!openable) return { ok: false, error: "Folder does not exist" };
      const argv = buildOpenInArgv(app, dir, currentOpenInPlatform());
      if (!argv.ok) return argv;
      const stub = openInStubFile();
      if (stub) {
        appendFileSync(
          stub,
          `${JSON.stringify([argv.command, ...argv.args])}\n`,
        );
        return { ok: true };
      }
      return runOpenInArgv(argv.command, argv.args, app.label);
    },
  );
}

let openInAppsCache: OpenInAppSummary[] | undefined;

/**
 * Settings → "Edit in config.json" (docs/settings.md S1): open core's
 * config file, in catalog editor `appId` when given one, else in the OS
 * default app for `.json`. Main resolves the path itself (the renderer
 * never names or touches the file). With HARBORMASTER_OPEN_IN_STUB=<file>
 * the argv is appended to <file> instead (`["open-path", file]` for the
 * OS default).
 */
async function openConfigFile(appId: unknown): Promise<OpenInResult> {
  const file = resolveStatePaths(activeStateDir).configFile;
  if (!existsSync(file)) {
    return { ok: false, error: "config.json does not exist yet" };
  }
  const stub = openInStubFile();
  const editor = getOpenInApp(appId);
  if (editor?.kind === "editor") {
    const argv = buildOpenInArgv(editor, file, currentOpenInPlatform());
    if (argv.ok) {
      if (stub) {
        appendFileSync(
          stub,
          `${JSON.stringify([argv.command, ...argv.args])}\n`,
        );
        return { ok: true };
      }
      return runOpenInArgv(argv.command, argv.args, editor.label);
    }
  }
  if (stub) {
    appendFileSync(stub, `${JSON.stringify(["open-path", file])}\n`);
    return { ok: true };
  }
  const error = await shell.openPath(file);
  return error ? { ok: false, error } : { ok: true };
}

function openInStubFile(): string | undefined {
  return process.env.HARBORMASTER_OPEN_IN_STUB || undefined;
}

/** `which`-equivalent for the Linux open-in availability probe. */
function whichSync(bin: string): boolean {
  return (process.env.PATH ?? "")
    .split(":")
    .some((dir) => dir.length > 0 && existsSync(join(dir, bin)));
}

/**
 * The local folders the renderer may ask main to reveal or open: this app's
 * state dir, every discovered repository's checkout, and each checkout's
 * parent (where legacy `.harbormaster-worktrees/` folders sit; current task
 * worktrees are under the state dir, `<stateDir>/worktrees/`). See
 * reveal-path.ts.
 */
async function allowedLocalPathRoots(): Promise<string[]> {
  // No direct `codeRoot` getter on the command API; derive the allowed
  // roots from discovered repositories instead.
  // Registered folders (the composer's "Open folder…") count too: a
  // non-git folder task runs in place there, outside every repository and
  // the state dir, and its workspace must still open.
  const [repositories, locations] = await Promise.all([
    core.commands.listRepositories().catch(() => []),
    core.commands.listLocations().catch(() => []),
  ]);
  return [
    activeStateDir,
    ...repositories.flatMap((repo) => [repo.root, dirname(repo.root)]),
    ...locations.map((location) => location.path),
  ].map(canonicalLocalPath);
}

/**
 * OS notifications + dock badge (daily-driver switch, task B). The renderer
 * owns every bit of *when* decision logic (unread transitions, the
 * `harbormaster.notifications` localStorage escape hatch "- see
 * lib/unread.ts and lib/notifications.ts); main only ever displays what it
 * is told to, plus its own independent `HARBORMASTER_NOTIFICATIONS=off` kill
 * switch (so a notification can be silenced at the process level even if a
 * renderer bug ever called this anyway).
 */
/** The `terminal.screenReader` setting, last read through core. */
let screenReaderSetting = false;

async function readScreenReaderSetting(): Promise<void> {
  try {
    const settings = await core.commands.getSettings();
    screenReaderSetting = settings.values["terminal.screenReader"] === true;
  } catch {
    // Keep the last value; the next config change re-reads.
  }
}

/** Whether terminals keep xterm's screen-reader mirror (see registerAppIpc). */
function screenReaderMode(): boolean {
  return (
    process.env.HARBORMASTER_TERMINAL_A11Y_MIRROR === "1" || screenReaderSetting
  );
}

function registerAppIpc(): void {
  ipcMain.handle(
    "app:notify",
    (event, payload: { taskId: string; title: string; body: string }): void => {
      // Logged unconditionally (ahead of every flag/support check) so e2e can
      // assert the renderer->main IPC fired without asserting real OS
      // notification display (Electron has no notification inspection API,
      // and CI machines often have no notification center at all).
      console.log(
        `[main] app:notify received: ${payload.taskId} ${JSON.stringify(payload.title)}`,
      );
      if (process.env.HARBORMASTER_NOTIFICATIONS === "off") return;
      if (!Notification.isSupported()) return;
      const notification = new Notification({
        title: payload.title,
        body: payload.body,
      });
      const senderId = event.sender.id;
      notification.on("click", () => {
        const win = BrowserWindow.getAllWindows().find(
          (candidate) => candidate.webContents.id === senderId,
        );
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        // Same pattern as `app:cycle-task`: main only ever pushes the taskId,
        // the renderer's existing guarded `selectTask` path does the rest.
        safeSend(win.webContents, "app:open-task", payload.taskId);
      });
      notification.show();
    },
  );

  ipcMain.handle("app:setBadgeCount", (_event, count: unknown): void => {
    if (process.platform !== "darwin") return;
    const safeCount = typeof count === "number" && count > 0 ? count : 0;
    app.dock?.setBadge(safeCount > 0 ? String(safeCount) : "");
  });

  // P1-1: screen-reader mode, i.e. xterm's screen-reader mirror. Off unless
  // the `terminal.screenReader` setting turns it on (decided 2026-11-19: it
  // froze the window for 26 s under a real Pi flood, and Electron's
  // accessibility signal also fires for apps that are not screen readers),
  // or HARBORMASTER_TERMINAL_A11Y_MIRROR=1 forces it (e2e text assertions).
  // Re-read on a config change and pushed to open panes.
  const pushScreenReaderMode = (): void => {
    const value = screenReaderMode();
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "terminal:screen-reader-mode-changed", value);
    }
  };
  const screenReaderLoaded = readScreenReaderSetting();
  ipcMain.handle("terminal:screen-reader-mode", async (): Promise<boolean> => {
    await screenReaderLoaded;
    return screenReaderMode();
  });
  core.events.on("config-changed", (payload) => {
    if (
      payload.changedKeys.some(
        (key) => key === "terminal" || key.startsWith("terminal."),
      )
    ) {
      void readScreenReaderSetting().then(pushScreenReaderMode);
    }
  });
}

/** The `harbormaster` CLI (agent hooks, MCP, diagnostics); `undefined` when not built/bundled. */
function cliPathForTools(): string | undefined {
  return cliPath;
}

// "New version available" card (see update-check.ts). Packaged builds ask
// GitHub Releases on startup and hourly (failures retry every 15 min and are
// logged, never shown); dev and e2e runs check only when
// `HARBORMASTER_UPDATE_URL` points somewhere (e2e serves a stub release),
// so no test ever calls the real GitHub API. `HARBORMASTER_UPDATE_CHECK=off`
// disables it outright.
const updateUrl =
  process.env.HARBORMASTER_UPDATE_URL ??
  (app.isPackaged ? DEFAULT_UPDATE_URL : undefined);
// Own instance: its 5-minute cache must not serve core's version polls, and
// the update URL is never a deployment stage.
const releaseVersions = new HttpVersionAccess(
  undefined,
  undefined,
  undefined,
  systemFetch,
);
let lastUpdateCheckError: string | undefined;
const updateChecker = createUpdateChecker({
  currentVersion: app.getVersion(),
  url: updateUrl ?? DEFAULT_UPDATE_URL,
  fetchText: async (url) => {
    const body = await releaseVersions.fetchText(url);
    lastUpdateCheckError = undefined;
    return body;
  },
  onError: (error) => {
    // Once per distinct failure, not every 15-minute retry.
    const message = error instanceof Error ? error.message : String(error);
    if (message === lastUpdateCheckError) return;
    lastUpdateCheckError = message;
    console.warn(`[main] update check failed: ${message}`);
  },
  onUpdate: (update: UpdateInfo) => {
    for (const win of BrowserWindow.getAllWindows()) {
      safeSend(win.webContents, "app:update-available", update);
    }
  },
});
app.on("will-quit", () => updateChecker.stop());

function startUpdateChecks(): void {
  if (!updateUrl || process.env.HARBORMASTER_UPDATE_CHECK === "off") return;
  updateChecker.start();
}

// e2e stamps a scratch "bundle" instead (HARBORMASTER_BUNDLE_EXECUTABLE);
// the app never sets it.
const bundleExecutable =
  process.env.HARBORMASTER_BUNDLE_EXECUTABLE ??
  (app.isPackaged ? process.execPath : undefined);
const appBundleGuard = bundleExecutable
  ? createAppBundleGuard({
      executablePath: bundleExecutable,
      infoPlistPath: join(dirname(bundleExecutable), "..", "Info.plist"),
    })
  : undefined;
let installedUpdate: InstalledUpdate | undefined;

/**
 * Whether the installed app was replaced since launch (see
 * app-bundle-guard.ts). The first time it was, every window is told so its
 * update card offers a restart while the window still works.
 */
function checkInstalledUpdate(): InstalledUpdate | undefined {
  if (installedUpdate) return installedUpdate;
  const replaced = appBundleGuard?.replacement();
  if (!replaced) return undefined;
  installedUpdate = {
    version: replaced.installedVersion ?? null,
    runningVersion: app.getVersion(),
  };
  console.log(
    `[main] app replaced on disk (running ${installedUpdate.runningVersion}, installed ${installedUpdate.version ?? "unknown"})`,
  );
  for (const win of BrowserWindow.getAllWindows()) {
    safeSend(win.webContents, "app:installed-update", installedUpdate);
  }
  return installedUpdate;
}

/** One stat every 5 s: the upgrade usually runs while the window already has focus (a pane's shell). */
const INSTALLED_UPDATE_POLL_MS = 5_000;

function startInstalledUpdateWatch(): void {
  if (!appBundleGuard) return;
  const timer = setInterval(() => {
    if (checkInstalledUpdate()) clearInterval(timer);
  }, INSTALLED_UPDATE_POLL_MS);
  timer.unref();
}

function restartIntoInstalledApp(): void {
  if (process.env.HARBORMASTER_WINDOW_OFFSCREEN) {
    console.log("[main] restart requested (test instance: quit only)");
  } else {
    console.log("[main] restarting into the installed app");
    app.relaunch();
  }
  app.quit();
}

/**
 * A window about to load (dock click with none open, Reload) would render
 * garbage from a replaced app, and there is no working window to show the
 * update card in: asks natively instead (`replacedAppPrompt`). Returns
 * `true` when the caller must not load the window.
 */
function restartIfBundleReplaced(): boolean {
  const update = checkInstalledUpdate();
  if (!update) return false;
  const prompt = replacedAppPrompt(update, runningTaskIds.size);
  const choice =
    prompt.choices[
      dialog.showMessageBoxSync({
        type: "info",
        message: prompt.message,
        detail: prompt.detail,
        buttons: prompt.buttons,
        defaultId: prompt.defaultId,
        cancelId: prompt.cancelId,
        noLink: true,
      })
    ];
  if (choice === "restart") restartIntoInstalledApp();
  else if (choice === "quit") app.quit();
  else console.log("[main] restart cancelled: agents are mid-turn");
  return true;
}

/** Best-effort `harbormaster automations list` for the diagnostics bundle. */
function automationsListOutput(): Promise<string> {
  const cli = cliPathForTools();
  if (!cli) return Promise.resolve("harbormaster CLI not found\n");
  return new Promise((resolveOutput) => {
    execFile(
      cli,
      ["automations", "list"],
      {
        timeout: 5_000,
        env: { ...process.env, HARBORMASTER_STATE_DIR: activeStateDir },
      },
      (error, stdout, stderr) => {
        resolveOutput(
          error
            ? `harbormaster automations list failed: ${error.message}\n${stdout}${stderr}`
            : stdout,
        );
      },
    );
  });
}

/** Best-effort `<command> --version`, short-timeout: for the diagnostics bundle's `environment.json`, never thrown past the caller. */
function commandVersion(
  command: string | undefined,
): Promise<string | undefined> {
  if (!command) return Promise.resolve(undefined);
  return new Promise((resolveVersion) => {
    execFile(command, ["--version"], { timeout: 3_000 }, (error, stdout) => {
      resolveVersion(error ? undefined : stdout.trim());
    });
  });
}

/**
 * "Export diagnostics" (Harbormaster menu and Help menu): zips
 * <userData>/logs, a redacted config.json and version facts, then asks
 * where to save it. e2e sets HARBORMASTER_E2E_SAVE_PATH to skip the native
 * dialog (same pattern as HARBORMASTER_E2E_PICK_FOLDER). Resolves the saved
 * path, or null when cancelled.
 */
async function exportDiagnostics(): Promise<string | null> {
  const stub = process.env.HARBORMASTER_E2E_SAVE_PATH;
  let target: string | undefined = stub;
  if (!target) {
    const win = BrowserWindow.getFocusedWindow();
    const options = {
      title: "Export diagnostics",
      defaultPath: join(app.getPath("downloads"), diagnosticsFileName()),
      filters: [{ name: "Zip archive", extensions: ["zip"] }],
    };
    const result = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    target = result.filePath;
  }
  const cli = cliPathForTools();
  const agentCommands = builtinAgentCommands();
  const [tasksSummary, state, agentVersions, doctor, reviewSupport] =
    await Promise.all([
      buildTasksSummary(core.commands).catch(() => undefined),
      buildDiagnosticsState(core.commands).catch(() => undefined),
      Promise.all(agentCommands.map((agent) => commandVersion(agent.resolved))),
      doctorForDiagnostics(core.commands, doctorFacts),
      core.commands.reviewSupport({ refresh: true }).catch(() => undefined),
    ]);
  lastDiagnosticsSummary = diagnosticsSummary(doctor, {
    appVersion: app.getVersion(),
    os: `${process.platform === "darwin" ? "macOS" : process.platform} ${process.getSystemVersion()} (${process.arch})`,
  });
  // Runtime evidence (diagnostics-runtime.ts): one narrow `ps` of the live
  // agents, the open tasks' session files, the renderer's long frames and
  // focus, and every live pty's totals since spawn.
  const targets = runtimeTargets(state);
  const rendererWindow =
    BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const [agentProcesses, sessionFiles, renderer] = await Promise.all([
    agentProcessStats(targets.agents),
    sessionFileStats(targets.sessionFiles),
    rendererWindow && !rendererWindow.webContents.isDestroyed()
      ? rendererDiagnostics((code) =>
          rendererWindow.webContents.executeJavaScript(code),
        )
      : Promise.resolve(undefined),
  ]);
  const nowMs = Date.now();
  const sizes = sessionSizes();
  const zip = buildDiagnosticsZip({
    logsDir: join(app.getPath("userData"), "logs"),
    profilesDir: profilesDir(),
    ptys: {
      counts: sessionCounts(),
      ptys: ptyTraffic.lifetime().map((entry) => ({
        ...entry,
        startedAt: new Date(entry.startedAt).toISOString(),
        ageMin: Math.round((nowMs - entry.startedAt) / 60_000),
        // The size the program in the pty draws for; compare with the
        // pane's terminal in renderer.json (focus.terminals).
        ...sizes.get(entry.sessionId),
      })),
    },
    agentProcesses,
    sessionFiles,
    renderer: {
      ...(renderer && typeof renderer === "object" ? renderer : {}),
      ...(rendererWindow && !rendererWindow.isDestroyed()
        ? { windowContentSize: rendererWindow.getContentSize() }
        : {}),
      // xterm's screen-reader mirror (P1-1) is costly under fullscreen
      // redraw floods: a freeze report starts here. The OS signal is
      // recorded too (it no longer turns the mirror on by itself).
      screenReaderMode: screenReaderMode(),
      accessibilitySupport: app.isAccessibilitySupportEnabled(),
    },
    configFile: resolveStatePaths(activeStateDir).configFile,
    versions: {
      app: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      osRelease: process.getSystemVersion(),
      packaged: app.isPackaged,
      cli: cli ?? "not found",
    },
    automationsList: await automationsListOutput(),
    doctor,
    ...(reviewSupport ? { reviewSupport } : {}),
    ...(tasksSummary ? { tasksSummary } : {}),
    ...(state ? { state } : {}),
    // Crash evidence (see run-sentinel.ts): the previous run's unclean exit
    // and the OS crash-report names, never their contents.
    ...(getLastUncleanExit() ? { lastUncleanExit: getLastUncleanExit() } : {}),
    crashReports: listRecentCrashReports(),
    environment: buildEnvironmentInfo({
      app: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      path: process.env.PATH ?? "",
      ...(process.env.SHELL ? { shell: process.env.SHELL } : {}),
      agents: agentCommands.map((agent, index) => {
        const version = agentVersions[index];
        return {
          id: agent.id,
          command: agent.command,
          ...(agent.resolved ? { resolved: agent.resolved } : {}),
          ...(agent.shim ? { shim: true } : {}),
          ...(version ? { version } : {}),
        };
      }),
      piExtensionPath: join(piExtensionsDir(process.env), PI_EXTENSION_FILE),
    }),
  });
  writeFileSync(target, zip);
  console.log(`[main] diagnostics exported: ${target}`);
  if (!stub) shell.showItemInFolder(target);
  return target;
}

/**
 * Save renderer-produced text (the Costs view's CSV export) where the user
 * picks: the renderer never writes files. e2e sets
 * HARBORMASTER_E2E_SAVE_PATH to skip the native dialog, same as
 * `exportDiagnostics`. Resolves the saved path, or null when cancelled.
 */
async function saveTextFile(
  defaultName: string,
  text: string,
): Promise<string | null> {
  const name = basename(defaultName) || "export.txt";
  let target = process.env.HARBORMASTER_E2E_SAVE_PATH;
  if (!target) {
    const extension = extname(name).slice(1);
    const win = BrowserWindow.getFocusedWindow();
    const options = {
      defaultPath: join(app.getPath("downloads"), name),
      ...(extension
        ? {
            filters: [
              { name: extension.toUpperCase(), extensions: [extension] },
            ],
          }
        : {}),
    };
    const result = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    target = result.filePath;
  }
  writeFileSync(target, text, "utf8");
  return target;
}

function exportDiagnosticsFromMenu(): void {
  exportDiagnostics().catch((error) => {
    console.error("[main] export diagnostics failed:", error);
    dialog.showErrorBox(
      "Export diagnostics failed",
      error instanceof Error ? error.message : String(error),
    );
  });
}

/**
 * "Profile Main Process (10 s)": a CPU profile of main on demand
 * (cpu-profile.ts), for "it is slow right now, while I do X". Saved with
 * the automatic ones and included in the next Export Diagnostics. The
 * confirmation dialog is skipped under e2e (HARBORMASTER_E2E_SAVE_PATH),
 * like the export's own save dialog.
 */
function profileMainFromMenu(): void {
  void profileMainNow().then(async (path) => {
    if (process.env.HARBORMASTER_E2E_SAVE_PATH) return;
    const options = path
      ? {
          type: "info" as const,
          message: "Profile saved",
          detail:
            "The next Export Diagnostics includes it (as profiles/…cpuprofile).",
          buttons: ["OK", "Export Diagnostics…"],
          defaultId: 0,
        }
      : {
          type: "warning" as const,
          message: "No profile was saved",
          detail:
            "A profile is already being recorded, or recording failed (see main.log).",
          buttons: ["OK"],
        };
    const win = BrowserWindow.getFocusedWindow();
    const result = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
    if (path && result.response === 1) exportDiagnosticsFromMenu();
  });
}

/**
 * Electron's default menu (app, File, Edit, View, Window), plus "Export
 * Diagnostics…" and "Profile Main Process (10 s)" in the app menu and a
 * Help menu that replaces Electron's own links.
 */
function installApplicationMenu(): void {
  const exportItem: MenuItemConstructorOptions = {
    id: "export-diagnostics",
    label: "Export Diagnostics…",
    click: exportDiagnosticsFromMenu,
  };
  const profileItem: MenuItemConstructorOptions = {
    id: "profile-main",
    label: "Profile Main Process (10 s)",
    click: profileMainFromMenu,
  };
  // The Settings page (docs/settings.md S2/S3); its footer reopens the
  // first-run wizard ("Run setup again").
  const settingsItem: MenuItemConstructorOptions = {
    id: "settings",
    label: "Settings…",
    accelerator: "CmdOrCtrl+,",
    click: showSettingsInWindows,
  };
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin"
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              settingsItem,
              { type: "separator" },
              exportItem,
              profileItem,
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    // The stock View menu minus Force Reload: its Cmd/Ctrl+Shift+R
    // accelerator is the Rules page shortcut (renderer App.tsx).
    {
      label: "View",
      submenu: [
        {
          id: "reload",
          label: "Reload",
          accelerator: "CmdOrCtrl+R",
          click: (_item, win) => {
            if (restartIfBundleReplaced()) return;
            if (win instanceof BrowserWindow) win.webContents.reload();
          },
        },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        ...(process.platform === "darwin"
          ? []
          : [{ ...settingsItem, id: "settings-help" }]),
        {
          id: "export-diagnostics-help",
          label: "Export Diagnostics…",
          click: exportDiagnosticsFromMenu,
        },
        { ...profileItem, id: "profile-main-help" },
        {
          label: "Harbormaster on GitHub",
          click: () =>
            void shell.openExternal("https://github.com/finete/harbormaster"),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** The "Settings…" menu item (Cmd/Ctrl+,): every window opens its Settings page. */
function showSettingsInWindows(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    win.webContents.send("app:show-settings");
  }
}

function registerReleaseIpc(): void {
  ipcMain.handle("app:getUpdate", (): UpdateInfo | null => {
    return updateChecker.latest() ?? null;
  });
  ipcMain.handle(
    "app:getInstalledUpdate",
    (): InstalledUpdate | null => checkInstalledUpdate() ?? null,
  );
  ipcMain.handle("app:restartToUpdate", () => restartIntoInstalledApp());
  ipcMain.handle("app:copyText", (_event, text: unknown): void => {
    if (typeof text === "string") appClipboard.writeText(text);
  });
  ipcMain.handle("app:exportDiagnostics", () => exportDiagnostics());
  ipcMain.handle(
    "app:saveTextFile",
    (_event, defaultName: unknown, text: unknown): Promise<string | null> => {
      if (typeof defaultName !== "string" || typeof text !== "string") {
        return Promise.resolve(null);
      }
      return saveTextFile(defaultName, text);
    },
  );
  ipcMain.handle("app:copyDiagnosticsSummary", (): string => {
    appClipboard.writeText(lastDiagnosticsSummary);
    return lastDiagnosticsSummary;
  });

  // The renderer's long frames per minute, for the `[health]` line.
  ipcMain.on("app:frameStats", (_event, stats: unknown) =>
    recordFrameStats(stats),
  );

  // See preload's `reportError`: an uncaught renderer error/rejection,
  // logged as `[renderer] ...` (never includes anything but the error's own
  // message/stack — no prompt/message text ever crosses this channel).
  ipcMain.on(
    "app:rendererError",
    (
      _event,
      error: {
        message: string;
        stack?: string | undefined;
        source?: string | undefined;
      },
    ) => {
      console.error(
        `[renderer] ${error.source ? `${error.source}: ` : ""}${error.message}${error.stack ? `\n${error.stack}` : ""}`,
      );
    },
  );
}

registerCoreIpc();
registerOnboardingIpc(ipcMain, core.commands);
registerDoctorIpc(ipcMain, core.commands, doctorFacts);
registerReleaseIpc();
registerPtyIpc();
registerShellIpc();
registerAppIpc();
registerTerminalHostIpc();
// The URL pane's cookie jar (frame-cookies.ts): Plannotator's settings.
const frameCookies = registerFrameCookieIpc(
  ipcMain,
  join(app.getPath("userData"), FRAME_COOKIES_FILE),
);
app.on("will-quit", () => frameCookies.flush());

/**
 * Single-instance guard, part 2 (see instance-guard.ts): never run beside
 * another host on this state dir. Resolves `true` to start; otherwise the
 * app is already exiting. A different build owning the socket gets a
 * blocking Quit / Retry dialog (a test instance never shows one: it logs
 * and exits).
 */
async function guardSingleInstance(): Promise<boolean> {
  const socketPath = resolveSocketPath(activeStateDir);
  for (;;) {
    // Socket first, then Electron's lock (keyed by userData): asked after
    // ready, a lost lock still lets this instance explain itself.
    const owner = await probeSocketOwner(socketPath);
    const gotLock = app.requestSingleInstanceLock();
    const decision: StartupDecision = decideStartup({
      gotLock,
      owner,
      ownVersion: app.getVersion(),
    });
    console.log(describeStartupDecision(decision, { gotLock, owner }));
    if (decision.action === "start") {
      installRunSentinel();
      return true;
    }
    if (decision.action === "quit-duplicate") {
      app.exit(0);
      return false;
    }
    if (process.env.HARBORMASTER_WINDOW_OFFSCREEN) {
      console.error(`[instance] ${decision.message} Exiting (test instance).`);
      app.exit(1);
      return false;
    }
    const choice = dialog.showMessageBoxSync({
      type: "warning",
      message: decision.message,
      detail: `Both would share ${activeStateDir}, but only one can serve the agents' CLI and hooks.`,
      buttons: ["Quit", "Retry"],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    });
    if (choice !== 1) {
      console.log("[instance] quit chosen at the already-running dialog");
      app.exit(0);
      return false;
    }
    // Retry: a lock we got is released so the next pass asks afresh.
    if (gotLock) app.releaseSingleInstanceLock();
  }
}

// A duplicate of this app started (it quits itself): bring ours forward.
app.on("second-instance", () => {
  console.log("[instance] another copy started; focusing this one");
  if (process.env.HARBORMASTER_WINDOW_OFFSCREEN) return;
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

app.whenReady().then(async () => {
  if (!(await guardSingleInstance())) return;
  // Test mode: no dock icon per e2e instance (see createWindow).
  if (process.env.HARBORMASTER_WINDOW_OFFSCREEN) app.dock?.hide();
  installApplicationMenu();
  createWindow();
  startMainHealthMonitor();
  void startToolSocket();
  ensurePiExtensionInstalled();
  startPresencePolling();
  startRefreshLoop();
  startUpdateChecks();
  startInstalledUpdateWatch();
  wireSleepWakeGating();
  wireWakeLog();
  // Queued launches (from a previous run, or a launch_task call
  // that landed before this app ever started) start right away "-" see
  // background-launcher.ts's "on app ready" trigger.
  void backgroundLauncher.runPass();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (restartIfBundleReplaced()) return;
      createWindow();
    }
    startPresencePolling();
    startRefreshLoop();
  });
});

app.on("window-all-closed", () => {
  stopPresencePolling();
  stopRefreshLoop();
  if (process.platform !== "darwin") {
    // Real quit: route through `before-quit` below so the mid-turn
    // interrupt sweep runs before any pty (including a background launch's)
    // is disposed "-" `app.quit()` fires `before-quit` synchronously before
    // this handler returns.
    app.quit();
    return;
  }
  // Mac: the app keeps running with no window (dock icon stays); this
  // matches the app's pre-existing "no pane left open, nothing to show it
  // in" behavior for every session, background launches included. Mid-turn
  // launches are marked interrupted first, exactly like a real quit.
  void interruptMidTurnLaunches()
    .catch(() => {})
    .finally(() => {
      disposeAllSessions();
      // Polling stops with the last window; a dock click's restart question
      // must not count agents that were just stopped.
      runningTaskIds = new Set();
    });
});

/**
 * Races a promise against a timeout, resolving `undefined` instead of
 * hanging the quit path forever on a core call that never settles.
 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      setTimeout(() => resolve(undefined), ms);
    }),
  ]);
}

/**
 * Marks every launched task that is mid-turn right now `interrupted` (wave-2
 * task brief point 5), attached or not "-" ahead of `disposeAllSessions()`
 * killing every pty on quit. Bounded to ~2s (`withTimeout`) so a slow/stuck
 * core call never hangs app quit indefinitely; a timed-out or failed sweep
 * just means the next run's tasks stay `started` instead of `interrupted`
 * (core only ever flips `queued` -> `started` on its own, so this never
 * causes a double-launch "-" at worst a stale `started` that a later manual
 * check corrects).
 */
async function interruptMidTurnLaunches(): Promise<void> {
  await withTimeout(
    (async () => {
      const columns = await core.commands.listBoard();
      const started = flattenTasks(columns).filter(
        (task) => task.launch?.status === "started",
      );
      const midTurnIds: string[] = [];
      for (const task of started) {
        const status = await harness.presence(task.id).catch(() => undefined);
        if (status?.runningTurn) midTurnIds.push(task.id);
      }
      if (midTurnIds.length > 0) {
        await core.commands.markLaunchesInterrupted(midTurnIds);
      }
    })(),
    2_000,
  );
}

let quitting = false;
app.on("before-quit", (event) => {
  // `app.quit()` below re-fires this same event; let that second pass
  // through once the interrupt sweep (and the ptys it depends on) is done.
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void interruptMidTurnLaunches()
    .catch((error) => {
      console.error(
        "[main] interruptMidTurnLaunches failed (quitting anyway):",
        error,
      );
    })
    .finally(() => {
      disposeAllSessions();
      app.quit();
    });
});

/** `text` cut to `max` characters for a log line, marked when cut. */
function truncateLogText(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}… (${text.length} chars)`;
}
