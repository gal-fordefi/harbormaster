// Resource Access: read-only git queries about a task worktree's staged
// changes for the Sign & Push gate (docs/pr-ops-port/sign-gate.md). Never
// commits, pushes or touches the index: the user signs and pushes from
// their own terminal pane.

import type {
  GitStagingAccess,
  StagedSummary,
} from "../contracts/sign-gate.js";
import { run, tryRun } from "../utilities/run.js";

/** Files listed in the diffstat text before git summarizes the rest. */
const STAT_FILE_LIMIT = 40;
/** Column width of `git diff --cached --stat`. */
const STAT_WIDTH = 100;

/** `git diff --cached --numstat` → files / insertions / deletions (binary files count as files only). */
export function parseNumstat(
  output: string,
): Pick<StagedSummary, "files" | "insertions" | "deletions"> {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [added, removed] = line.split("\t");
    files += 1;
    const plus = Number(added);
    const minus = Number(removed);
    if (Number.isFinite(plus)) insertions += plus;
    if (Number.isFinite(minus)) deletions += minus;
  }
  return { files, insertions, deletions };
}

export class LocalGitStagingAccess implements GitStagingAccess {
  async stagedSummary(worktreePath: string): Promise<StagedSummary> {
    const [numstat, stat] = await Promise.all([
      run("git", ["diff", "--cached", "--numstat"], worktreePath),
      run(
        "git",
        [
          "diff",
          "--cached",
          `--stat=${STAT_WIDTH}`,
          `--stat-count=${STAT_FILE_LIMIT}`,
        ],
        worktreePath,
      ),
    ]);
    return { ...parseNumstat(numstat), stat: stat.trim() };
  }

  async headCommit(worktreePath: string): Promise<string> {
    return (await run("git", ["rev-parse", "HEAD"], worktreePath)).trim();
  }

  async remoteBranchCommit(
    worktreePath: string,
    branch: string,
  ): Promise<string | undefined> {
    const out = await tryRun(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
      worktreePath,
    );
    return out?.trim() || undefined;
  }
}
