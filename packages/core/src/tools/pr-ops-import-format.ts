import type { ImportPrOpsResult } from "../contracts/pr-ops-import.js";

export function formatImportPrOpsText(result: ImportPrOpsResult): string {
  const header = result.dryRun
    ? "PR Ops import (dry run)"
    : `PR Ops import${result.batchId ? ` · batch ${result.batchId}` : ""}`;
  const lines = [header, ""];
  if (result.skippedFinished > 0) {
    lines.push(`Skipped ${result.skippedFinished} finished PR Ops task(s).`);
  }
  const importTasks = result.tasks.filter((t) => t.action === "import");
  const skipTasks = result.tasks.filter((t) => t.action === "skip");
  lines.push(
    `Tasks: ${importTasks.length} to import, ${skipTasks.length} skipped`,
  );
  for (const task of importTasks) {
    const wt = task.adoptWorktree ? " · adopt worktree" : " · parked";
    lines.push(`  + ${task.title}${wt}`);
  }
  for (const task of skipTasks.slice(0, 5)) {
    lines.push(`  - ${task.title} (${task.reason ?? task.status})`);
  }
  if (skipTasks.length > 5) {
    lines.push(`  … and ${skipTasks.length - 5} more skipped`);
  }
  const importEsc = result.escalations.filter((e) => e.action === "import");
  const skipEsc = result.escalations.filter((e) => e.action === "skip");
  lines.push(
    "",
    `Escalations: ${importEsc.length} to import, ${skipEsc.length} skipped`,
  );
  for (const esc of importEsc) {
    lines.push(`  + ${esc.title}`);
  }
  if (
    !result.dryRun &&
    (result.importedTaskIds.length > 0 ||
      result.importedEscalationItemIds.length > 0)
  ) {
    lines.push(
      "",
      `Imported ${result.importedTaskIds.length} task(s), ${result.importedEscalationItemIds.length} inbox escalation(s).`,
    );
  }
  return lines.join("\n");
}
