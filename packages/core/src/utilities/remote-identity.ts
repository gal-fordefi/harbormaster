// Utility: git remote URL → stable repository identity. Pure string work,
// shared by repository access (discovery, clone reuse) and the manager
// (matching a clone URL against already-known checkouts).

/**
 * Normalize an `origin` remote URL to a stable, comparable identity:
 * `git@github.com:org/repo.git`, `https://github.com/org/repo.git`, and
 * `https://user@github.com/org/repo` all normalize to `github.com/org/repo`.
 */
export function normalizeRemoteIdentity(remote: string): string {
  let value = remote
    .trim()
    .replace(/\.git\/?$/i, "")
    .replace(/\/$/, "");
  const scp = value.match(/^[^@/]+@([^:]+):(.+)$/);
  if (scp) value = `${scp[1]}/${scp[2]}`;
  else
    value = value
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^@/]+@/, "");
  return value.toLowerCase();
}

const SCP_REMOTE = /^([^@/]+@)([^:/]+)(:.+)$/;
const SSH_URL_REMOTE = /^(ssh:\/\/(?:[^@/]+@)?)([^/:]+)([:/].*)$/i;
/** Hostnames `ssh -G` may be asked about: never an option (`-o…`). */
const SAFE_SSH_HOST = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * The SSH host an scp-style (`git@host:org/repo`) or `ssh://` remote names,
 * which may be an `~/.ssh/config` alias (`github.com-work`); undefined for
 * other remotes or a host that is not a plain hostname.
 */
export function remoteSshHost(remote: string): string | undefined {
  const value = remote.trim();
  const host = (value.match(SCP_REMOTE) ?? value.match(SSH_URL_REMOTE))?.[2];
  return host && SAFE_SSH_HOST.test(host) ? host : undefined;
}

/** `remote` with the SSH host {@link remoteSshHost} found replaced by `host`. */
export function withRemoteSshHost(remote: string, host: string): string {
  const value = remote.trim();
  const pattern = SCP_REMOTE.test(value) ? SCP_REMOTE : SSH_URL_REMOTE;
  return value.replace(
    pattern,
    (_match, prefix: string, _host: string, rest: string) =>
      `${prefix}${host}${rest}`,
  );
}
