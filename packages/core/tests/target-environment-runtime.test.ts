// The per-task target environment override (manager/target-environment-runtime.ts):
// validated against the task's repository pipeline, written as
// `Task.targetEnvironment`, cleared with null, published only on a change.

import { describe, expect, it, vi } from "vitest";
import type { GlobalConfig, Task } from "../src/contracts/model.js";
import type {
  ConfigAccess,
  TaskStateAccess,
} from "../src/contracts/services.js";
import { TargetEnvironmentRuntime } from "../src/manager/target-environment-runtime.js";

const REPO = "github.com/acme/widgets";

function setup(initial: Partial<Task> = {}) {
  let stored: Task = {
    id: "t1",
    kind: "task",
    phase: "waiting",
    type: "development",
    stage: "in-review",
    title: "Widget",
    initialPrompt: "",
    repositoryId: REPO,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    stateChangedAt: "2026-01-01T00:00:00Z",
    ...initial,
  };
  const config: GlobalConfig = {
    repositories: {
      [REPO]: {
        deployment: {
          environments: [
            { id: "staging", label: "Staging" },
            { id: "eu", label: "EU", aliases: ["production"] },
          ],
          stages: [],
        },
      },
    },
  };
  const tasks = {
    getTask: async (id: string) => (id === stored.id ? stored : undefined),
    patchTask: async (
      id: string,
      patch: (current: Task) => Task | undefined,
    ) => {
      if (id !== stored.id) return undefined;
      stored = patch(structuredClone(stored)) ?? stored;
      return stored;
    },
  } as unknown as TaskStateAccess;
  const publish = vi.fn(async () => {});
  const runtime = new TargetEnvironmentRuntime({
    tasks,
    config: { load: async () => config } as unknown as ConfigAccess,
    clock: { now: () => new Date("2026-02-01T00:00:00Z") },
    publish,
  });
  return { runtime, publish, current: () => stored };
}

describe("setTaskTargetEnvironment", () => {
  it("stores the environment id the target resolves to, and publishes the task", async () => {
    const { runtime, publish, current } = setup();
    const task = await runtime.set("t1", "prod");
    expect(task.targetEnvironment).toBe("eu");
    expect(task.updatedAt).toBe("2026-02-01T00:00:00.000Z");
    expect(current().targetEnvironment).toBe("eu");
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await runtime.set("t1", "non-prod")).targetEnvironment).toBe(
      "staging",
    );
    expect((await runtime.set("t1", "none")).targetEnvironment).toBe("none");
  });

  it("null (or blank) clears the override; an unchanged value publishes nothing", async () => {
    const { runtime, publish, current } = setup({ targetEnvironment: "eu" });
    await runtime.set("t1", "eu");
    expect(publish).not.toHaveBeenCalled();
    const cleared = await runtime.set("t1", null);
    expect(cleared).not.toHaveProperty("targetEnvironment");
    expect(current()).not.toHaveProperty("targetEnvironment");
    expect(publish).toHaveBeenCalledTimes(1);
    await runtime.set("t1", "  ");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("rejects a target that names no environment of the pipeline, and an unknown task", async () => {
    const { runtime, current } = setup();
    await expect(runtime.set("t1", "pre")).rejects.toThrow(
      'Unknown target environment "pre"; expected one of: none, staging, eu',
    );
    expect(current()).not.toHaveProperty("targetEnvironment");
    await expect(runtime.set("nope", "none")).rejects.toThrow(
      "Task not found: nope",
    );
  });

  it("a task without a pipeline keeps a known name for later", async () => {
    const { runtime } = setup({ repositoryId: "github.com/acme/other" });
    expect((await runtime.set("t1", "Prod")).targetEnvironment).toBe(
      "production",
    );
  });
});
