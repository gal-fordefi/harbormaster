import { RefreshCw } from "lucide-react";
import type { JSX } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PresenceSnapshot, SettingSectionId } from "../../preload/api";
import { AutomationPausedBanner } from "./components/AutomationPausedBanner";
import {
  type AutomationsPageMemory,
  AutomationsView,
  INITIAL_AUTOMATIONS_PAGE,
} from "./components/AutomationsView";
import { Board } from "./components/Board";
import { ConfirmHost } from "./components/ConfirmHost";
import { ConnectivityBanner } from "./components/ConnectivityBanner";
import { CostsView } from "./components/CostsView";
import { ImportDialogHost } from "./components/ImportDialog";
import { InboxHeaderButton, InboxView } from "./components/InboxView";
import { JiraView } from "./components/JiraView";
import {
  NewTaskComposer,
  type NewTaskOutcome,
} from "./components/NewTaskComposer";
import { NewTaskMenu } from "./components/NewTaskMenu";
import { ResumeDialogHost } from "./components/ResumeDialog";

import { Sidebar } from "./components/Sidebar";
import {
  readSidebarHidden,
  SidebarRevealButton,
  SidebarRevealContext,
  storeSidebarHidden,
} from "./components/SidebarReveal";
import { SettingsView } from "./components/settings/SettingsView";
import { TakeoverDialog } from "./components/TakeoverDialog";
import { ToastHost } from "./components/ToastHost";
import { UpdateBanner } from "./components/UpdateBanner";
import { Button } from "./components/ui/button";
import { WorkspaceView } from "./components/WorkspaceView";
import { requestConfirm } from "./confirm";
import {
  flattenBoard,
  useBoard,
  useManualRefresh,
  useTaskNotifications,
  useUnreadTaskIds,
} from "./core-client";
import { highlightTasks } from "./lib/board-highlight";
import { subscribeImported } from "./lib/import-dialog";
import { isTypingTarget } from "./lib/keyboard-guard";
import {
  applyDraftPrefill,
  type DraftPrefill,
  draftLabel,
  emptyDraft,
  isDraftEmpty,
  type NewTaskDraft,
  type NewTaskPrefs,
  readDraft,
  readPrefs,
  rememberDraft,
  storeDraft,
  storePrefs,
} from "./lib/new-task-draft";
import {
  dismissOrphanWarning,
  shouldShowOrphanWarning,
} from "./lib/orphan-warning";
import {
  setAppFocus,
  startRendererDiagnostics,
} from "./lib/renderer-diagnostics";
import { subscribeResumed } from "./lib/resume-dialog";
import { startReviewRejectedListener } from "./lib/review";
import { closeReview, reviewUrlFor } from "./lib/review-close";
import {
  subscribeOpenTaskRequests,
  subscribeTaskPanesClosing,
} from "./lib/task-mutations";
import { useDefaultTypeId, useTaskTypes } from "./lib/task-types";
import { startTaskUrlListener } from "./lib/task-urls";
import { useInbox } from "./lib/use-inbox";
import { useSidebarOrder } from "./lib/use-sidebar-order";
import { cn } from "./lib/utils";
import {
  readFocusedTaskId,
  readOpenedTaskIds,
  removeWorkspaceLayout,
  storeFocusedTaskId,
  storeOpenedTaskIds,
} from "./lib/workspace-persistence";
import { pushToast } from "./toast";

type View =
  | "board"
  | "workspace"
  | "inbox"
  | "automations"
  | "costs"
  | "jira"
  | "settings";
/**
 * The pages shown in place of the task workspace (the sidebar stays, as it
 * does for the board; a page's Esc returns to the view it was opened from).
 */
type Page = "inbox" | "automations" | "costs" | "jira" | "settings";

function isPage(view: View): view is Page {
  return (
    view === "inbox" ||
    view === "automations" ||
    view === "costs" ||
    view === "jira" ||
    view === "settings"
  );
}

