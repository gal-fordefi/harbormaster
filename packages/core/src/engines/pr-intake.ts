// Engine: PR Ops-style intake — open PRs you authored or were asked to review
// become board tasks without spawning an agent (docs/pr-ops-port/pr-intake.md).

import type { Task } from "../contracts/model.js";
import type { TaskTypeDefinition } from "../contracts/stages.js";
import {
  findStage,
  firstStageOfPhase,
  initialStage,
  isTaskPhase,
} from "./task-types.js";

/** A live (non-done) task already bound to this repository PR, if any. */
export function openTaskBoundToPullRequest(
  tasks: readonly Task[],
  repositoryId: string,
  pullRequestNumber: number,
): Task | undefined {
  return tasks.find(
    (task) =>
      task.phase !== "done" &&
      task.repositoryId === repositoryId &&
      task.pr?.number === pullRequestNumber,
  );
}

/** Facts for an unbound `authoredPr` entity (search hit plus draft state). */
export function authoredPrFacts(hit: {
  repository: string;
  number: number;
  url: string;
  title: string;
  author?: string;
  isDraft?: boolean;
}): Record<string, unknown> {
  return {
    repository: hit.repository,
    number: hit.number,
    url: hit.url,
    title: hit.title,
    author: hit.author ?? null,
    isDraft: hit.isDraft ?? null,
  };
}

/**
 * The stage a PR-intake `createTask` lands in: an explicit `stageId` (or phase
 * id) when given, otherwise the type's usual backlog vs in-progress start.
 */
export function resolveNewTaskStage(
  type: TaskTypeDefinition,
  options: { startNow: boolean; stageId?: string },
): ReturnType<typeof initialStage> {
  const wanted = options.stageId?.trim();
  if (wanted) {
    const byId = findStage(type, wanted);
    if (byId) {
      if (byId.phase === "done") {
        throw new Error(
          `Cannot create a task directly in Done (stage "${wanted}")`,
        );
      }
      return byId;
    }
    if (isTaskPhase(wanted)) {
      const byPhase = firstStageOfPhase(type, wanted);
      if (byPhase && byPhase.phase !== "done") return byPhase;
    }
    throw new Error(`No stage "${wanted}" in type "${type.id}"`);
  }
  return initialStage(type, options.startNow);
}

/** Authored PR intake: draft → In progress, open → In review (no worktree yet). */
export function authoredIntakeStageId(isDraft: boolean): string {
  return isDraft ? "in-progress" : "in-review";
}
