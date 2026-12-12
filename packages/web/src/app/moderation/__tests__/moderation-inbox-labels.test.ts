import { describe, expect, test } from "bun:test";
import { decisionButtonLabel, outcomeSummary } from "../moderation-inbox";

describe("moderation inbox older-revision decision labels and previews", () => {
  test("labels actions accurately when a newer revision is already live", () => {
    expect(decisionButtonLabel({ disposition: "allowed", held: true, status: "pending", cycle: 1 }, "accept", true, true)).toBe("Allow (keep newer live)");
    expect(decisionButtonLabel({ disposition: "allowed", held: true, status: "pending", cycle: 1 }, "reject", true, true)).toBe("Block older revision");
    expect(decisionButtonLabel({ disposition: "allowed", held: true, status: "pending", cycle: 1 }, "reject", true, false)).toBe("Remove revision");
    expect(decisionButtonLabel({ disposition: "allowed", held: true, status: "pending", cycle: 2 }, "reject", true, false)).toBe("Remove revision");
    expect(decisionButtonLabel({ disposition: "allowed", held: false, status: "pending", cycle: 2 }, "accept", true, false)).toBe("Allow (keep newer live)");
    expect(decisionButtonLabel({ disposition: "allowed", held: false, status: "pending", cycle: 2 }, "reject", true, false)).toBe("Remove revision");
    expect(decisionButtonLabel({ disposition: "rejected", held: false, status: "pending", cycle: 2 }, "reject", true, false)).toBe("Allow (keep newer live)");
  });

  test("preserves latest-revision action labels when no newer revision is live", () => {
    expect(decisionButtonLabel({ disposition: "allowed", held: true, status: "pending", cycle: 1 }, "accept", false)).toBe("Approve & publish");
    expect(decisionButtonLabel({ disposition: "allowed", held: true, status: "pending", cycle: 1 }, "reject", false)).toBe("Remove revision");
    expect(decisionButtonLabel({ disposition: "allowed", held: false, status: "pending", cycle: 1 }, "accept", false)).toBe("Keep live (Approve)");
    expect(decisionButtonLabel({ disposition: "rejected", held: false, status: "pending", cycle: 2 }, "accept", false)).toBe("Keep removed");
    expect(decisionButtonLabel({ disposition: "rejected", held: false, status: "pending", cycle: 2 }, "reject", false)).toBe("Restore to live");
  });

  test("describes preview impact accurately for older vs latest revisions", () => {
    // Rejecting an older never-published revision while Rev 2 stays live
    expect(outcomeSummary(
      {
        beforeDisposition: "allowed",
        afterDisposition: "rejected",
        beforeRevisionId: "rev-2",
        afterRevisionId: "rev-2",
        unavailable: false,
        heldRevisionCount: 0,
      },
      { revisionId: "rev-1", reviewHeld: true, newerRevisionIsLive: true },
    )).toEqual({
      headline: "This older revision will be BLOCKED.",
      detail: "The newer live revision will stay live for future games.",
      tone: "red",
    });

    // Rejecting a previously published ancestor (R1) that rolls R2 back to R0 must NOT claim the newer live revision stays live
    expect(outcomeSummary(
      {
        beforeDisposition: "allowed",
        afterDisposition: "rejected",
        beforeRevisionId: "rev-2",
        afterRevisionId: "rev-0",
        unavailable: false,
        heldRevisionCount: 1,
      },
      { revisionId: "rev-1", reviewHeld: false, newerRevisionIsLive: true },
    )).toEqual({
      headline: "This revision will be REMOVED.",
      detail: "A permitted revision will be available for future games. 1 dependent revision will be held for review.",
      tone: "red",
    });

    // Allowing an older revision while Rev 2 stays live
    expect(outcomeSummary(
      {
        beforeDisposition: "allowed",
        afterDisposition: "allowed",
        beforeRevisionId: "rev-2",
        afterRevisionId: "rev-2",
        unavailable: false,
        heldRevisionCount: 0,
      },
      { revisionId: "rev-1", reviewHeld: true, newerRevisionIsLive: true },
    )).toEqual({
      headline: "This older revision will be marked ALLOWED without replacing the newer live revision.",
      detail: "The newer live revision will stay live for future games.",
      tone: "emerald",
    });

    // Rejecting the latest held edit on top of an older live Rev 1 does NOT say "newer live revision"
    expect(outcomeSummary(
      {
        beforeDisposition: "allowed",
        afterDisposition: "rejected",
        beforeRevisionId: "rev-1",
        afterRevisionId: "rev-1",
        unavailable: false,
        heldRevisionCount: 0,
      },
      { revisionId: "rev-2", reviewHeld: true, newerRevisionIsLive: false },
    )).toEqual({
      headline: "This revision will be REMOVED.",
      detail: "A permitted revision will be available for future games.",
      tone: "red",
    });

    // Approving the latest held edit publishes it live
    expect(outcomeSummary(
      {
        beforeDisposition: "allowed",
        afterDisposition: "allowed",
        beforeRevisionId: "rev-1",
        afterRevisionId: "rev-2",
        unavailable: false,
        heldRevisionCount: 0,
      },
      { revisionId: "rev-2", reviewHeld: true, newerRevisionIsLive: false },
    )).toEqual({
      headline: "This revision will be APPROVED and PUBLISHED live.",
      detail: "A permitted revision will be available for future games.",
      tone: "emerald",
    });
  });
});
