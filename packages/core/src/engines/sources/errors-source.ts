// Built-in source `errors`: Harbormaster watching itself (ported from PR
// Ops' error monitor; docs/pr-ops-port/error-monitor.md). Each poll reads
// what was appended to the app's own log and to the automations audit log
// since the last one (cursor: byte offsets, see
// access/local-error-signal-access.ts), parses error records, drops
// transient noise and folds them into per-fingerprint groups (kept in the
// cursor). A group over the threshold (`minOccurrences` within
// `windowMinutes`) is one subject `errors/<fingerprint>`, entity `error`
// (`errors.error.appeared` when it crosses), until its window is empty.

import type {
  AutomationRepoView,
  AutomationTaskView,
  Snapshot,
  Source,
} from "../../contracts/automations.js";
import type { ErrorGroup, ErrorSignalCursor } from "../../contracts/errors.js";
import {
  DEFAULT_ERRORS_MIN_OCCURRENCES,
  DEFAULT_ERRORS_WINDOW_MINUTES,
} from "../../contracts/settings.js";
import { errorMessage } from "../../utilities/timed.js";
import {
  auditErrorRecords,
  compileIgnorePatterns,
  ERRORS_SOURCE_ID,
  errorFacts,
  foldErrorRecords,
  parseLogErrors,
} from "../error-signals.js";
/** What the source persists between polls. */
export interface ErrorsSourceCursor {
  read?: ErrorSignalCursor;
  groups?: Record<string, ErrorGroup>;
}

export const errorsSource: Source = {
  id: ERRORS_SOURCE_ID,
  title: "Harbormaster errors",
  interval: 60_000,
  settingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      minOccurrences: {
        type: "integer",
        title: "Report after this many occurrences",
        minimum: 1,
        maximum: 1000,
        default: DEFAULT_ERRORS_MIN_OCCURRENCES,
        description:
          "How often the same error must happen within the window before it reaches the inbox.",
      },
      windowMinutes: {
        type: "integer",
        title: "Within (minutes)",
        minimum: 5,
        maximum: 1440,
        default: DEFAULT_ERRORS_WINDOW_MINUTES,
        description: "The window the occurrences are counted in.",
      },
      ignorePatterns: {
        type: "array",
        title: "Ignore errors matching",
        items: { type: "string" },
        default: [],
        description:
          "Case-insensitive regular expressions; a matching error is never reported (network, timeout and rate-limit noise is always ignored).",
      },
      repository: {
        type: "string",
        title: "Harbormaster repository",
        description:
          "Repository id Investigate tasks open in (default: a registered repository named harbormaster; none = a chat task).",
      },
    },
  },
  async snapshot(ctx) {
    const access = ctx.services.errors;
    if (!access) return [];
    const minOccurrences = integerSetting(
      ctx.settings.minOccurrences,
      DEFAULT_ERRORS_MIN_OCCURRENCES,
    );
    const windowMinutes = integerSetting(
      ctx.settings.windowMinutes,
      DEFAULT_ERRORS_WINDOW_MINUTES,
    );
    const cursor = (ctx.cursor ?? {}) as ErrorsSourceCursor;
    let read: Awaited<ReturnType<typeof access.read>>;
    try {
      read = await access.read(cursor.read);
    } catch (error) {
      ctx.warn(`Could not read Harbormaster's logs: ${errorMessage(error)}`);
      return ctx.previous.map((entry) => ({ ...entry, stale: true }));
    }
    const groups = foldErrorRecords(
      cursor.groups ?? {},
      [...parseLogErrors(read.logText), ...auditErrorRecords(read.audit)],
      {
        now: ctx.now(),
        windowMs: windowMinutes * 60_000,
        minOccurrences,
        ignore: compileIgnorePatterns(ctx.settings.ignorePatterns),
      },
    );
    ctx.setCursor({ read: read.cursor, groups } satisfies ErrorsSourceCursor);
    const locations = access.locations();
    const repository = harbormasterRepository(
      ctx.settings.repository,
      ctx.repositories,
      ctx.tasks,
    );
    return Object.values(groups)
      .filter((group) => group.alerting)
      .map(
        (group): Snapshot => ({
          subject: `errors/${group.fingerprint}`,
          entity: "error",
          facts: errorFacts(group, {
            threshold: minOccurrences,
            windowMinutes,
            logFile: locations.appLog ?? null,
            auditDir: locations.auditDir,
            repository,
          }),
        }),
      );
  },
};

/**
 * Where Investigate tasks open: the `repository` setting, else a
 * registered repository (or one a task runs in) named `harbormaster`;
 * `null` = none (the task is a chat).
 */
export function harbormasterRepository(
  setting: unknown,
  repositories: readonly AutomationRepoView[],
  tasks: readonly AutomationTaskView[],
): string | null {
  if (typeof setting === "string" && setting.trim()) return setting.trim();
  const named = (id: string | null | undefined): id is string =>
    !!id && /(?:^|\/)harbormaster$/i.test(id);
  return (
    repositories.map((repo) => repo.id).find(named) ??
    tasks.map((task) => task.repository).find(named) ??
    null
  );
}

function integerSetting(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}
