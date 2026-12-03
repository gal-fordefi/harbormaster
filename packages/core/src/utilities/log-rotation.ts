// Utility: rotating log naming and backup-count constants shared by the
// Electron app log writer (`packages/app/src/main/app-log.ts`) and core's
// error-monitor log tailer (`access/local-error-signal-access.ts`).

/** Number of rotated backups (`main.1.log` … `main.3.log`) kept besides the live log. */
export const DEFAULT_MAX_LOG_BACKUPS = 3;

/** `basePath` with `.<n>` inserted before its final extension (`main.log` → `main.2.log`). */
export function rotatedLogPath(basePath: string, n: number): string {
  const idx = basePath.lastIndexOf(".");
  if (idx === -1) return `${basePath}.${n}`;
  return `${basePath.slice(0, idx)}.${n}${basePath.slice(idx)}`;
}
