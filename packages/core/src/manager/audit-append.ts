// Manager helper: best-effort audit log append shared across feature runtimes
// (`SlackRuntime`, `JiraRuntime`) so audit write failures log consistently
// without failing an already-completed user action.

import type { AuditEntry, AuditLogAccess } from "../contracts/automations.js";
import type { CoreLogger, CoreLogScope } from "../contracts/logger.js";
import { logErrorMessage } from "../utilities/timed.js";

/** Append entries to `audit` if configured, logging a warning if the write fails. */
export async function safeAppendAudit(
  audit: AuditLogAccess | undefined,
  entries: readonly AuditEntry[],
  logger: CoreLogger | undefined,
  scope: CoreLogScope,
  context: string,
): Promise<void> {
  if (!audit) return;
  try {
    await audit.append(entries);
  } catch (error) {
    logger?.warn(scope, context, { error: logErrorMessage(error) });
  }
}
