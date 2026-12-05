import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ImportPrOpsStateAccess } from "../src/access/import-pr-ops-state-access.js";

const fixture = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "fixtures/pr-ops/state.json",
);

describe("ImportPrOpsStateAccess", () => {
  it("parses a real-shaped fixture with extra and missing fields", async () => {
    const access = new ImportPrOpsStateAccess({ statePath: fixture });
    const snap = await access.readState();
    expect(snap.tasks).toHaveLength(3);
    const active = snap.tasks.find((t) => t.id === "task-active-code");
    expect(active?.jira_key).toBe("SEC-16");
    expect(active?.context).toMatchObject({ jira_keys: ["SEC-16"] });
    expect(snap.escalations).toHaveLength(1);
    expect(snap.dismissedEscalationIds).toEqual(["esc-old"]);
    expect(snap.jiraTickets["SEC-16"]?.summary).toBe("Runner egress hardening");
  });

  it("returns empty when the file is missing", async () => {
    const access = new ImportPrOpsStateAccess({
      statePath: join(fixture, "..", "missing-state.json"),
    });
    const snap = await access.readState();
    expect(snap.tasks).toEqual([]);
    expect(snap.escalations).toEqual([]);
  });
});
