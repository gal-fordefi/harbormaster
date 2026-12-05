// Jira page: open tickets assigned to the user plus keys linked from tasks.
import { ExternalLink, RefreshCw, Search, Ticket, X } from "lucide-react";
import type { JSX } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JiraListRow, ListJiraTicketsResult } from "../../../preload/api";
import { filterJiraListRows } from "../lib/jira-view-filters";
import { isTypingTarget } from "../lib/keyboard-guard";
import { relativeTime } from "../lib/time-format";
import { useNow } from "../lib/use-now";
import { cn } from "../lib/utils";
import { describeThrown, pushToast } from "../toast";
import { SidebarRevealButton } from "./SidebarReveal";
import { badgeVariants } from "./ui/badge";
import { Button } from "./ui/button";
import { Segmented } from "./ui/segmented";

const STATUS_VARIANT: Record<
  JiraListRow["statusCategory"],
  "neutral" | "running" | "merged"
> = {
  todo: "neutral",
  "in-progress": "running",
  done: "merged",
  unknown: "neutral",
};

type SourceFilter = "all" | "assigned" | "linked";

export function JiraView({
  active,
  onOpenTask,
  onOpenSettings,
  onBack,
}: {
  active: boolean;
  onOpenTask: (taskId: string) => void;
  onOpenSettings: () => void;
  onBack: () => void;
}): JSX.Element {
  const now = useNow();
  const [result, setResult] = useState<ListJiraTicketsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [source, setSource] = useState<SourceFilter>("all");
  const searchRef = useRef<HTMLInputElement>(null);

  const load = useCallback((refresh = false) => {
    setLoading(true);
    void window.harbormaster.core
      .listJiraTickets(refresh ? { refresh: true } : {})
      .then(setResult)
      .catch((error: unknown) => {
        setResult({
          status: "error",
          errorKind: "other",
          message: describeThrown(error),
        });
        pushToast(`Could not read Jira: ${describeThrown(error)}`);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented) return;
      if (document.querySelector("[data-radix-popper-content-wrapper]")) return;
      if (isTypingTarget(event.target)) {
        (event.target as HTMLElement).blur();
        return;
      }
      event.preventDefault();
      onBack();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, onBack]);

  const rows = useMemo(() => {
    const list = result?.rows ?? [];
    const bySource =
      source === "assigned"
        ? list.filter((row) => row.assignedToMe)
        : source === "linked"
          ? list.filter((row) => row.linkedFromTask)
          : list;
    return filterJiraListRows(bySource, search);
  }, [result, search, source]);

  const metaLine =
    result?.status === "ok"
      ? `${rows.length} shown${result.cached ? " · cached" : ""}`
      : null;

  return (
    <div
      data-testid="jira-view"
      className="flex h-full min-w-0 flex-1 flex-col outline-none"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
        <SidebarRevealButton />
        <Ticket className="h-4 w-4 text-foreground" aria-hidden />
        <span className="text-sm font-medium">Jira</span>
        {metaLine && (
          <span className="text-xs text-muted-foreground">{metaLine}</span>
        )}
        <RefreshButton
          loading={loading}
          onClick={() => load(true)}
          className="ml-auto"
        />
      </header>
      {result?.status === "unconfigured" && (
        <SetupState
          message={result.message ?? ""}
          onOpenSettings={onOpenSettings}
        />
      )}
      {result?.status === "error" && (
        <ErrorState message={result.message ?? "Jira request failed."} />
      )}
      {result?.status === "ok" && (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
            <Segmented
              ariaLabel="Ticket source"
              size="sm"
              testId="jira-source-filter"
              value={source}
              onValueChange={(value) => setSource(value as SourceFilter)}
              options={[
                { value: "all", label: "All", testId: "jira-source-all" },
                {
                  value: "assigned",
                  label: "Assigned to me",
                  testId: "jira-source-assigned",
                },
                {
                  value: "linked",
                  label: "From tasks",
                  testId: "jira-source-linked",
                },
              ]}
            />
            <SearchBox
              search={search}
              setSearch={setSearch}
              searchRef={searchRef}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
            {rows.length === 0 ? (
              <p
                className="py-8 text-center text-sm text-muted-foreground"
                data-testid="jira-empty"
              >
                No matching tickets.
              </p>
            ) : (
              <table
                className="w-full border-collapse text-left text-sm"
                data-testid="jira-table"
              >
                <thead className="sticky top-0 z-[1] bg-background text-xs text-muted-foreground">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Key</th>
                    <th className="py-2 pr-3 font-medium">Summary</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Type</th>
                    <th className="py-2 pr-3 font-medium">Priority</th>
                    <th className="py-2 pr-3 font-medium">Parent</th>
                    <th className="py-2 pr-3 font-medium">Tasks</th>
                    <th className="py-2 pr-3 font-medium">PRs</th>
                    <th className="py-2 font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <JiraTableRow
                      key={row.key}
                      row={row}
                      now={now}
                      onOpenTask={onOpenTask}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
      {result === null && (
        <p className="py-8 text-center text-sm text-muted-foreground">
          Loading…
        </p>
      )}
    </div>
  );
}

function RefreshButton({
  loading,
  onClick,
  className,
}: {
  loading: boolean;
  onClick: () => void;
  className?: string;
}): JSX.Element {
  return (
    <Button
      size="sm"
      variant="secondary"
      className={className}
      data-testid="jira-refresh"
      disabled={loading}
      onClick={onClick}
      title="Refresh from Jira"
    >
      <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
      Refresh
    </Button>
  );
}

function SearchBox({
  search,
  setSearch,
  searchRef,
}: {
  search: string;
  setSearch: (value: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
}): JSX.Element {
  return (
    <div className="relative ml-auto w-56">
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <input
        ref={searchRef}
        type="search"
        data-testid="jira-search"
        aria-label="Filter tickets"
        placeholder="Filter…"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        spellCheck={false}
        className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-7 text-[13px] text-foreground transition-colors duration-[120ms] ease-out placeholder:text-muted-foreground/70 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      {search && (
        <button
          type="button"
          data-testid="jira-search-clear"
          aria-label="Clear filter"
          onClick={() => {
            setSearch("");
            searchRef.current?.focus();
          }}
          className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
    </div>
  );
}

function SetupState({
  message,
  onOpenSettings,
}: {
  message: string;
  onOpenSettings: () => void;
}): JSX.Element {
  return (
    <div
      className="mx-auto flex max-w-lg flex-col gap-3 px-6 py-16 text-sm text-muted-foreground"
      data-testid="jira-setup"
    >
      <p className="text-base font-medium text-foreground">Connect Jira</p>
      <p>{message}</p>
      <p>
        Add an API token with{" "}
        <code className="rounded bg-muted px-1 py-0.5 text-xs">
          security add-generic-password -s harbormaster-jira -a you@company.com
          -w
        </code>
        ; the token is never stored in config. Set{" "}
        <code className="rounded bg-muted px-1 py-0.5 text-xs">
          sources.jira.settings.siteUrl
        </code>{" "}
        and your email in Settings.
      </p>
      <Button
        size="sm"
        variant="secondary"
        data-testid="jira-open-settings"
        onClick={onOpenSettings}
      >
        Open Settings
      </Button>
    </div>
  );
}

function ErrorState({ message }: { message: string }): JSX.Element {
  return (
    <div
      className="mx-auto max-w-lg px-6 py-16 text-sm text-destructive"
      data-testid="jira-error"
    >
      {message}
    </div>
  );
}

function JiraTableRow({
  row,
  now,
  onOpenTask,
}: {
  row: JiraListRow;
  now: number;
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const openIssue = (): void => {
    void window.harbormaster.shell.openExternal(row.url).then((opened) => {
      if (!opened) {
        pushToast(
          `Not opening ${row.url}: it is not on the configured Jira site.`,
          "warning",
        );
      }
    });
  };
  return (
    <tr data-testid={`jira-row-${row.key}`} className="border-t border-border">
      <td className="py-2 pr-3 align-top">
        <button
          type="button"
          data-testid={`jira-key-${row.key}`}
          onClick={openIssue}
          className="inline-flex items-center gap-1 font-mono text-primary hover:underline"
        >
          {row.key}
          <ExternalLink className="h-3 w-3 opacity-60" aria-hidden />
        </button>
      </td>
      <td className="max-w-xs py-2 pr-3 align-top">{row.summary}</td>
      <td className="py-2 pr-3 align-top">
        <span
          className={badgeVariants({
            variant: STATUS_VARIANT[row.statusCategory],
          })}
        >
          {row.status || "—"}
        </span>
      </td>
      <td className="py-2 pr-3 align-top text-muted-foreground">
        {row.issueType ?? "—"}
      </td>
      <td className="py-2 pr-3 align-top text-muted-foreground">
        {row.priority ?? "—"}
      </td>
      <td className="py-2 pr-3 align-top text-muted-foreground">
        {row.parent ? (
          <span title={row.parent.summary}>
            {row.parent.key}
            {row.parent.summary ? ` · ${row.parent.summary}` : ""}
          </span>
        ) : (
          "—"
        )}
      </td>
      <td className="py-2 pr-3 align-top">
        {row.tasks.length === 0 ? (
          "—"
        ) : (
          <ul className="flex flex-col gap-0.5">
            {row.tasks.map((task) => (
              <li key={task.taskId}>
                <button
                  type="button"
                  data-testid={`jira-task-link-${row.key}-${task.taskId}`}
                  className="text-left text-primary hover:underline"
                  onClick={() => onOpenTask(task.taskId)}
                >
                  {task.title}
                </button>
              </li>
            ))}
          </ul>
        )}
      </td>
      <td className="py-2 pr-3 align-top font-mono text-xs">
        {row.pullRequests.length === 0
          ? "—"
          : row.pullRequests.map((pr) => `#${pr.number}`).join(", ")}
      </td>
      <td
        className="py-2 align-top tabular-nums text-muted-foreground"
        title={row.updatedAt}
      >
        {row.updatedAt ? relativeTime(row.updatedAt, now) : "—"}
      </td>
    </tr>
  );
}
