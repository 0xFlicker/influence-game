import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Phase } from "@influence/engine";
import { buildInfluenceProductionSources } from "@influence/engine/production-moments/influence-source";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import type { GamePlayer, GameWatchReplayFrame, TranscriptEntry } from "../api";
import { buildExportCues } from "./cues";
import { bindInfluenceProductionPresentation } from "./production-presentation";
import { compilePresentation, thinkingPicture } from "./presentation";
import { exportContinuedActor } from "./room-continuity";
import { parseTimingProfile } from "./timing";
import type { ReplaySource } from "./source";
import { VisualPresentationFrame, hasInlineHouseMessage, type VisualPresentationBeat } from "../../app/games/[slug]/components/visual-presentation";
import { diaryContestantOpacity, layoutCenteredDiaryStage } from "../../app/games/[slug]/components/diary-room-stage";
import { soloPresentationDurationMs } from "../../app/games/[slug]/components/solo-presentation-timing";
import { SampledStageProvider } from "../../components/watch/sampled-stage";
import { INFLUENCE_ROOMS } from "../../app/games/[slug]/components/influence-rooms";

const players: GamePlayer[] = [
  {
    id: "p1",
    name: "Atlas",
    persona: "strategic",
    personaKey: "strategic",
    status: "alive",
    shielded: false,
    avatarUrl: "/avatars/personas/strategic.png",
  },
  {
    id: "p2",
    name: "Lyra",
    persona: "observer",
    personaKey: "observer",
    status: "alive",
    shielded: false,
    avatarUrl: "/avatars/personas/observer.png",
  },
];

const frames: GameWatchReplayFrame[] = [
  {
    schemaVersion: 3,
    gameId: "diary-game",
    slug: "diary-game",
    sequence: 1,
    eventType: "game.phase_entered",
    timestamp: 1000,
    round: 1,
    phase: "FORMAT_RESOLVE",
    players,
    counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 },
  },
];

function makeDiarySource(withVisualChair: boolean): Extract<ReplaySource, { kind: "influence" }> {
  const messages: TranscriptEntry[] = [
    // Unselected raw diary rows must never enter playback/Studio/export
    {
      id: 10,
      gameId: "diary-game",
      round: 1,
      phase: "DIARY_ROOM",
      scope: "diary",
      fromPlayerId: "House -> Lyra",
      fromPlayerName: null,
      speakerPlayerId: null,
      toPlayerIds: ["p2"],
      text: "UNSELECTED QUESTION",
      timestamp: 1100,
    },
    {
      id: 11,
      gameId: "diary-game",
      round: 1,
      phase: "DIARY_ROOM",
      scope: "diary",
      fromPlayerId: "p2",
      fromPlayerName: "Lyra",
      speakerPlayerId: "p2",
      toPlayerIds: null,
      text: "UNSELECTED ANSWER",
      timestamp: 1110,
    },
    // Curated Diary Room highlight Q + A
    {
      id: 20,
      entrySequence: 1,
      firstDurableEventSequence: 1,
      gameId: "diary-game",
      round: 1,
      phase: "DIARY_ROOM",
      scope: "system",
      dialogueKind: "system_announcement",
      fromPlayerId: null,
      fromPlayerName: null,
      speakerPlayerId: null,
      toPlayerIds: null,
      text: "Atlas, you told Lyra she was safe — were you lying?",
      timestamp: 1200,
      diaryHighlight: {
        highlightId: "diary:1:FORMAT_RESOLVE:p1:1",
        role: "question",
        playerId: "p1",
        precedingPhase: Phase.FORMAT_RESOLVE,
        exchangeIndex: 1,
      },
    },
    {
      id: 21,
      entrySequence: 2,
      firstDurableEventSequence: 1,
      gameId: "diary-game",
      round: 1,
      phase: "DIARY_ROOM",
      scope: "system",
      dialogueKind: "system_announcement",
      fromPlayerId: "p1",
      fromPlayerName: "Atlas",
      speakerPlayerId: "p1",
      toPlayerIds: null,
      text: "Completely. Lyra is my shield until final four.",
      thinking: "I need to keep Lyra calm while I lock in the votes.",
      timestamp: 1210,
      diaryHighlight: {
        highlightId: "diary:1:FORMAT_RESOLVE:p1:1",
        role: "answer",
        playerId: "p1",
        precedingPhase: Phase.FORMAT_RESOLVE,
        exchangeIndex: 1,
      },
    },
  ];

  const visualScene = {
    id: "diary-chair-p1",
    roomId: "diary" as const,
    version: 1,
    afterDialogueSequence: 0,
    imageUrl: "/visual/influence/rooms-v1/diary.jpg",
    participantIds: ["p1"],
    anchors: [
      {
        playerId: "p1",
        label: 1,
        head: { x: 0.42, y: 0.22, width: 0.16, height: 0.2 },
        confidence: "clear" as const,
      },
    ],
  };

  return {
    kind: "influence",
    projectionVersion: 10,
    game: {
      id: "diary-game",
      slug: "diary-game",
      status: "completed",
      gameKernel: "format",
      players,
    },
    messages,
    frames,
    thoughts: {},
    visual: {
      enabled: withVisualChair,
      status: null,
      portraits: { p1: "/avatars/personas/strategic.png", p2: "/avatars/personas/observer.png" },
      fullBodies: { p1: "/avatars/personas/strategic.png", p2: "/avatars/personas/observer.png" },
      fullBodyHeads: { p1: { x: 0.38, y: 0.08, width: 0.24, height: 0.22 } },
      bindings: withVisualChair ? { "1": "diary-chair-p1", "2": "diary-chair-p1" } : {},
      scenes: withVisualChair ? [visualScene] : [],
    },
  };
}

