// Utility: markdown-ish text → Atlassian Document Format (Jira Cloud REST
// v3 takes comments only as ADF). Covers what proposal comments use:
// paragraphs (blank-line separated), line breaks, `* ` / `- ` bullet lists,
// `[text](https://…)` links, `**bold**` and `` `code` ``. Everything else is
// plain text.

import type { JiraAdfDocument } from "../contracts/jira.js";

interface AdfText {
  type: "text";
  text: string;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
}

const INLINE =
  /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;

function inline(text: string): AdfText[] {
  const nodes: AdfText[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last)
      nodes.push({ type: "text", text: text.slice(last, index) });
    if (match[1] !== undefined && match[2] !== undefined) {
      nodes.push({
        type: "text",
        text: match[1],
        marks: [{ type: "link", attrs: { href: match[2] } }],
      });
    } else if (match[3] !== undefined) {
      nodes.push({ type: "text", text: match[3], marks: [{ type: "strong" }] });
    } else if (match[4] !== undefined) {
      nodes.push({ type: "text", text: match[4], marks: [{ type: "code" }] });
    }
    last = index + match[0].length;
  }
  if (last < text.length) nodes.push({ type: "text", text: text.slice(last) });
  return nodes;
}

function paragraph(lines: readonly string[]): unknown {
  const content: unknown[] = [];
  lines.forEach((line, index) => {
    if (index > 0) content.push({ type: "hardBreak" });
    content.push(...inline(line));
  });
  return { type: "paragraph", content };
}

const BULLET = /^\s*[*-]\s+(?:\[[ x]\]\s+)?/;

/** `text` as an ADF document. */
export function markdownToAdf(text: string): JiraAdfDocument {
  const content: unknown[] = [];
  for (const block of text.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((line) => line.trim() !== "");
    if (lines.length === 0) continue;
    if (lines.every((line) => BULLET.test(line))) {
      content.push({
        type: "bulletList",
        content: lines.map((line) => ({
          type: "listItem",
          content: [paragraph([line.replace(BULLET, "")])],
        })),
      });
    } else {
      content.push(paragraph(lines));
    }
  }
  return { type: "doc", version: 1, content };
}
