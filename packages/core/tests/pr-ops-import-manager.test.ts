import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createCore } from "../src/index.js";
import { dispatchOpCall } from "../src/tools/ops.js";

const fixture = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "fixtures/pr-ops/state.json",
);

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((d) =>
        rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      ),
  );
});

describe("importPrOps manager", () => {
  it("dry-run lists importable rows without writing tasks", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "hm-pr-ops-"));
    tempDirs.push(stateDir);
    const core = createCore({
      stateDir,
      prOps: { statePath: fixture },
      pullRequests: {
        status: async () => undefined,
        statusMany: async () => new Map(),
      },
    });
    const preview = await core.commands.importPrOps({ dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.tasks.filter((t) => t.action === "import")).toHaveLength(2);
    expect(preview.tasks.filter((t) => t.reason === "finished")).toHaveLength(
      1,
    );
    const tasks = await core.commands.listBoard();
    const count = tasks.flatMap((c) => c.groups.flatMap((g) => g.tasks)).length;
    expect(count).toBe(0);
    core.close();
  });

  it("imports tasks idempotently and supports undo", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "hm-pr-ops-"));
    tempDirs.push(stateDir);
    const core = createCore({
      stateDir,
      prOps: { statePath: fixture },
      pullRequests: {
        status: async () => undefined,
        statusMany: async () => new Map(),
      },
    });
    const first = await core.commands.importPrOps();
    expect(first.importedTaskIds.length).toBe(2);
    expect(first.batchId).toBeTruthy();
    const second = await core.commands.importPrOps();
    expect(second.importedTaskIds).toEqual([]);
    expect(
      second.tasks.filter((t) => t.reason === "already imported").length,
    ).toBeGreaterThan(0);
    const undo = await core.commands.undoImport(first.batchId!);
    expect(undo.removed.length).toBe(2);
    core.close();
  });

  it("exposes import_pr_ops op for the CLI", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "hm-pr-ops-"));
    tempDirs.push(stateDir);
    const core = createCore({
      stateDir,
      prOps: { statePath: fixture },
      pullRequests: {
        status: async () => undefined,
        statusMany: async () => new Map(),
      },
    });
    const result = await dispatchOpCall(core.commands, "import_pr_ops", {
      dryRun: true,
      state: fixture,
    });
    expect(result.text).toContain("dry run");
    core.close();
  });
});
