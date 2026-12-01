// Resource Access: the proposed commit message of a task under the Sign &
// Push gate (docs/pr-ops-port/sign-gate.md), one file per task at
// `<stateDir>/commit-proposals/<taskId>.txt`: outside the worktree, so it
// is never staged, and a plain file `git commit -F` reads.

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommitMessageFileAccess } from "../contracts/sign-gate.js";

export class LocalCommitMessageFileAccess implements CommitMessageFileAccess {
  constructor(private readonly dir: string) {}

  private path(taskId: string): string {
    // Task ids are UUIDs, but never trust a path component.
    return join(this.dir, `${taskId.replace(/[^A-Za-z0-9._-]/g, "_")}.txt`);
  }

  async write(taskId: string, message: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const path = this.path(taskId);
    await writeFile(path, message.endsWith("\n") ? message : `${message}\n`);
    return path;
  }

  async remove(taskId: string): Promise<void> {
    await rm(this.path(taskId), { force: true });
  }
}