/**
 * Three top-level views, switched instantly (no router, see AGENTS.md):
 *
 * - "workspace" (default): sidebar listing every task + the focused task's
 *   per-task dockview terminal workspace (persists across switches).
 * - "board": the kanban board, in place of the task workspace like the
 *   pages below (the sidebar stays), reached via the sidebar's Board
 *   button, Cmd/Ctrl+Shift+B, or landing here from app start. (Cmd/Ctrl+B
 *   hides the sidebar, as in most macOS apps: SidebarReveal.tsx.) Clicking a card jumps
 *   back into the workspace view focused on that task.
 * - "inbox": everything that needs a human (docs/release-plan.md "Inbox"),
 *   in place of the task workspace; the sidebar stays. Sidebar Inbox row or
 *   Cmd+I; Esc goes back to the previous view.
 * - "automations": the Automations page (docs/automations.md "UI"), like the
 *   inbox: in place of the task workspace, sidebar Automations row or
 *   Cmd/Ctrl+Shift+R; Esc (with no automation sheet open) goes back a level,
 *   then to the previous view.
 * - "costs": per-task token usage (docs/costs.md), like the Automations page:
 *   sidebar Costs row; Esc goes back to the previous view.
 * - "settings": the Settings page (docs/settings.md), like the Costs page:
 *   Cmd/Ctrl+, or the app menu's "Settings…"; Esc goes back.
 */
