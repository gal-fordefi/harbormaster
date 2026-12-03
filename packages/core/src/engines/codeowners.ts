// Engine: CODEOWNERS parsing and matching (GitHub's rules: gitignore-style
// patterns, the LAST matching line wins, a line with no owners un-owns its
// paths). Pure; the file text comes from ReviewerAccess.codeOwners.

/** One parsed CODEOWNERS line. */
export interface CodeOwnersRule {
  pattern: string;
  /** `@user` logins without the `@`. */
  users: string[];
  /** `@org/team` as `org/team`. */
  teams: string[];
  matcher: RegExp;
}

/** The rules of a CODEOWNERS file, in file order (comments, blanks and email owners dropped). */
export function parseCodeOwners(text: string): CodeOwnersRule[] {
  const rules: CodeOwnersRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (!pattern) continue;
    const users: string[] = [];
    const teams: string[] = [];
    for (const owner of owners) {
      if (!owner.startsWith("@")) continue;
      const name = owner.slice(1);
      if (name.includes("/")) teams.push(name);
      else if (name) users.push(name);
    }
    rules.push({ pattern, users, teams, matcher: patternMatcher(pattern) });
  }
  return rules;
}

/** The owners of one repository-relative path: the last matching rule's. */
export function codeOwnersFor(
  rules: readonly CodeOwnersRule[],
  path: string,
): { users: string[]; teams: string[] } {
  const normalized = path.replace(/^\/+/, "");
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index];
    if (rule?.matcher.test(normalized)) {
      return { users: rule.users, teams: rule.teams };
    }
  }
  return { users: [], teams: [] };
}

function patternMatcher(pattern: string): RegExp {
  let body = pattern;
  const directoryOnly = body.endsWith("/");
  body = body.replace(/\/+$/, "");
  // A slash at the start or in the middle anchors the pattern at the root.
  const anchored = body.startsWith("/") || body.includes("/");
  body = body.replace(/^\/+/, "");
  let source = "";
  for (let index = 0; index < body.length; index++) {
    const char = body[index] as string;
    if (char === "*" && body[index + 1] === "*") {
      const slashAfter = body[index + 2] === "/";
      source += slashAfter ? "(?:.*/)?" : ".*";
      index += slashAfter ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const prefix = anchored ? "^" : "^(?:.*/)?";
  // GitHub: `docs/*` owns docs' direct children only, not its subfolders.
  const suffix = directoryOnly
    ? "/.*$"
    : body.endsWith("/*")
      ? "$"
      : "(?:/.*)?$";
  return new RegExp(`${prefix}${source}${suffix}`);
}
