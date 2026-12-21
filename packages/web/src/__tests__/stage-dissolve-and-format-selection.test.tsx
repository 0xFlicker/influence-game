import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { eliminationHandoffOpacity, isEliminationToFarewellHandoff, isEmpowerToFormatHandoff, isFarewellToEliminationHandoff, shouldCrossDissolveInfluence, shouldCrossDissolveWerewolf, stageDissolveProgress, STAGE_DISSOLVE_MS } from "../components/watch/stage-dissolve";
import { FormatPresentation } from "../app/games/[slug]/components/format-presentation";
import { VisualPresentationFrame, type VisualPresentationBeat } from "../app/games/[slug]/components/visual-presentation";
import { visualWatchPresentation } from "../app/games/[slug]/components/visual-watch-model";
import { createFormatKernelViewerScenario } from "@influence/engine/fixtures/format-kernel-viewer";
import type { GameWatchReplayFrame, TranscriptEntry } from "../lib/api";

describe("Stage cross-dissolves and unified Empowered format selection", () => {
  it("computes smooth sampled cross-dissolve progress and snaps on reduced motion or paused seek at 0", () => {
    expect(stageDissolveProgress(0, false, false)).toBe(0);
    expect(stageDissolveProgress(STAGE_DISSOLVE_MS / 2, false, false)).toBeCloseTo(0.5, 4);
    expect(stageDissolveProgress(STAGE_DISSOLVE_MS, false, false)).toBe(1);
    expect(stageDissolveProgress(0, true, false)).toBe(1);
    expect(stageDissolveProgress(100, false, true)).toBe(1);
  });

  it("cross-dissolves across phases, Mingle rooms, and Introductions while staying continuous within the same room or format selection", () => {
    const p1 = { id: "p1", name: "Lyra", persona: "", fullBodyReferenceUrl: "/a.webp" };
    const p2 = { id: "p2", name: "Rex", persona: "", fullBodyReferenceUrl: "/b.webp" };
    const intro1: VisualPresentationBeat = { kind: "portrait", purpose: "Introduction", player: p1, speech: { id: "1", playerId: "p1", speaker: "Lyra", text: "Hello." } };
    const intro2: VisualPresentationBeat = { kind: "portrait", purpose: "Introduction", player: p2, speech: { id: "2", playerId: "p2", speaker: "Rex", text: "Hi." } };
    const room1a: VisualPresentationBeat = { kind: "portrait-room", roomNumber: 1, participants: [p1, p2], speech: { id: "3", playerId: "p1", speaker: "Lyra", text: "Room 1." } };
    const room1b: VisualPresentationBeat = { kind: "portrait-room", roomNumber: 1, participants: [p1, p2], speech: { id: "4", playerId: "p2", speaker: "Rex", text: "Reply." } };
    const room2: VisualPresentationBeat = { kind: "portrait-room", roomNumber: 2, participants: [p1, p2], speech: { id: "5", playerId: "p2", speaker: "Rex", text: "Room 2." } };

    // Introductions cross-dissolve between players
    expect(shouldCrossDissolveInfluence(intro1, intro2)).toBe(true);
    // Intro -> Lobby / Mingle phase change cross-dissolves
    expect(shouldCrossDissolveInfluence(intro2, room1a)).toBe(true);
    // Same Mingle room stays continuous (camera pans instead of dissolving)
    expect(shouldCrossDissolveInfluence(room1a, room1b)).toBe(false);
    // Mingle Room 1 -> Mingle Room 2 cross-dissolves
    expect(shouldCrossDissolveInfluence(room1b, room2)).toBe(true);
  });

  it("keeps all 3 Empowered format selection beats on one unified full-size stage without cross-dissolving or a tiny avatar bar", () => {
    const fixture = createFormatKernelViewerScenario("safety_bounce_tie");
    const players = fixture.roster.map((player) => ({
      ...player,
      persona: "",
      status: "alive" as const,
      shielded: false,
      avatarUrl: "/avatars/personas/strategic.png",
    }));
    const fullBodies = Object.fromEntries(players.map((p) => [p.id, "/avatars/personas/full-body-v1/strategic.webp"]));
    const frames: GameWatchReplayFrame[] = fixture.decisions.map((event) => ({
      schemaVersion: 3,
      gameId: "g",
      slug: "g",
      sequence: event.sequence,
      eventType: event.type,
      timestamp: Date.parse(event.timestamp),
      round: event.round,
      phase: event.phase ?? "INIT",
      players,
      viewerDecisionEvent: event,
      counts: { totalPlayers: players.length, alivePlayers: players.length, eliminatedPlayers: 0, unknownPlayers: 0 },
    }));
    const menuEvent = fixture.decisions.find((d) => d.type === "format.menu_offered");
    const selectedEvent = fixture.decisions.find((d) => d.type === "format.selected");
    expect(menuEvent).toBeDefined();
    expect(selectedEvent).toBeDefined();
    if (!menuEvent || menuEvent.type !== "format.menu_offered" || !selectedEvent || selectedEvent.type !== "format.selected") {
      throw new Error("Missing format selection fixture events");
    }

    // Beat 2: format-pick decision speech resolves formatOffer from canonical frames
    const pickMessage: TranscriptEntry = {
      id: 901,
      gameId: "g",
      entrySequence: 901,
      round: menuEvent.round,
      phase: "FORMAT_PICK",
      scope: "public",
      fromPlayerId: menuEvent.payload.empoweredId,
      fromPlayerName: players.find((p) => p.id === menuEvent.payload.empoweredId)!.name,
      speakerPlayerId: menuEvent.payload.empoweredId,
      toPlayerIds: [],
      text: "I'm choosing Safety Bounce for a clean vote.",
      timestamp: Date.parse(menuEvent.timestamp),
      firstDurableEventSequence: selectedEvent.sequence,
      decisionSpeech: { action: "format-pick", actorId: menuEvent.payload.empoweredId },
    };
    const pickVisual = visualWatchPresentation(
      { enabled: false, status: null, portraits: {}, fullBodies, scenes: [] },
      null,
      pickMessage,
      players,
      [],
      frames,
    );
    expect(pickVisual.beat?.kind).toBe("portrait");
    if (pickVisual.beat?.kind !== "portrait") throw new Error("Expected portrait beat");
    expect(pickVisual.beat.formatOffer).toEqual([...menuEvent.payload.offeredFormatIds]);

    // Beat 1 (menu) -> Beat 2 (pick speech) -> Beat 3 (selected choice) stay continuous (no dissolve)
    const beforeMenu = {
      round: menuEvent.round,
      phase: "FORMAT_MENU" as const,
      canonicalSequence: menuEvent.sequence - 1,
      empoweredId: menuEvent.payload.empoweredId,
      empoweredTally: null,
      eliminatedId: null,
      activeFormatId: null,
      offeredFormatIds: null,
      revealedBallots: [],
      safetyBounce: null,
      twoNames: null,
      resolution: null,
    };
    const offeredPair: [typeof menuEvent.payload.offeredFormatIds[0], typeof menuEvent.payload.offeredFormatIds[1]] = [
      menuEvent.payload.offeredFormatIds[0],
      menuEvent.payload.offeredFormatIds[1],
    ];
    const afterMenu = {
      ...beforeMenu,
      canonicalSequence: menuEvent.sequence,
      offeredFormatIds: offeredPair,
    };
    const menuBeat: VisualPresentationBeat = {
      kind: "house-result",
      text: "The Empowered player must choose the round format.",
      result: {
        kind: "format-result",
        roster: players.map((p) => ({ ...p, fullBodyReferenceUrl: fullBodies[p.id] })),
        cue: {
          source: "format",
          key: "menu",
          round: menuEvent.round,
          phase: "FORMAT_MENU",
          canonicalSequence: menuEvent.sequence,
          baseDurationMs: 3000,
          before: beforeMenu,
          after: afterMenu,
          kind: "format_menu",
          empoweredId: menuEvent.payload.empoweredId,
          offeredFormatIds: offeredPair,
          resultsPresentation: true,
          compactEmpower: true,
        },
      },
    };
    const selectedBeat: Extract<VisualPresentationBeat, { kind: "format-result" }> = {
      kind: "format-result",
      roster: players.map((p) => ({ ...p, fullBodyReferenceUrl: fullBodies[p.id] })),
      cue: {
        source: "format",
        key: "selected",
        round: selectedEvent.round,
        phase: "FORMAT_PICK",
        canonicalSequence: selectedEvent.sequence,
        baseDurationMs: 1800,
        before: afterMenu,
        after: { ...afterMenu, canonicalSequence: selectedEvent.sequence, activeFormatId: selectedEvent.payload.formatId },
        kind: "format_selected",
        stage: "choice_legible",
        empoweredId: selectedEvent.payload.empoweredId,
        formatId: selectedEvent.payload.formatId,
        resultsPresentation: true,
        compactEmpower: true,
      },
    };

    expect(shouldCrossDissolveInfluence(menuBeat, pickVisual.beat)).toBe(false);
    expect(shouldCrossDissolveInfluence(pickVisual.beat, selectedBeat)).toBe(false);

    // Empowered tally -> Format Menu for the SAME player uses smooth single-character glide (not cross-dissolve)
    const tallyBeat: VisualPresentationBeat = {
      kind: "house-result",
      text: "Empowered tally resolved.",
      result: {
        kind: "format-result",
        roster: players.map((p) => ({ ...p, fullBodyReferenceUrl: fullBodies[p.id] })),
        cue: {
          source: "format",
          key: "tally",
          round: menuEvent.round,
          phase: "VOTE",
          canonicalSequence: menuEvent.sequence - 1,
          baseDurationMs: 6000,
          before: beforeMenu,
          after: beforeMenu,
          kind: "empowered_tally",
          empoweredId: menuEvent.payload.empoweredId,
          counts: { [menuEvent.payload.empoweredId]: 4 },
          receipts: [],
          resultsPresentation: true,
          compactEmpower: true,
        },
      },
    };
    expect(isEmpowerToFormatHandoff(tallyBeat, menuBeat)).toBe(true);
    expect(shouldCrossDissolveInfluence(tallyBeat, menuBeat)).toBe(false);
    const handoffHtml = renderToString(
      <VisualPresentationFrame beat={menuBeat} previousBeat={tallyBeat} rooms={[]} elapsedMs={225} />,
    );
    expect(handoffHtml).toContain('data-format-handoff="empower-to-menu"');
    expect(handoffHtml).toContain("data-stage-dissolve-outgoing");
    expect(handoffHtml).toContain('visibility:hidden');

    // Verify all 3 beats render the unified full-size FormatMenuStage (never the tiny avatar ResultStage bar)
    // and retain the inline HouseMessage even when House voice audio sets hideHouseNarration=true.
    const menuHtml = renderToString(<VisualPresentationFrame beat={menuBeat} rooms={[]} elapsedMs={600} reducedMotion hideHouseNarration />);
    const speechHtml = renderToString(<VisualPresentationFrame beat={pickVisual.beat} rooms={[]} elapsedMs={1200} reducedMotion />);
    const selectedHouseBeat: VisualPresentationBeat = {
      kind: "house-result",
      text: "Safety Bounce is locked in for this round.",
      result: selectedBeat,
    };
    const selectedWithAudioHtml = renderToString(
      <VisualPresentationFrame beat={selectedHouseBeat} rooms={[]} elapsedMs={600} reducedMotion hideHouseNarration />,
    );
    const selectedHtml = renderToString(
      <FormatPresentation
        cue={selectedBeat.cue}
        roster={selectedBeat.roster}
        currentStateEntry={false}
      />,
    );

    expect(menuHtml).toContain("data-format-menu-stage");
    expect(menuHtml).toContain("data-house-message");
    expect(menuHtml).not.toContain("data-house-result");
    expect(selectedWithAudioHtml).toContain("data-format-menu-stage");
    expect(selectedWithAudioHtml).toContain("data-house-message");
    expect(selectedWithAudioHtml).toContain("Safety Bounce is locked in for this round.");
    expect(speechHtml).toContain("data-format-menu-stage");
    expect(speechHtml).toContain("data-speech-bubble");
    expect(speechHtml).toContain("Format choice");
    expect(selectedHtml).toContain("data-format-menu-stage");
    expect(selectedHtml).toContain('data-card-state="selected"');
    expect(selectedHtml).toContain('data-card-state="unselected"');
    expect(selectedHtml).not.toContain('aria-label="Result players"');
  });

  it("renders outgoing + incoming layers mid-dissolve without resurrecting outgoing speech bubbles", () => {
    const p1 = { id: "p1", name: "Lyra", persona: "", fullBodyReferenceUrl: "/a.webp" };
    const p2 = { id: "p2", name: "Rex", persona: "", fullBodyReferenceUrl: "/b.webp" };
    const intro1: VisualPresentationBeat = { kind: "portrait", purpose: "Introduction", player: p1, speech: { id: "1", playerId: "p1", speaker: "Lyra", text: "LYRA_PRIOR_INTRO_MUST_NOT_REAPPEAR" } };
    const intro2: VisualPresentationBeat = { kind: "portrait", purpose: "Introduction", player: p2, speech: { id: "2", playerId: "p2", speaker: "Rex", text: "REX_NEXT_INTRO" } };

    const midHtml = renderToString(
      <VisualPresentationFrame beat={intro2} previousBeat={intro1} rooms={[]} elapsedMs={225} />,
    );
    expect(midHtml).toContain("data-stage-dissolve");
    expect(midHtml).toContain("data-stage-dissolve-outgoing");
    expect(midHtml).toContain("data-stage-dissolve-incoming");
    // Outgoing layer must establish its own z-0 stacking context so high-z children (e.g. z-20 HouseMessage)
    // can never paint above the z-10 incoming stage during a cross-dissolve.
    expect(midHtml).toMatch(/data-stage-dissolve-outgoing[^>]*class="[^"]*z-0[^"]*isolate/);
    expect(midHtml).toMatch(/data-stage-dissolve-incoming[^>]*class="[^"]*z-10[^"]*isolate/);
    // Outgoing portrait stays settled underneath while outgoing speech stays gone (never resurrects).
    expect(midHtml).toContain('alt="Lyra"');
    expect(midHtml).toContain('alt="Rex"');
    expect(midHtml).not.toContain("LYRA_PRIOR_INTRO_MUST_NOT_REAPPEAR");
    expect(midHtml).not.toContain("data-speech-bubble");

    // Same guarantee when dissolving between Mingle rooms.
    const room1: VisualPresentationBeat = { kind: "portrait-room", roomNumber: 1, participants: [p1, p2], speech: { id: "3", playerId: "p1", speaker: "Lyra", text: "ROOM1_EXITED_SPEECH" } };
    const room2: VisualPresentationBeat = { kind: "portrait-room", roomNumber: 2, participants: [p1, p2], speech: { id: "4", playerId: "p2", speaker: "Rex", text: "ROOM2_NEXT_SPEECH" } };
    const roomDissolveHtml = renderToString(
      <VisualPresentationFrame beat={room2} previousBeat={room1} rooms={[]} elapsedMs={225} />,
    );
    expect(roomDissolveHtml).toContain("data-stage-dissolve-outgoing");
    expect(roomDissolveHtml).not.toContain("ROOM1_EXITED_SPEECH");

    const settledHtml = renderToString(
      <VisualPresentationFrame beat={intro2} previousBeat={intro1} rooms={[]} elapsedMs={STAGE_DISSOLVE_MS} />,
    );
    expect(settledHtml).not.toContain("data-stage-dissolve-outgoing");
    expect(settledHtml).not.toContain("data-stage-dissolve=");
  });

  it("handles undefined Werewolf cues cleanly", () => {
    expect(shouldCrossDissolveWerewolf(null, null)).toBe(false);
  });

  it("keeps the exiting player full-body and steady across Exit announcement -> Farewell -> grayed-out post-farewell House results", () => {
    const p1 = { id: "p1", name: "Lyra", persona: "", avatarUrl: "/a.png", fullBodyReferenceUrl: "/a.webp" };
    const p2 = { id: "p2", name: "Rex", persona: "", avatarUrl: "/b.png", fullBodyReferenceUrl: "/b.webp" };
    const exitBeat: VisualPresentationBeat = {
      kind: "elimination-result",
      player: p1,
      counts: [{ name: "Lyra", votes: 3 }, { name: "Rex", votes: 1 }],
    };
    const farewellBeat: VisualPresentationBeat = {
      kind: "portrait",
      purpose: "Farewell",
      player: p1,
      speech: { id: "farewell-1", playerId: "p1", speaker: "Lyra", text: "Play smart, everyone." },
    };
    const postFarewellHouseBeat: VisualPresentationBeat = {
      kind: "house-result",
      result: exitBeat,
      text: "Lyra leaves the House with three votes against her.",
    };
    const otherFarewell: VisualPresentationBeat = {
      kind: "portrait",
      purpose: "Farewell",
      player: p2,
      speech: { id: "farewell-2", playerId: "p2", speaker: "Rex", text: "Goodbye." },
    };

    expect(isEliminationToFarewellHandoff(exitBeat, farewellBeat)).toBe(true);
    expect(isFarewellToEliminationHandoff(farewellBeat, postFarewellHouseBeat)).toBe(true);
    expect(isEliminationToFarewellHandoff(exitBeat, otherFarewell)).toBe(false);
    expect(shouldCrossDissolveInfluence(exitBeat, farewellBeat)).toBe(false);
    expect(shouldCrossDissolveInfluence(farewellBeat, postFarewellHouseBeat)).toBe(false);
    expect(shouldCrossDissolveInfluence(exitBeat, otherFarewell)).toBe(true);

    // Fade-away helper: smoothly 1 -> 0 over 450ms before speech; fades out on early zoom-in during standalone thinking and never returns on zoom-out.
    expect(eliminationHandoffOpacity(0, false, false, null)).toBe(1);
    expect(eliminationHandoffOpacity(STAGE_DISSOLVE_MS / 2, false, false, null)).toBeCloseTo(0.5, 4);
    expect(eliminationHandoffOpacity(STAGE_DISSOLVE_MS, false, false, null)).toBe(0);
    expect(eliminationHandoffOpacity(0, false, true, null)).toBe(0);
    expect(eliminationHandoffOpacity(650, false, false, { focus: 0, elapsedMs: 0, opacity: 0 }, true)).toBe(1);
    expect(eliminationHandoffOpacity(650, false, false, { focus: 0.5, elapsedMs: 0, opacity: 0 }, true)).toBe(0);
    expect(eliminationHandoffOpacity(650, false, false, { focus: 0.1, elapsedMs: 2000, opacity: 0 }, true)).toBe(0);

    // Beat 1: full-color full-body with bottom results card and no small top avatar bar
    const exitHtml = renderToString(<VisualPresentationFrame beat={exitBeat} rooms={[]} elapsedMs={500} fullscreen controlsInset={0} />);
    expect(exitHtml).toContain('data-elimination-stage="true"');
    expect(exitHtml).toContain('data-elimination-exited="false"');
    expect(exitHtml).toContain('data-solo-image="full-body"');
    expect(exitHtml).toContain('data-elimination-overlay="true"');
    expect(exitHtml).not.toContain('aria-label="Result players"');
    expect(exitHtml).not.toContain("grayscale(");

    // Beat 2 (Farewell start): outgoing results card fades out over the player's feet without cross-dissolving the player
    const handoffHtml = renderToString(
      <VisualPresentationFrame beat={farewellBeat} previousBeat={exitBeat} rooms={[]} elapsedMs={100} fullscreen controlsInset={0} />,
    );
    expect(handoffHtml).toContain('data-elimination-overlay="true"');
    expect(handoffHtml).toContain("Lyra leaves the game");
    expect(handoffHtml).not.toContain("data-stage-dissolve-outgoing");

    // Beat 3 (Post-farewell House results): grayed-out full-body with bottom results + House card
    const postHtml = renderToString(
      <VisualPresentationFrame beat={postFarewellHouseBeat} previousBeat={farewellBeat} rooms={[]} elapsedMs={600} fullscreen controlsInset={0} />,
    );
    expect(postHtml).toContain('data-elimination-stage="true"');
    expect(postHtml).toContain('data-elimination-exited="true"');
    expect(postHtml).toContain("grayscale(1)");
    expect(postHtml).toContain('data-house-message="true"');
    expect(postHtml).not.toContain('aria-label="Result players"');
  });
});
