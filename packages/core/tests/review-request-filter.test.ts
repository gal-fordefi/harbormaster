import { describe, expect, it } from "vitest";
import type { ReviewRequestHit } from "../src/contracts/reviewers.js";
import {
  DEFAULT_REVIEW_REQUEST_FILTERS,
  reviewRequestFilterSettings,
  reviewRequestSkipReason,
} from "../src/engines/review-request-filter.js";

const now = new Date("2026-06-10T12:00:00Z");

const hit = (overrides: Partial<ReviewRequestHit> = {}): ReviewRequestHit => ({
  repository: "github.com/o/r",
  number: 1,
  url: "https://github.com/o/r/pull/1",
  title: "T",
  author: "alice",
  updatedAt: "2026-06-09T12:00:00Z",
  createdAt: "2026-06-01T12:00:00Z",
  isDraft: false,
  requestedDirectly: true,
  requestedAsCodeOwner: false,
  teamSlugs: [],
  viewerHasReviewed: false,
  viewerReviewedHead: false,
  approvedByOthers: false,
  othersReviewedHead: false,
  ...overrides,
});

const skip = (
  overrides: Partial<ReviewRequestHit>,
  settings = DEFAULT_REVIEW_REQUEST_FILTERS,
) => reviewRequestSkipReason(hit(overrides), settings, now);

describe("review-request filters", () => {
  it("keeps a fresh, direct, unreviewed, ready request", () => {
    expect(skip({})).toBeUndefined();
  });

  it("skips drafts and PRs whose head the viewer reviewed (unless turned off)", () => {
    expect(skip({ isDraft: true })).toBe("draft");
    expect(skip({ viewerReviewedHead: true })).toBe("reviewed");
    // An older review does not count: a new push asks for another look.
    expect(skip({ viewerHasReviewed: true })).toBeUndefined();
    const off = {
      ...DEFAULT_REVIEW_REQUEST_FILTERS,
      skipDrafts: false,
      skipReviewed: false,
    };
    expect(skip({ isDraft: true, viewerReviewedHead: true }, off)).toBe(
      undefined,
    );
  });

  it("skips PRs idle for longer than the max age (last activity, else creation; 0 = no limit)", () => {
    expect(skip({ updatedAt: "2026-06-03T11:59:00Z" })).toBe("stale");
    expect(skip({ updatedAt: "2026-06-03T12:01:00Z" })).toBeUndefined();
    expect(
      skip({ updatedAt: undefined, createdAt: "2026-05-01T00:00:00Z" }),
    ).toBe("stale");
    expect(
      skip(
        { updatedAt: "2025-01-01T00:00:00Z" },
        { ...DEFAULT_REVIEW_REQUEST_FILTERS, maxAgeDays: 0 },
      ),
    ).toBeUndefined();
  });

  it("team asks: kept by default unless another human already approved or reviewed the head", () => {
    const team = { requestedDirectly: false, teamSlugs: ["web"] };
    expect(skip(team)).toBeUndefined();
    expect(skip({ ...team, approvedByOthers: true })).toBe(
      "team-already-reviewed",
    );
    expect(skip({ ...team, othersReviewedHead: true })).toBe(
      "team-already-reviewed",
    );
    expect(
      skip(team, { ...DEFAULT_REVIEW_REQUEST_FILTERS, skipTeamOnly: true }),
    ).toBe("team-only");
    // A direct ask is never a team ask, however others reviewed.
    expect(
      skip(
        { approvedByOthers: true },
        { ...DEFAULT_REVIEW_REQUEST_FILTERS, skipTeamOnly: true },
      ),
    ).toBeUndefined();
  });

  it("reads the settings, defaulting absent or mistyped values", () => {
    expect(reviewRequestFilterSettings({})).toEqual(
      DEFAULT_REVIEW_REQUEST_FILTERS,
    );
    expect(
      reviewRequestFilterSettings({
        reviewRequestsSkipDrafts: false,
        reviewRequestsSkipReviewed: "no",
        reviewRequestsSkipTeamOnly: true,
        reviewRequestsSkipTeamWhenReviewed: false,
        reviewRequestsMaxAgeDays: 0,
      }),
    ).toEqual({
      skipDrafts: false,
      skipReviewed: DEFAULT_REVIEW_REQUEST_FILTERS.skipReviewed,
      skipTeamOnly: true,
      skipTeamWhenOthersReviewed: false,
      maxAgeDays: 0,
    });
    expect(
      reviewRequestFilterSettings({ reviewRequestsMaxAgeDays: -3 }).maxAgeDays,
    ).toBe(DEFAULT_REVIEW_REQUEST_FILTERS.maxAgeDays);
  });
});
