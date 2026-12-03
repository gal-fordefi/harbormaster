// Utility: GitHub repository-id parsing (`host/owner/repo`) and `gh` CLI
// execution helpers shared by `GithubPrAccess` and `GithubReviewerAccess`.

import { LONG_RUN_TIMEOUT_MS, type RunOptions, run } from "./run.js";

/** Overrides the `gh` binary (and only `gh`) for e2e: a tiny fake CLI stands in for a real GitHub login. */
export const GH_COMMAND_ENV = "HARBORMASTER_GH_COMMAND";

export type GhExecute = (
  command: string,
  args: string[],
  cwd?: string,
  options?: RunOptions,
) => Promise<string>;

/** Default `gh`/`git` command runner used by GitHub access services. */
export const defaultGhExecute: GhExecute = (command, args, cwd, options) =>
  run(
    command === "gh" ? process.env[GH_COMMAND_ENV] || "gh" : command,
    args,
    cwd,
    // A push runs the user's pre-push hooks: allow it the long limit.
    command === "git" && args[0] === "push"
      ? { timeoutMs: LONG_RUN_TIMEOUT_MS }
      : options,
  );

/** Split a normalized `host/owner/repo` repository id into `{ host, path }`. */
export function githubRepoParts(repositoryId: string): {
  host: string;
  path: string;
} {
  const parts = repositoryId.split("/");
  // A local-path remote (fixtures) yields an empty host: no host flag.
  if (parts.length < 3 || !parts[1] || !parts[2]) {
    throw new Error(
      `Cannot derive owner/repo from repository id: ${repositoryId}`,
    );
  }
  return { host: parts[0] ?? "", path: parts.slice(1).join("/") };
}

/** GraphQL's `repository(owner:, name:)` arguments for a normalized repository id. */
export function githubOwnerAndName(repositoryId: string): {
  owner: string;
  name: string;
} {
  const [owner, ...rest] = githubRepoParts(repositoryId).path.split("/");
  const name = rest.join("/");
  if (!owner || !name) {
    throw new Error(
      `Cannot derive owner/repo from repository id: ${repositoryId}`,
    );
  }
  return { owner, name };
}

/** `owner/repo`, derived from a normalized `host/owner/repo` repository id. */
export function githubApiPath(repositoryId: string): string {
  return githubRepoParts(repositoryId).path;
}

/**
 * `gh`'s `[HOST/]OWNER/REPO` form with the host kept, so GitHub Enterprise
 * repositories are never silently resolved against github.com.
 */
export function ghRepoSlug(repositoryId: string): string {
  const { host, path } = githubRepoParts(repositoryId);
  return host ? `${host}/${path}` : path;
}

/** `gh api` takes the host as a flag; github.com is gh's own default. */
export function githubHostnameArgs(hostOrRepositoryId: string): string[] {
  const host = hostOrRepositoryId.includes("/")
    ? githubRepoParts(hostOrRepositoryId).host
    : hostOrRepositoryId;
  return !host || host === "github.com" ? [] : ["--hostname", host];
}