describe("Diary Room producer beat presentation parity", () => {
  for (const mode of ["standard", "visual"] as const) {
    it(`binds full Q→A sequence, isolated Q/A cuts, and isolated thought cut in ${mode} mode`, async () => {
      const source = makeDiarySource(mode === "visual");
      const sources = buildInfluenceProductionSources({
        gameId: source.game.id,
        gameKernel: "format",
        transcripts: source.messages,
        frames: source.frames,
      });
      const catalog = assembleProductionCatalog({
        gameId: source.game.id,
        gameKind: "influence",
        audience: "public",
        sources,
      });
      const moments = await bindInfluenceProductionPresentation({ source, catalog, thoughts: [] });

      // Never includes unselected raw diary entries
      const serialized = JSON.stringify(moments);
      expect(serialized).not.toContain("UNSELECTED QUESTION");
      expect(serialized).not.toContain("UNSELECTED ANSWER");

      const diaryMoments = moments.filter((m) =>
        m.segments.some((s) =>
          (s.picture.kind === "influence" && s.picture.beat?.kind === "diary-highlight")
          || s.picture.kind === "thinking",
        ),
      );
      // Question, Thinking(Answer), Answer
      expect(diaryMoments).toHaveLength(3);

      const [questionMoment, thoughtMoment, answerMoment] = diaryMoments;
      const qCue = questionMoment!.segments[0]!;
      const tCue = thoughtMoment!.segments[0]!;
      const aCue = answerMoment!.segments[0]!;

      expect(qCue.speech).toMatchObject({ speakerId: null, speaker: "The House", text: "Atlas, you told Lyra she was safe — were you lying?" });
      expect(aCue.speech).toMatchObject({ speakerId: "p1", speaker: "Atlas", text: "Completely. Lyra is my shield until final four." });
      expect(tCue.picture.kind).toBe("thinking");
      if (tCue.picture.kind === "thinking") {
        expect(tCue.picture.backgroundUrl).toBe(INFLUENCE_ROOMS.diary);
        expect(Boolean(tCue.picture.scene)).toBe(mode === "visual");
      }

      // Continuous actor across Q → A (no character fade flicker)
      expect(exportContinuedActor(aCue, qCue)).toBe("p1");

      // Isolated Question-only cut renders House logo + offscreen caret, zero leaked answer
      expect(qCue.picture.kind).toBe("influence");
      if (qCue.picture.kind === "influence" && qCue.picture.beat?.kind === "diary-highlight") {
        expect(hasInlineHouseMessage(qCue.picture.beat)).toBe(true);
        const qHtml = renderToStaticMarkup(
          <SampledStageProvider
            value={{
              images: {
                "/visual/influence/rooms-v1/diary.jpg": { width: 1344, height: 756 },
                "/avatars/personas/strategic.png": { width: 512, height: 768 },
              },
              previousScene: null,
              firstInScene: true,
              previousSpeaker: null,
              continuedActorId: null,
            }}
          >
            <VisualPresentationFrame
              beat={qCue.picture.beat}
              rooms={[]}
              elapsedMs={1500}
              houseLogoUrl="/logo.png"
              fullscreen
            />
          </SampledStageProvider>,
        );
        expect(qHtml).toContain("data-diary-house-question");
        expect(qHtml).toContain("data-diary-house-logo");
        expect(qHtml).toContain("data-offscreen-caret");
        expect(qHtml).toContain("The House");
        expect(qHtml).not.toContain("overflow-auto");
        expect(qHtml).not.toContain("overflow-scroll");
        if (mode === "standard") {
          expect(qHtml).toContain(INFLUENCE_ROOMS.diary);
          expect(qHtml).toContain('data-diary-room-stage="standard-question"');
        } else {
          expect(qHtml).toContain('data-diary-room-stage="visual-question"');
        }
      }

      // Isolated Answer-only cut renders player with head-attached caret, zero leaked question
      expect(aCue.picture.kind).toBe("influence");
      if (aCue.picture.kind === "influence" && aCue.picture.beat?.kind === "diary-highlight") {
        expect(hasInlineHouseMessage(aCue.picture.beat)).toBe(false);
        const aHtml = renderToStaticMarkup(
          <VisualPresentationFrame
            beat={aCue.picture.beat}
            rooms={[]}
            elapsedMs={1500}
            houseLogoUrl="/logo.png"
            fullscreen
          />,
        );
        expect(aHtml).not.toContain("data-diary-house-question");
        expect(aHtml).not.toContain("were you lying");
        expect(aHtml).not.toContain("overflow-auto");
        expect(aHtml).not.toContain("overflow-scroll");
        if (mode === "standard") {
          expect(aHtml).toContain(INFLUENCE_ROOMS.diary);
          expect(aHtml).toContain('data-diary-room-stage="standard-answer"');
        } else {
          expect(aHtml).toContain('data-diary-room-stage="visual-answer"');
        }
      }

      // Thinking extraction preserves diary background, centered standard framing, and visual chair scene without answer text
      const thoughtPic = thinkingPicture(aCue, "p1");
      expect(thoughtPic.backgroundUrl).toBe(INFLUENCE_ROOMS.diary);
      expect(Boolean(thoughtPic.scene)).toBe(mode === "visual");
      expect(Boolean(thoughtPic.diaryFraming)).toBe(mode === "standard");

      // Compile isolated cuts cleanly
      const profile = parseTimingProfile({});
      const qOnly = compilePresentation({ source: moments, selectedIds: [questionMoment!.id], profile, fps: 30, assets: {}, music: false });
      const aOnly = compilePresentation({ source: moments, selectedIds: [answerMoment!.id], profile, fps: 30, assets: {}, music: false });
      const tOnly = compilePresentation({ source: moments, selectedIds: [thoughtMoment!.id], profile, fps: 30, assets: {}, music: false });
      expect(qOnly.cues).toHaveLength(1);
      expect(aOnly.cues).toHaveLength(1);
      expect(tOnly.cues).toHaveLength(1);
      expect(buildExportCues(source).some((c) => c.label.includes("Diary Room · Atlas"))).toBe(true);
    });
  }

  it("centers the full-body contestant, attaches answer caret to head, and places House question below across viewports", () => {
    const head = { x: 0.38, y: 0.06, width: 0.24, height: 0.16 };
    for (const [width, height, expectedSide] of [
      [1280, 720, "right"],
      [640, 360, "right"],
      [390, 700, "above"],
    ] as const) {
      const layout = layoutCenteredDiaryStage(width, height, 600, 900, true, 0, head);
      // Contestant is centered horizontally
      expect(Math.abs(layout.image.left + layout.image.width / 2 - width / 2)).toBeLessThan(1);
      // Answer bubble attaches directly to head
      expect(layout.answerSide).toBe(expectedSide);
      if (expectedSide === "right") {
        expect(Math.abs(layout.answerBox.left - (layout.head.left + layout.head.width + 16))).toBeLessThan(1);
      } else {
        expect(layout.answerBox.top + layout.answerBox.height).toBeLessThanOrEqual(layout.head.top - 15);
      }
      // House question sits centered below the contestant's head
      expect(Math.abs(layout.houseBox.left + layout.houseBox.width / 2 - width / 2)).toBeLessThan(1);
      expect(layout.houseBox.top).toBeGreaterThanOrEqual(layout.head.top + layout.head.height);
    }
  });

  it("holds contestant opacity at 1 across Question exit -> Answer entry (zero fade flicker)", () => {
    const qText = "Lyra, did you really think Vera would stay loyal?";
    const qDur = soloPresentationDurationMs(qText);
    // Question fades in on initial entry, then holds opacity=1 all the way through exit
    expect(diaryContestantOpacity({
      role: "question", text: qText, elapsedMs: 150, paused: false, reducedMotion: false,
      continuedFromSamePlayer: false, speechPresentation: "solo",
    })).toBeGreaterThan(0);
    expect(diaryContestantOpacity({
      role: "question", text: qText, elapsedMs: qDur - 150, paused: false, reducedMotion: false,
      continuedFromSamePlayer: false, speechPresentation: "solo",
    })).toBe(1);
    expect(diaryContestantOpacity({
      role: "question", text: qText, elapsedMs: qDur - 1, paused: false, reducedMotion: false,
      continuedFromSamePlayer: false, speechPresentation: "solo",
    })).toBe(1);

    // Answer continuing from same player starts immediately at opacity=1 (no fade-in)
    const aText = "Never for a second — she was always playing both sides.";
    const aDur = soloPresentationDurationMs(aText);
    expect(diaryContestantOpacity({
      role: "answer", text: aText, elapsedMs: 0, paused: false, reducedMotion: false,
      continuedFromSamePlayer: true, speechPresentation: "solo",
    })).toBe(1);
    expect(diaryContestantOpacity({
      role: "answer", text: aText, elapsedMs: 100, paused: false, reducedMotion: false,
      continuedFromSamePlayer: true, speechPresentation: "solo",
    })).toBe(1);
    // Answer holds opacity=1 through exit so the contestant never fades out and pops back in
    // underneath the next beat's cross-dissolve (back-to-back Diary Rooms or next phase).
    expect(diaryContestantOpacity({
      role: "answer", text: aText, elapsedMs: aDur - 150, paused: false, reducedMotion: false,
      continuedFromSamePlayer: true, speechPresentation: "solo",
    })).toBe(1);
    expect(diaryContestantOpacity({
      role: "answer", text: aText, elapsedMs: aDur - 1, paused: false, reducedMotion: false,
      continuedFromSamePlayer: true, speechPresentation: "solo",
    })).toBe(1);
    expect(diaryContestantOpacity({
      role: "answer", text: aText, elapsedMs: aDur, paused: false, reducedMotion: false,
      continuedFromSamePlayer: true, speechPresentation: "solo",
    })).toBe(1);
    // When StageCrossDissolve owns the incoming 0 -> 1 fade (e.g. Diary 1 -> Diary 2),
    // skipEntranceFade keeps the incoming contestant at opacity=1 so it never double-fades.
    expect(diaryContestantOpacity({
      role: "question", text: qText, elapsedMs: 0, paused: false, reducedMotion: false,
      continuedFromSamePlayer: false, skipEntranceFade: true, speechPresentation: "solo",
    })).toBe(1);
    expect(diaryContestantOpacity({
      role: "question", text: qText, elapsedMs: 150, paused: false, reducedMotion: false,
      continuedFromSamePlayer: false, skipEntranceFade: true, speechPresentation: "solo",
    })).toBe(1);
    // Isolated answer cut (no preceding same-player beat or cross-dissolve) still fades in smoothly
    expect(diaryContestantOpacity({
      role: "answer", text: aText, elapsedMs: 150, paused: false, reducedMotion: false,
      continuedFromSamePlayer: false, speechPresentation: "solo",
    })).toBeLessThan(1);
  });

  it("cross-dissolves cleanly between back-to-back Diary Rooms without fading out or resurrecting speech", () => {
    const diary1Answer: VisualPresentationBeat = {
      kind: "diary-highlight",
      highlightId: "dh-1",
      role: "answer",
      player: { id: "p1", name: "Lyra", persona: "", fullBodyReferenceUrl: "/body-lyra.webp" },
      scene: null,
      speech: { id: "s1", playerId: "p1", speaker: "Lyra", text: "LYRA_DIARY_ANSWER_MUST_STAY_HIDDEN" },
    };
    const diary2Question: VisualPresentationBeat = {
      kind: "diary-highlight",
      highlightId: "dh-2",
      role: "question",
      player: { id: "p2", name: "Rex", persona: "", fullBodyReferenceUrl: "/body-rex.webp" },
      scene: null,
      speech: { id: "s2", playerId: null, speaker: "The House", text: "Rex, who do you trust?" },
    };

    const html = renderToStaticMarkup(
      <VisualPresentationFrame beat={diary2Question} previousBeat={diary1Answer} rooms={[]} elapsedMs={200} />,
    );
    expect(html).toContain("data-stage-dissolve-outgoing");
    expect(html).toContain("data-stage-dissolve-incoming");
    expect(html).toContain('alt="Lyra"');
    expect(html).toContain('alt="Rex"');
    expect(html).not.toContain("LYRA_DIARY_ANSWER_MUST_STAY_HIDDEN");
    expect(html).not.toContain("data-speech-bubble");
    // Both outgoing (Lyra) and incoming (Rex, via skipEntranceFade) render at opacity:1 while
    // StageCrossDissolve smoothly drives the 0 -> 1 cross-dissolve between them.
    expect(html.match(/<img[^>]*data-solo-portrait[^>]*opacity:1/g)).toHaveLength(2);
  });
});
