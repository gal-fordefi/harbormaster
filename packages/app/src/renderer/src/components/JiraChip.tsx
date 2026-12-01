// The task's Jira issue ("HM-12 · In Review") as a small pill on board
// cards and the workspace header (docs/pr-ops-port/jira.md). The issue
// comes from `task.jira`, which core's refresh keeps in sync with the
// `jira` source. Clicking opens the issue in the browser through main's
// allowlisted `shell:openExternal` (the configured Jira site is allowed).
import type { JSX, MouseEvent } from "react";
import type { Task } from "../../../preload/api";
import { cn } from "../lib/utils";
import { pushToast } from "../toast";
import { badgeVariants } from "./ui/badge";

type JiraIssue = NonNullable<Task["jira"]>;

const VARIANT: Record<
  JiraIssue["statusCategory"],
  "neutral" | "running" | "merged"
> = {
  todo: "neutral",
  "in-progress": "running",
  done: "merged",
  unknown: "neutral",
};

/** "HM-12 · In Review". */
export function jiraChipLabel(issue: JiraIssue): string {
  return issue.status ? `${issue.key} \u00b7 ${issue.status}` : issue.key;
}

export function JiraChip({
  task,
  className,
}: {
  task: Task;
  className?: string;
}): JSX.Element | null {
  const issue = task.jira;
  if (!issue) return null;
  const open = (event: MouseEvent<HTMLButtonElement>): void => {
    // The chip sits inside the card's / header's own click target.
    event.stopPropagation();
    void window.harbormaster.shell
      .openExternal(issue.url)
      .then((opened) => {
        if (!opened) {
          pushToast(
            `Not opening ${issue.url}: it is not on the configured Jira site.`,
            "warning",
          );
        }
      })
      .catch((error: unknown) => {
        console.error("openExternal failed:", error);
      });
  };
  return (
    <button
      type="button"
      data-testid="jira-chip"
      data-jira-key={issue.key}
      onClick={open}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      title={`${issue.key}${issue.summary ? `: ${issue.summary}` : ""} — open in Jira`}
      className={cn(
        badgeVariants({ variant: VARIANT[issue.statusCategory] }),
        "shrink-0 cursor-pointer font-mono focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary",
        className,
      )}
    >
      {jiraChipLabel(issue)}
    </button>
  );
}
