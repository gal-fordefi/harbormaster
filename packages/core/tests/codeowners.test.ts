import { describe, expect, it } from "vitest";
import { codeOwnersFor, parseCodeOwners } from "../src/engines/codeowners.js";

const owners = (text: string, path: string) =>
  codeOwnersFor(parseCodeOwners(text), path);

describe("CODEOWNERS", () => {
  it("parses users and teams, dropping comments, blanks and email owners", () => {
    const rules = parseCodeOwners(`# top comment

*.ts   @alice @org/web  dev@example.com # trailing
/docs/ @bob
`);
    expect(
      rules.map(({ pattern, users, teams }) => ({ pattern, users, teams })),
    ).toEqual([
      { pattern: "*.ts", users: ["alice"], teams: ["org/web"] },
      { pattern: "/docs/", users: ["bob"], teams: [] },
    ]);
  });

  it("the last matching rule wins, and a rule with no owners un-owns", () => {
    const text = `* @everyone
src/ @src-owner
src/generated/
`;
    expect(owners(text, "README.md").users).toEqual(["everyone"]);
    expect(owners(text, "src/a.ts").users).toEqual(["src-owner"]);
    expect(owners(text, "src/generated/x.ts").users).toEqual([]);
  });

  it("unanchored names match at any depth; a slash anchors at the root", () => {
    expect(owners("build/ @b", "pkg/build/out.js").users).toEqual(["b"]);
    expect(owners("/build/ @b", "pkg/build/out.js").users).toEqual([]);
    expect(owners("/build/ @b", "build/out.js").users).toEqual(["b"]);
    expect(owners("apps/web @w", "apps/web/index.ts").users).toEqual(["w"]);
    expect(owners("apps/web @w", "x/apps/web/index.ts").users).toEqual([]);
  });

  it("a trailing slash is directory-only; a bare name owns a file or a directory", () => {
    expect(owners("docs/ @d", "docs").users).toEqual([]);
    expect(owners("docs/ @d", "docs/a.md").users).toEqual(["d"]);
    expect(owners("Makefile @m", "Makefile").users).toEqual(["m"]);
    expect(owners("Makefile @m", "sub/Makefile").users).toEqual(["m"]);
  });

  it("globs: `*` stays within a segment, `**` crosses them, `dir/*` owns direct children only", () => {
    expect(owners("*.md @md", "a/b/c.md").users).toEqual(["md"]);
    expect(owners("/src/*.ts @s", "src/a.ts").users).toEqual(["s"]);
    expect(owners("/src/*.ts @s", "src/x/a.ts").users).toEqual([]);
    expect(owners("/src/**/*.ts @s", "src/x/y/a.ts").users).toEqual(["s"]);
    expect(owners("/src/**/*.ts @s", "src/a.ts").users).toEqual(["s"]);
    expect(owners("docs/* @d", "docs/a.md").users).toEqual(["d"]);
    expect(owners("docs/* @d", "docs/sub/a.md").users).toEqual([]);
    expect(owners("file?.txt @q", "file1.txt").users).toEqual(["q"]);
    expect(owners("file?.txt @q", "file10.txt").users).toEqual([]);
  });

  it("regex metacharacters in patterns are literal", () => {
    expect(owners("a+b.(c) @x", "a+b.(c)").users).toEqual(["x"]);
    expect(owners("a+b.(c) @x", "aab.(c)").users).toEqual([]);
  });
});
