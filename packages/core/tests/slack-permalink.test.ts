// Slack permalink parsing and text cleanup (engines/slack-permalink.ts),
// ported from PR Ops' slack_bridge.py.

import { describe, expect, it } from "vitest";
import {
  buildSlackPermalink,
  cleanSlackText,
  findSlackPermalinks,
  normalizeSlackTs,
  parseSlackPermalink,
  slackTsToIso,
  truncateText,
} from "../src/engines/slack-permalink.js";

describe("normalizeSlackTs", () => {
  it("turns p-digits and bare digits into a dotted ts; keeps dotted ones", () => {
    expect(normalizeSlackTs("p1712345678123456")).toBe("1712345678.123456");
    expect(normalizeSlackTs("1712345678123456")).toBe("1712345678.123456");
    expect(normalizeSlackTs(" 1712345678.123456 ")).toBe("1712345678.123456");
    expect(normalizeSlackTs("")).toBe("");
    expect(normalizeSlackTs("abc")).toBe("abc");
  });
});

describe("parseSlackPermalink", () => {
  it("parses an archives link: workspace, channel, message ts = thread ts", () => {
    expect(
      parseSlackPermalink(
        "see https://Acme.slack.com/archives/c0123ABC/p1712345678123456.",
      ),
    ).toEqual({
      url: "https://Acme.slack.com/archives/c0123ABC/p1712345678123456",
      workspace: "acme",
      channelId: "C0123ABC",
      messageTs: "1712345678.123456",
      threadTs: "1712345678.123456",
    });
  });

  it("a reply link's thread_ts query names the thread root", () => {
    const link = parseSlackPermalink(
      "https://acme.slack.com/archives/C0123ABC/p1712345699000200?thread_ts=1712345600.000100&cid=C0123ABC",
    );
    expect(link).toMatchObject({
      channelId: "C0123ABC",
      messageTs: "1712345699.000200",
      threadTs: "1712345600.000100",
    });
  });

  it("parses enterprise-grid subdomains, private channels and DMs", () => {
    expect(
      parseSlackPermalink(
        "https://acme.enterprise.slack.com/archives/G0PRIV/p1712345678123456",
      ),
    ).toMatchObject({ workspace: "acme.enterprise", channelId: "G0PRIV" });
    expect(
      parseSlackPermalink(
        "https://acme.slack.com/archives/D0DM1/p1712345678123456",
      )?.channelId,
    ).toBe("D0DM1");
  });

  it("parses app.slack.com client links (no workspace)", () => {
    expect(
      parseSlackPermalink(
        "<https://app.slack.com/client/T0TEAM/C0123ABC/p1712345678123456>",
      ),
    ).toMatchObject({
      workspace: "",
      channelId: "C0123ABC",
      messageTs: "1712345678.123456",
      url: "https://app.slack.com/client/T0TEAM/C0123ABC/p1712345678123456",
    });
  });

  it("rejects text without a message link, short p-numbers and user / file links", () => {
    expect(parseSlackPermalink("")).toBeUndefined();
    expect(parseSlackPermalink("https://acme.slack.com/p1")).toBeUndefined();
    expect(
      parseSlackPermalink("https://acme.slack.com/archives/C1/p2"),
    ).toBeUndefined();
    expect(
      parseSlackPermalink("https://acme.slack.com/team/U0123ABC"),
    ).toBeUndefined();
  });
});

describe("findSlackPermalinks", () => {
  it("finds every distinct link in order", () => {
    const text = [
      "first https://acme.slack.com/archives/C0B/p1712345678000002",
      "then https://acme.slack.com/archives/C0A/p1712345678000001",
      "again https://acme.slack.com/archives/C0B/p1712345678000002",
    ].join("\n");
    expect(findSlackPermalinks(text).map((link) => link.channelId)).toEqual([
      "C0B",
      "C0A",
    ]);
  });
});

describe("buildSlackPermalink", () => {
  it("round-trips with the parser, adding thread_ts for a reply", () => {
    const root = buildSlackPermalink({
      workspace: "acme",
      channelId: "c0a",
      messageTs: "1712345678.000001",
    });
    expect(root).toBe("https://acme.slack.com/archives/C0A/p1712345678000001");
    const reply = buildSlackPermalink({
      workspace: "acme",
      channelId: "C0A",
      messageTs: "1712345699.000002",
      threadTs: "1712345678.000001",
    });
    expect(parseSlackPermalink(reply)).toMatchObject({
      messageTs: "1712345699.000002",
      threadTs: "1712345678.000001",
    });
    expect(
      buildSlackPermalink({
        workspace: "",
        channelId: "C0A",
        messageTs: "1.2",
      }),
    ).toBe("");
  });
});

describe("cleanSlackText / truncateText / slackTsToIso", () => {
  it("renders links and mentions readably and bounds the length", () => {
    expect(
      cleanSlackText(
        "hi <@U1|alice> see <https://x.dev|the doc> and <https://y.dev> <!subteam^S1|@team>\n\n\n\nok",
      ),
    ).toBe(
      "hi @alice see the doc (https://x.dev) and https://y.dev @team\n\nok",
    );
    expect(cleanSlackText("<@U0ABC> ping")).toBe("@U0ABC ping");
    expect(truncateText("abcdef", 4)).toBe("abc…");
    expect(truncateText("abc", 4)).toBe("abc");
    expect(cleanSlackText("x".repeat(50), 10)).toHaveLength(10);
  });

  it("converts a ts to ISO", () => {
    expect(slackTsToIso("1712345678.500000")).toBe("2024-04-05T19:34:38.500Z");
    expect(slackTsToIso("nope")).toBeUndefined();
  });
});
