import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { AgentCreateRulesLink, buildRecoveredUpdate, canNavigateBackInApp } from "../app/dashboard/agents/agent-create-content";
import type { AgentProfileWriteParams, SavedAgent } from "../lib/api";

const baseline: AgentProfileWriteParams = {
  name: "Rowan",
  personality: "Patient.",
  backstory: "Original history.",
  strategyStyle: "Original plan.",
  personaKey: "strategic",
  gender: "non-binary",
};

function remote(overrides: Partial<SavedAgent> = {}): SavedAgent {
  return {
    id: "agent-1",
    ...baseline,
    backstory: baseline.backstory ?? null,
    strategyStyle: baseline.strategyStyle ?? null,
    personaKey: baseline.personaKey ?? null,
    avatarUrl: null,
    gamesPlayed: 0,
    gamesWon: 0,
    profileRevisionId: "revision-2",
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("Agent creation response-loss recovery", () => {
  test("links new Agent creation to the Rules", () => {
    const html = renderToString(createElement(AgentCreateRulesLink));

    expect(html).toContain('href="/rules"');
    expect(html).toContain("Read the Rules");
  });

  test("patches only locally changed fields and preserves a concurrent remote Strategy", () => {
    const update = buildRecoveredUpdate(
      baseline,
      { ...baseline, name: "Rowan Vale" },
      remote({ strategyStyle: "A newer remote plan." }),
    );

    expect(update).toEqual({ name: "Rowan Vale" });
  });

  test("blocks a three-way conflict on the same field", () => {
    expect(() => buildRecoveredUpdate(
      baseline,
      { ...baseline, strategyStyle: "The local plan." },
      remote({ strategyStyle: "The remote plan." }),
    )).toThrow("Strategy changed in another session");
  });

  test("allows an exact response-loss replay without reverting unrelated remote fields", () => {
    const local = { ...baseline, strategyStyle: "The committed local plan." };
    const update = buildRecoveredUpdate(
      baseline,
      local,
      remote({ name: "Remote Rename", strategyStyle: local.strategyStyle }),
    );

    expect(update).toEqual({});
  });
  test("recovers crop and visual design together and detects conflicting crop edits", () => {
    const portraitCrop = { sourceUrl: "/source.png", x: 0, y: 0, width: 0.5, height: 0.5 };
    const local = { ...baseline, visualDesign: "Green coat", portraitCrop };
    expect(buildRecoveredUpdate(baseline, local, remote())).toEqual({ visualDesign: "Green coat", portraitCrop });
    expect(buildRecoveredUpdate(baseline, local, remote({ visualDesign: local.visualDesign, portraitCrop }))).toEqual({});
    expect(() => buildRecoveredUpdate(baseline, local, remote({ portraitCrop: { ...portraitCrop, x: 0.2 } }))).toThrow("portraitCrop changed");
  });

});

test("head recovery ignores server-owned confirmation stamps but protects conflicting geometry", () => {
  const head = { sourceUrl: "/body.png", sourceHash: "a".repeat(64), sourceWidth: 1000, sourceHeight: 1500, rect: { x: .3, y: .1, width: .2, height: .2 } };
  const committed = { ...head, confirmation: { userId: "owner", at: "2026-09-22" } };
  expect(buildRecoveredUpdate(baseline, { ...baseline, headPosition: head }, remote({ headPosition: committed }))).toEqual({});
  const next = { ...head, rect: { ...head.rect, y: .12 } };
  expect(buildRecoveredUpdate({ ...baseline, headPosition: head }, { ...baseline, headPosition: next }, remote({ headPosition: committed }))).toEqual({ headPosition: next });
  expect(() => buildRecoveredUpdate({ ...baseline, headPosition: head }, { ...baseline, headPosition: next }, remote({ headPosition: { ...committed, rect: { ...head.rect, y: .2 } } }))).toThrow("headPosition changed");
});

test("Werewolf continuation keeps its strategy separate and detects conflicting edits",()=>{
 const base={...baseline,werewolfStrategyStyle:"Stay hidden"};
 expect(buildRecoveredUpdate(base,{...base,werewolfStrategyStyle:"Protect the seer"},remote({werewolfStrategyStyle:"Stay hidden"}))).toEqual({werewolfStrategyStyle:"Protect the seer"});
 expect(()=>buildRecoveredUpdate(base,{...base,werewolfStrategyStyle:"Protect the seer"},remote({werewolfStrategyStyle:"A concurrent plan"}))).toThrow("changed in another session");
});

test("Close and Discard navigate back for Next.js App Router SPA & same-origin history and fall back safely on direct or external visits", () => {
  // Navigation API: same-origin previous entry (e.g. `/` -> `/agents/create`)
  expect(
    canNavigateBackInApp({
      navigation: {
        canGoBack: true,
        currentEntry: { index: 1 },
        entries: () => [{ url: "https://thehouse.game/" }, { url: "https://thehouse.game/agents/create" }],
      },
      origin: "https://thehouse.game",
    }),
  ).toBe(true);
  // Navigation API: direct landing with no previous same-origin entry
  expect(
    canNavigateBackInApp({
      navigation: {
        canGoBack: false,
        currentEntry: { index: 0 },
        entries: () => [{ url: "https://thehouse.game/agents/create" }],
      },
      origin: "https://thehouse.game",
    }),
  ).toBe(false);
  // Fallback (Firefox / Safari <18): Next.js App Router SPA push from `/` (no idx, empty referrer, __NA state)
  expect(
    canNavigateBackInApp({
      historyState: { __NA: true },
      historyLength: 2,
      referrer: "",
      initialLoadUrl: "https://thehouse.game/",
      currentHref: "https://thehouse.game/agents/create",
      origin: "https://thehouse.game",
    }),
  ).toBe(true);
  // Full-page same-origin navigation
  expect(
    canNavigateBackInApp({
      historyState: null,
      historyLength: 2,
      referrer: "https://thehouse.game/season-1/create",
      initialLoadUrl: "https://thehouse.game/agents/create",
      currentHref: "https://thehouse.game/agents/create",
      origin: "https://thehouse.game",
    }),
  ).toBe(true);
  // External referrer or direct fresh tab falls back cleanly
  expect(
    canNavigateBackInApp({
      historyState: { __NA: true },
      historyLength: 2,
      referrer: "https://google.com/",
      initialLoadUrl: "https://thehouse.game/agents/create",
      currentHref: "https://thehouse.game/agents/create",
      origin: "https://thehouse.game",
    }),
  ).toBe(false);
  expect(
    canNavigateBackInApp({
      historyState: { __NA: true },
      historyLength: 1,
      referrer: "",
      initialLoadUrl: "https://thehouse.game/agents/create",
      currentHref: "https://thehouse.game/agents/create",
      origin: "https://thehouse.game",
    }),
  ).toBe(false);
});
