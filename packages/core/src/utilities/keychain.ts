// Utility: read generic passwords from the macOS keychain. Shared by access
// services (Slack, Jira) so every keychain lookup uses one timeout, platform
// guard, and `security find-generic-password` invocation.

import { tryRun } from "./run.js";

/** Default wall-clock limit for a single `security find-generic-password` read. */
export const DEFAULT_KEYCHAIN_TIMEOUT_MS = 10_000;

/**
 * Read a generic password from the macOS keychain (`undefined` on non-macOS,
 * when no entry exists, or when `security` fails / times out).
 */
export async function readKeychainPassword(
  service: string,
  account?: string,
  options?: { timeoutMs?: number },
): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const args = ["find-generic-password", "-s", service];
  if (account) args.push("-a", account);
  args.push("-w");
  return tryRun("security", args, undefined, {
    timeoutMs: options?.timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS,
  });
}