/** How often the renderer re-runs the (slow, `du`-backed) orphan-worktree scan. */
const ORPHAN_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Open the New task composer once per `id` (onboarding's Start), prefilled
 * with `where` / `title` / `prompt` / `type` when the draft is still empty
 * (the Automations page's "Edit in chat" uses the same prefill). Never launches: the
 * user reviews and submits.
 */
export interface ComposerRequest extends DraftPrefill {
  id: number;
}

export function App({
  composerRequest,
  onRunSetup,
}: {
  composerRequest?: ComposerRequest | undefined;
  /** Settings → "Run setup again": the first-run wizard over the app. */
  onRunSetup?: (() => void) | undefined;
} = {}): JSX.Element {
  const [view, setView] = useState<View>("workspace");
  // Cmd/Ctrl+B or the sidebar's hide button (SidebarReveal.tsx), persisted.
  const [sidebarHidden, setSidebarHidden] = useState(() =>
    readSidebarHidden(window.localStorage),
  );
  const setSidebarHiddenStored = useCallback((hidden: boolean) => {
    setSidebarHidden(hidden);
    storeSidebarHidden(window.localStorage, hidden);
  }, []);
  const showSidebar = useCallback(
    () => setSidebarHiddenStored(false),
    [setSidebarHiddenStored],
  );
  // The view the inbox / Automations page returns to (Esc, or its shortcut again).
  const viewBeforePage = useRef<Exclude<View, Page>>("workspace");
  const togglePage = useCallback((page: Page) => {
    setView((current) => {
      if (current === page) return viewBeforePage.current;
      if (!isPage(current)) {
        viewBeforePage.current = current;
      }
      return page;
    });
  }, []);
  const openInbox = useCallback(() => togglePage("inbox"), [togglePage]);
  const openAutomations = useCallback(
    () => togglePage("automations"),
    [togglePage],
  );
  const openCosts = useCallback(() => togglePage("costs"), [togglePage]);
  const openJira = useCallback(() => togglePage("jira"), [togglePage]);
  const toggleBoard = useCallback(() => {
    setView((current) => (current === "board" ? "workspace" : "board"));
  }, []);
  const boardViewRef = useRef<HTMLDivElement>(null);
  // The board's keymap ignores keys aimed elsewhere (Board.tsx), so showing
  // it moves focus off the sidebar row or terminal that was focused.
  useEffect(() => {
    if (view !== "board") return;
    const boardView = boardViewRef.current;
    if (boardView && !boardView.contains(document.activeElement)) {
      boardView.focus({ preventScroll: true });
    }
  }, [view]);
  // Cmd/Ctrl+, and the menu item both land here (either may fire for one
  // keystroke): opening is idempotent, never a toggle.
  const openSettings = useCallback(() => {
    setView((current) => {
      if (current === "settings") return current;
      if (!isPage(current)) viewBeforePage.current = current;
      return "settings";
    });
  }, []);
  const [settingsSection, setSettingsSection] =
    useState<SettingSectionId>("general");
  const leavePage = useCallback(() => {
    setView((current) => (isPage(current) ? viewBeforePage.current : current));
  }, []);
  // The Automations page's tab / drilled-in type / selection / filters, kept across visits.
  const [automationsPage, setAutomationsPage] = useState<AutomationsPageMemory>(
    INITIAL_AUTOMATIONS_PAGE,
  );
  // The one inbox model (lib/use-inbox.ts): the sidebar badge and the view.
  const inbox = useInbox();
  const [focusedTaskId, setFocusedTaskId] = useState<string>("");
  const [openedTaskIds, setOpenedTaskIds] = useState<Set<string>>(new Set());
  const sidebarOrder = useSidebarOrder();
  const { appendOpened, prependOpened, removeClosed } = sidebarOrder;
  const columns = useBoard();
  const manualRefresh = useManualRefresh();
  const flatRows = useMemo(() => flattenBoard(columns), [columns]);
  const taskTitleRef = useRef<Map<string, string>>(new Map());
  for (const { task } of flatRows)
    taskTitleRef.current.set(task.id, task.title);
  const getTaskTitle = useCallback(
    (taskId: string) => taskTitleRef.current.get(taskId) ?? "Task",
    [],
  );

  // The new-task DRAFT (renderer-only, persisted; lib/new-task-draft.ts):
  // at most one. While `draftFocused` the main pane shows the composer and no
  // task is "visible" (`focusedTaskId` is kept as the task to fall back to).
  const [draft, setDraft] = useState<NewTaskDraft | null>(() =>
    readDraft(window.localStorage),
  );
  const [draftFocused, setDraftFocused] = useState(false);
  const [draftFocusSignal, setDraftFocusSignal] = useState(0);
  useEffect(() => {
    storeDraft(window.localStorage, draft);
  }, [draft]);
  // Agent-opened URLs (docs/plannotator.md): queued per task for its
  // workspace; never changes focus or view here.
  useEffect(() => startTaskUrlListener(), []);
  useEffect(() => startReviewRejectedListener(), []);
  // Long frames + focus for Export diagnostics (lib/renderer-diagnostics.ts).
  useEffect(() => startRendererDiagnostics(), []);
  // Sticky composer choices (last Where / agent / model, recent Wheres).
  const [newTaskPrefs, setNewTaskPrefs] = useState<NewTaskPrefs>(() =>
    readPrefs(window.localStorage),
  );
  const visibleTaskId = draftFocused ? "" : focusedTaskId;
  useEffect(() => setAppFocus(view, visibleTaskId), [view, visibleTaskId]);
  const boardTasks = useMemo(() => flatRows.map((row) => row.task), [flatRows]);
  // The "Ready to review" hint (lib/review.ts): idle Dev tasks with a dirty worktree.
  const draftOrigin = draft?.originTaskId
    ? (boardTasks.find((task) => task.id === draft.originTaskId) ?? null)
    : null;

  // OS notifications + dock badge (daily-driver switch, task B). Unread
  // state is still fully owned here through the same hook Sidebar/Board use
  // (see lib/unread.ts); this instance only ever feeds the dock badge count
  // and the `useTaskNotifications` subscription below "- it never renders
  // anything itself.
  const unreadTaskIds = useUnreadTaskIds(visibleTaskId);
  useEffect(() => {
    void window.harbormaster.app.setBadgeCount(unreadTaskIds.size);
  }, [unreadTaskIds]);
  useTaskNotifications(visibleTaskId, getTaskTitle);

  // Takeover-offer guard state (see /AGENTS.md "Attachment safety",
  // /docs/design-decisions.md #8, components/TakeoverDialog.tsx): set only
  // while a dialog is up for a task that turned out to be live elsewhere.
  const [takeover, setTakeover] = useState<{
    taskId: string;
    presence: PresenceSnapshot;
  } | null>(null);

  // Close-workspace confirm: set only while the focused task's agent is
  // mid-turn and the user asked to close its workspace anyway.

  // Closing unmounts the TaskWorkspace. Its split shells are killed,
  // but the task's pi keeps running in the background (TerminalPane
  // releases it; main keeps the few most recently closed warm, see
  // main/warm-sessions.ts), so reopening re-attaches instantly and closing
  // never interrupts a running agent. The task stays on the board. Also
  // drops the task's persisted dockview layout (lib/workspace-persistence)
  // so a later reopen never resurrects a stale one — relaunching after a
  // close must not restore it (restore only replays what was open at exit).
  const closeTask = useCallback(
    (taskId: string) => {
      setOpenedTaskIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        setFocusedTaskId((current) =>
          current === taskId ? (next.values().next().value ?? "") : current,
        );
        return next;
      });
      removeWorkspaceLayout(window.localStorage, taskId);
      // The single close path: forget the task's rail position (and detached
      // flag) so a reopen lands at the bottom. Never runs during startup
      // restore, which only ever *adds* to openedTaskIds.
      removeClosed(taskId);
    },
    [removeClosed],
  );

  // A confirmed Done ends every process in the task's worktree (main kills
  // them; the cleanup is the app's): close its workspace so no pane is left
  // on a dead pty.
  useEffect(() => subscribeTaskPanesClosing(closeTask), [closeTask]);

  // A user closing the workspace (Cmd/Ctrl+W, its header ✕, the sidebar
  // row's ✕) also closes a live review session in it, asking first when
  // unsent comments would be lost; "Keep open" keeps the workspace too
  // (docs/plannotator.md decision 9). Done closes the review itself, inside
  // its own question (lib/task-mutations.ts).
  const requestCloseTask = useCallback(
    (taskId: string) => {
      void closeReview(reviewUrlFor(taskId)).then((closed) => {
        if (closed) closeTask(taskId);
      });
    },
    [closeTask],
  );
  // A task archived anywhere (this window, another, the 7-day sweep) closes
  // its workspace; only the transition counts, so one opened from the
  // sidebar's Archived section stays open.
  const archivedById = useRef<Map<string, boolean> | null>(null);
  useEffect(() => {
    const previous = archivedById.current;
    const current = new Map(
      flatRows.map(({ task }) => [task.id, Boolean(task.archivedAt)]),
    );
    archivedById.current = current;
    if (!previous) return;
    for (const [taskId, archived] of current) {
      if (archived && previous.get(taskId) === false) requestCloseTask(taskId);
    }
  }, [flatRows, requestCloseTask]);

  // No auto-open *by board order* on launch: opening a task spawns its pi
  // session, and doing that for whatever happens to sort first on the board
  // meant every app restart started an agent session nobody asked for.
  // Restoring the *previously open* rail (below) is a different thing: it
  // only reopens tasks the user had already opened before the app went
  // away, same set, same focus "- an iTerm-style window restore, not an
  // arbitrary auto-pick.

  // Restore-on-launch (task A): reopens the rail tab + focus set persisted
  // by the effects further down. Runs once; waits for `listBoard` directly
  // (not `useBoard`'s own fetch above) so filtering against *current* tasks
  // never races a still-empty `columns` on first render "- deleted/archived
  // tasks are silently dropped from the restored set here.
  //
  // Restored tasks are opened directly into `openedTaskIds`, bypassing
  // `selectTask`'s presence check entirely: this is safe *because* it is
  // restore, not a fresh pick "- any record that was open in an app that no
  // longer exists is either this exact app's own now-dead pane (no takeover
  // possible, nothing to attach to) or a genuinely external session, for
  // which opening a plain viewer pane is still the correct outcome, not an
  // error. Either way there is no live "this app already owns it" conflict
  // to dialog about "- that guard exists for *other* surfaces racing this
  // app's live panes, not for this app reopening its own dead ones.
  const [restoreComplete, setRestoreComplete] = useState(false);
  // Deliberate run-once-at-mount effect, before any user action can touch
  // openedTaskIds/focusedTaskId.
  useEffect(() => {
    let cancelled = false;
    const storage = window.localStorage;
    const savedOpened = readOpenedTaskIds(storage);
    if (savedOpened.size === 0) {
      setRestoreComplete(true);
      return;
    }
    const savedFocused = readFocusedTaskId(storage);
    // The board fetch can fail or stall during a heavy boot (dependency
    // re-optimization reloads, core still initializing). A single unguarded
    // attempt once left restoreComplete false for the whole session: nothing
    // restored AND nothing persisted. Retry with backoff; never give up on
    // the saved set, and never let live persistence stay disabled.
    const attempt = (tryNumber: number): void => {
      Promise.race([
        window.harbormaster.core.listBoard(),
        new Promise<never>((_, reject) =>
          window.setTimeout(
            () => reject(new Error("listBoard timed out")),
            10_000,
          ),
        ),
      ])
        .then((cols) => {
          if (cancelled) return;
          const known = new Set(flattenBoard(cols).map((row) => row.task.id));
          const restored = new Set(
            [...savedOpened].filter((id) => known.has(id)),
          );
          if (restored.size > 0) {
            // Merge, never replace: a launch that auto-opened while the
            // board fetch was in flight (onTaskLaunched below) must survive.
            setOpenedTaskIds((prev) => new Set([...restored, ...prev]));
            setFocusedTaskId(
              savedFocused && restored.has(savedFocused)
                ? savedFocused
                : (restored.values().next().value ?? ""),
            );
          }
          setRestoreComplete(true);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          console.error(
            `workspace restore: listBoard failed (try ${tryNumber}):`,
            error,
          );
          window.setTimeout(
            () => {
              if (!cancelled) attempt(tryNumber + 1);
            },
            Math.min(500 * 2 ** tryNumber, 5000),
          );
        });
    };
    attempt(0);
    return () => {
      cancelled = true;
    };
  }, []);

  // Live persistence (task A item 3): the open set, focus, and layout must
  // reflect current state at all times, not just on a clean shutdown "- the
  // app can be SIGKILLed by launchctl kickstart with no exit hook to flush
  // from. Gated on `restoreComplete` so the empty initial state never
  // clobbers a just-read saved set before restoration has had a chance to
  // apply it.
  useEffect(() => {
    if (!restoreComplete) return;
    storeOpenedTaskIds(window.localStorage, openedTaskIds);
  }, [restoreComplete, openedTaskIds]);
  useEffect(() => {
    if (!restoreComplete) return;
    storeFocusedTaskId(window.localStorage, focusedTaskId);
  }, [restoreComplete, focusedTaskId]);

  const { markTaskSeen } = inbox;
  const openTask = useCallback(
    (taskId: string) => {
      // Looking at the task answers its "look at this" inbox items.
      markTaskSeen(taskId);
      setFocusedTaskId(taskId);
      setOpenedTaskIds((prev) =>
        prev.has(taskId) ? prev : new Set(prev).add(taskId),
      );
      // A task not yet in the stored rail order appends at the bottom.
      appendOpened(taskId);
      setDraftFocused(false);
      setView("workspace");
    },
    [appendOpened, markTaskSeen],
  );

  // Entry point for every "open/focus this task" action (sidebar row, board
  // card). Own-pane-live tasks (already in `openedTaskIds`) just focus, no
  // dialog "-" the pane guards its own pty, nothing to double-attach. A task
  // this app has never opened gets a presence check first; live-and-not-ours
  // routes through the takeover dialog before ever mounting its pane.
  const selectTask = useCallback(
    (taskId: string) => {
      if (openedTaskIds.has(taskId)) {
        openTask(taskId);
        return;
      }
      void window.harbormaster.core.presence(taskId).then((presence) => {
        if (presence.live && !presence.ownedByApp) {
          setTakeover({ taskId, presence });
          return;
        }
        openTask(taskId);
      });
    },
    [openedTaskIds, openTask],
  );

  // "Continue as <type>" (Change type…) creates and starts a task from a
  // header/rail action that has no handle on this shell: open and focus it.
  useEffect(() => subscribeOpenTaskRequests(openTask), [openTask]);

  // The ONE way to create a task (Cmd/Ctrl+N, the sidebar button, the board
  // header button): leave the board, then open/focus THE draft. An existing
  // draft is only focused; a fresh one captures the focused task as its
  // origin (the task a launch would come from).
  // `typeId` (the "+ New task ▾" menu) picks the type; otherwise a fresh
  // draft opens on `launch.defaultType`. A draft the user started keeps its
  // type (it is only focused); an empty one switches to the picked type.
  const taskTypes = useTaskTypes();
  const defaultTypeId = useDefaultTypeId();
  const openDraft = useCallback(
    (typeId?: string) => {
      const origin = focusedTaskId
        ? (boardTasks.find((task) => task.id === focusedTaskId) ?? {
            id: focusedTaskId,
          })
        : null;
      setDraft((prev) => {
        if (!prev) {
          return emptyDraft(origin, newTaskPrefs, typeId ?? defaultTypeId);
        }
        return typeId && isDraftEmpty(prev) ? { ...prev, type: typeId } : prev;
      });
      setDraftFocused(true);
      setDraftFocusSignal((count) => count + 1);
      setView("workspace");
    },
    [focusedTaskId, boardTasks, newTaskPrefs, defaultTypeId],
  );

  // Handlers that must not receive a click event as a type id.
  const openDefaultDraft = useCallback(() => openDraft(), [openDraft]);

  // Open THE draft prefilled (a `ComposerRequest` minus its id). A draft
  // the user already started is only focused, never overwritten.
  const openComposer = useCallback(
    (prefill: DraftPrefill) => {
      const busy = draft !== null && !isDraftEmpty(draft);
      openDraft();
      if (busy) {
        if (prefill.title !== undefined || prefill.prompt !== undefined) {
          pushToast(
            "Your New task draft has content: send or discard it first",
            "warning",
          );
        }
        return;
      }
      setDraft((prev) =>
        prev ? applyDraftPrefill(prev, prefill, taskTypes) : prev,
      );
    },
    [draft, openDraft, taskTypes],
  );

  // Onboarding's Start (components/OnboardingGate.tsx): open the composer
  // on the repository picked in the wizard.
  const handledComposerRequest = useRef(0);
  useEffect(() => {
    if (!composerRequest) return;
    if (composerRequest.id === handledComposerRequest.current) return;
    handledComposerRequest.current = composerRequest.id;
    const { id: _id, ...prefill } = composerRequest;
    openComposer(prefill);
  }, [composerRequest, openComposer]);

  const discardDraft = useCallback(() => {
    setDraft(null);
    setDraftFocused(false);
  }, []);

  const closeDraft = useCallback(() => {
    if (!draft || isDraftEmpty(draft)) {
      discardDraft();
      return;
    }
    void requestConfirm({
      title: "Discard draft?",
      message: "This new task draft has content that will be lost.",
      confirmLabel: "Discard",
    }).then((confirmed) => {
      if (confirmed) discardDraft();
    });
  }, [draft, discardDraft]);

  // A submitted draft. "Start" turns the draft row into the real task in the
  // same place (top of the rail) and focuses it - it is our own fresh task, so
  // no takeover check. Park/background return focus to the origin task:
  // launching never steals focus (/docs/design-decisions.md "Launching tasks
  // from an agent"). The draft's choices become the next draft's defaults.
  const onDraftSubmitted = useCallback(
    (outcome: NewTaskOutcome) => {
      const originId = draft?.originTaskId ?? null;
      if (draft) {
        const prefs = rememberDraft(newTaskPrefs, draft);
        setNewTaskPrefs(prefs);
        storePrefs(window.localStorage, prefs);
      }
      setDraft(null);
      setDraftFocused(false);
      if (outcome.action === "start") {
        const id = outcome.task.id;
        setOpenedTaskIds((prev) =>
          prev.has(id) ? prev : new Set(prev).add(id),
        );
        prependOpened(id);
        setFocusedTaskId(id);
        return;
      }
      if (originId && openedTaskIds.has(originId)) setFocusedTaskId(originId);
      pushToast(
        outcome.action === "background"
          ? `Launched ${outcome.task.title} \u2014 queued`
          : `Parked ${outcome.task.title} in Backlog`,
        "success",
      );
    },
    [draft, newTaskPrefs, openedTaskIds, prependOpened],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      // On macOS, app shortcuts require Cmd (metaKey), not Ctrl — Ctrl belongs
      // to the pty (tmux prefix, cursor motion, etc.).
      const isMac = /mac/i.test(navigator.platform);
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (!mod) return;
      // Guard: don't fire when the other platform modifier is held alone
      // (e.g. Ctrl on mac — let it reach the pty).
      if (isMac && event.ctrlKey && !event.metaKey) return;
      const key = event.key.toLowerCase();
      if (key === "," && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        openSettings();
        return;
      }
      if (key === "b" && !event.altKey) {
        event.preventDefault();
        if (event.shiftKey) {
          toggleBoard();
        } else {
          setSidebarHidden((hidden) => {
            storeSidebarHidden(window.localStorage, !hidden);
            return !hidden;
          });
        }
        return;
      }
      if (key === "i" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        openInbox();
        return;
      }
      if (key === "r" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        openAutomations();
        return;
      }
      if (key === "j" && event.shiftKey && !event.altKey) {
        event.preventDefault();
        openJira();
        return;
      }
      if (key === "n") {
        // No dialog already open, and not mid-typing in some unrelated field
        // (see lib/keyboard-guard.ts) — matches the board's single-key guard.
        if (takeover) return;
        if (isTypingTarget(event.target)) return;
        event.preventDefault();
        openDraft();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    takeover,
    openDraft,
    openInbox,
    openAutomations,
    openJira,
    openSettings,
    toggleBoard,
  ]);

  // The app menu's "Settings…" (main sends it to every window).
  useEffect(
    () => window.harbormaster.app.onShowSettings(openSettings),
    [openSettings],
  );

  // Cmd/Ctrl+W, intercepted in main before Electron's menu can close the
  // window: close the focused task workspace while in the workspace view.
  useEffect(
    () =>
      window.harbormaster.core.onCloseTabShortcut(() => {
        if (view !== "workspace") return;
        if (draftFocused) closeDraft();
        else if (focusedTaskId) requestCloseTask(focusedTaskId);
      }),
    [view, draftFocused, focusedTaskId, requestCloseTask, closeDraft],
  );

  // Clicking an OS notification: main pushes the clicked task's id (see
  // main/index.ts's `app:notify` click handler), reusing `selectTask` "- the
  // exact same guarded open/focus path a sidebar row or board card click
  // uses, same pattern as `app:cycle-task`.
  useEffect(
    () =>
      window.harbormaster.app.onOpenTask((taskId) => {
        selectTask(taskId);
        setView("workspace");
      }),
    [selectTask],
  );

  // Tasks just imported (the Import… dialog or the wizard step, docs/import.md
  // "UI"): show them on the board, highlighted. They are on the rail too, as
  // not-started rows; nothing was opened or started.
  useEffect(
    () =>
      subscribeImported((taskIds) => {
        setView("board");
        highlightTasks(taskIds);
      }),
    [],
  );

  // Resume… picked a conversation: open and focus its task through the normal
  // path, so the takeover-offer guard applies (docs/import.md R4).
  useEffect(() => subscribeResumed(selectTask), [selectTask]);

  // A launched task (agent tool or the composer's launch mode) whose
  // background session just started: add it to the rail so it is one click
  // away, but never steal focus or the view (/docs/design-decisions.md
  // "Launching tasks from an agent"). Main pushes this only once the pty
  // exists, so the pane that mounts here attaches to it (no takeover check:
  // it is our own app-owned session). Only focuses when nothing else is.
  useEffect(
    () =>
      window.harbormaster.app.onTaskLaunched((taskId) => {
        setOpenedTaskIds((prev) =>
          prev.has(taskId) ? prev : new Set(prev).add(taskId),
        );
        appendOpened(taskId);
        setFocusedTaskId((current) => current || taskId);
      }),
    [appendOpened],
  );

  // Main's 30s automation-refresh loop (see main/index.ts's refreshOnce)
  // pushes at most one deduped warning per distinct failure; surface it the
  // same way any task-action error does.
  useEffect(
    () =>
      window.harbormaster.core.onRefreshWarning((warning) => {
        pushToast(warning, "warning");
      }),
    [],
  );

  // Orphaned worktrees (no task owns them) silently filled the disk once;
  // scan at startup and every few hours, and say so once it crosses the
  // threshold (core decides). Never deletes anything: the toast only opens
  // the folder.
  useEffect(() => {
    const scan = () => {
      window.harbormaster.core
        .scanOrphanWorktrees()
        .then((report) => {
          if (!report.warning) return;
          const seen = { root: report.root, count: report.orphans.length };
          if (!shouldShowOrphanWarning(window.localStorage, seen)) return;
          pushToast(
            report.warning,
            "warning",
            {
              label: "Show in Finder",
              run: () => {
                void window.harbormaster.shell.revealInFolder(report.root);
              },
            },
            {
              onDismiss: () => dismissOrphanWarning(window.localStorage, seen),
            },
          );
        })
        .catch(() => {});
    };
    scan();
    const timer = setInterval(scan, ORPHAN_SCAN_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col bg-background text-foreground">
      {/* One sticky offline/reconnecting/restored strip above both views (see
          ConnectivityBanner): an environmental state, never a per-task
          warning toast. */}
      <ConnectivityBanner />
      <div className="flex min-h-0 flex-1">
        {/* While the sidebar is hidden, each main-area header shows a
            "Show sidebar" button (SidebarReveal.tsx). */}
        <SidebarRevealContext.Provider
          value={sidebarHidden ? showSidebar : null}
        >
          {/* The sidebar stays beside every view: the board, the workspace
              and the pages (Inbox / Automations / Costs / Settings). */}
          <Sidebar
            focusedTaskId={visibleTaskId}
            openedTaskIds={openedTaskIds}
            taskOrder={sidebarOrder.taskOrder}
            onTaskOrderChange={sidebarOrder.setTaskOrder}
            detachedIds={sidebarOrder.detachedIds}
            onDetachedChange={sidebarOrder.setDetachedIds}
            onSelectTask={selectTask}
            onCloseTask={requestCloseTask}
            onShowBoard={toggleBoard}
            boardActive={view === "board"}
            onOpenInbox={openInbox}
            inboxCount={inbox.priorityCount}
            inboxActive={view === "inbox"}
            onOpenAutomations={openAutomations}
            automationsActive={view === "automations"}
            onOpenCosts={openCosts}
            costsActive={view === "costs"}
            onOpenJira={openJira}
            jiraActive={view === "jira"}
            onNewTask={openDefaultDraft}
            draftLabel={draft ? draftLabel(draft) : null}
            draftFocused={draftFocused}
            // Same as New task: focus the existing draft AND leave any page
            // (Inbox / Automations / Costs) for the workspace that shows it.
            onSelectDraft={openDefaultDraft}
            onCloseDraft={closeDraft}
            hidden={sidebarHidden}
            onHide={() => setSidebarHiddenStored(true)}
          />
          {/* Both views stay mounted; hiding via CSS keeps every TaskWorkspace
              (and its pty-backed terminals) alive across board/workspace
              switches. */}
          <div
            ref={boardViewRef}
            tabIndex={-1}
            data-testid="board-view"
            className={
              view === "board"
                ? "flex h-full min-w-0 flex-1 flex-col bg-chrome outline-none"
                : "hidden"
            }
          >
            <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border bg-chrome px-3">
              <SidebarRevealButton />
              <span className="mr-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Board
              </span>
              <Button
                variant="ghost"
                size="sm"
                data-testid="board-refresh-button"
                aria-busy={manualRefresh.busy}
                disabled={manualRefresh.busy}
                onClick={manualRefresh.refresh}
                title="Refresh PR status and run movers now (g)"
              >
                <RefreshCw
                  className={cn(
                    "h-3.5 w-3.5",
                    manualRefresh.busy && "animate-spin",
                  )}
                />
                Refresh
              </Button>
              <div className="ml-auto flex items-center gap-2">
                <InboxHeaderButton
                  count={inbox.priorityCount}
                  onClick={openInbox}
                />
                <NewTaskMenu onNewTask={openDraft} />
              </div>
            </header>
            <AutomationPausedBanner onOpenAutomations={openAutomations} />
            <div className="min-h-0 flex-1">
              <Board
                onSelectTask={selectTask}
                onNewTask={openDefaultDraft}
                active={view === "board"}
                keyScopeRef={boardViewRef}
                onBackToWorkspace={() => setView("workspace")}
                focusedTaskId={visibleTaskId || null}
              />
            </div>
          </div>
          <div
            data-testid="workspace-view"
            className={
              view === "workspace" || isPage(view)
                ? "flex h-full min-w-0 flex-1"
                : "hidden"
            }
          >
            {view === "inbox" && (
              <InboxView
                model={inbox}
                active={view === "inbox" && takeover === null}
                onOpenTask={(taskId) => {
                  selectTask(taskId);
                  setView("workspace");
                }}
                onShowBoard={(taskIds) => {
                  setView("board");
                  highlightTasks(taskIds);
                }}
                onOpenAutomations={() => setView("automations")}
                onBack={leavePage}
              />
            )}
            {view === "automations" && (
              <AutomationsView
                memory={automationsPage}
                onMemoryChange={setAutomationsPage}
                active={view === "automations" && takeover === null}
                onOpenTask={(taskId) => {
                  selectTask(taskId);
                  setView("workspace");
                }}
                onBack={leavePage}
                onEditInChat={openComposer}
              />
            )}
            {view === "costs" && (
              <CostsView
                active={view === "costs" && takeover === null}
                onOpenTask={(taskId) => {
                  selectTask(taskId);
                  setView("workspace");
                }}
                onBack={leavePage}
              />
            )}
            {view === "jira" && (
              <JiraView
                active={view === "jira" && takeover === null}
                onOpenTask={(taskId) => {
                  selectTask(taskId);
                  setView("workspace");
                }}
                onOpenSettings={() => {
                  setSettingsSection("sources");
                  openSettings();
                }}
                onBack={leavePage}
              />
            )}
            {view === "settings" && (
              <SettingsView
                section={settingsSection}
                onSectionChange={setSettingsSection}
                active={view === "settings" && takeover === null}
                onBack={leavePage}
                onOpenAutomations={openAutomations}
                onRunSetup={() => onRunSetup?.()}
              />
            )}
            <div
              className={isPage(view) ? "hidden" : "flex h-full min-w-0 flex-1"}
            >
              <WorkspaceView
                focusedTaskId={visibleTaskId}
                visible={view === "workspace" && takeover === null}
                openedTaskIds={openedTaskIds}
                onCloseTask={requestCloseTask}
                composer={
                  draft && draftFocused ? (
                    <NewTaskComposer
                      draft={draft}
                      onChange={(patch) =>
                        setDraft((prev) =>
                          prev ? { ...prev, ...patch } : prev,
                        )
                      }
                      origin={draftOrigin}
                      tasks={boardTasks}
                      recents={newTaskPrefs.recents}
                      focusSignal={draftFocusSignal}
                      onSubmitted={onDraftSubmitted}
                    />
                  ) : null
                }
              />
            </div>
          </div>
        </SidebarRevealContext.Provider>
        <TakeoverDialog
          open={takeover !== null}
          taskTitle={
            takeover ? (taskTitleRef.current.get(takeover.taskId) ?? "") : ""
          }
          presence={takeover?.presence ?? null}
          onCancel={() => setTakeover(null)}
          onAttachAnyway={() => {
            if (!takeover) return;
            const { taskId } = takeover;
            setTakeover(null);
            openTask(taskId);
          }}
        />
        <ToastHost>
          {/* "New version available" card with the brew command (see UpdateBanner). */}
          <UpdateBanner />
        </ToastHost>
        <ImportDialogHost />
        <ResumeDialogHost />
        {/* After the dialogs that ask questions, so a confirmation stacks above them. */}
        <ConfirmHost />
      </div>
    </div>
  );
}
