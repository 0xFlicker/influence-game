import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Player, type PlayerRef } from "@remotion/player";
import { Window } from "happy-dom";
import { createRef } from "react";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import { createFormatKernelViewerScenario } from "@influence/engine/fixtures/format-kernel-viewer";
import { completedCurrentWerewolfFixture } from "@influence/engine/fixtures/werewolf-results";
import { projectWerewolfWatch } from "@influence/engine/werewolf/watch";
import type { GamePlayer, GameWatchReplayFrame, TranscriptEntry } from "../lib/api";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { bindPuzzlerProductionPresentation, builtinHouseImageAssets } from "../lib/production-studio";
import { buildPuzzlerReplayManifest } from "../components/games/puzzler/puzzler-cues";
import { JuryDMView } from "../app/games/[slug]/components/chat-feeds";
import {
  JuryQuestionFrame,
  SpectacleMessageContent,
  StyledVoteCard,
  VoteTallyOverlay,
} from "../app/games/[slug]/components/vote-display";
import type { CachedAsset } from "../lib/replay-export/assets";
import { compileAudio } from "../lib/replay-export/audio";
import { buildExportCues, type ExportCue } from "../lib/replay-export/cues";
import { recordingIdentity } from "../lib/replay-export/generated-audio";
import { validateManifest, type ReplayManifest } from "../lib/replay-export/manifest";
import { compilePresentation, thinkingSegment } from "../lib/replay-export/presentation";
import { resolveExportCueIR } from "../lib/replay-export/presentation-ir";
import { compileTiming, parseTimingProfile } from "../lib/replay-export/timing";
import { ReplayFrame } from "../remotion/house-replay/frame";
import { PreviewAssetProvider, PreviewAssetStore } from "../remotion/house-replay/preview-asset-context";
import {
  assertPlayerNeverRemounted,
  createPlayerMountProbe,
} from "../scripts/puzzler-mount-probe";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "Element",
  "HTMLElement",
  "HTMLImageElement",
  "Node",
  "Event",
  "CustomEvent",
  "ResizeObserver",
  "MutationObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
] as const;

const savedGlobals = new Map<string, PropertyDescriptor | undefined>(
  DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

let dom: Window;
let savedClientWidth: PropertyDescriptor | undefined;
let savedClientHeight: PropertyDescriptor | undefined;

function installDom() {
  dom = new Window({ url: "http://localhost" });
  const mockFonts = { status: "loaded", ready: Promise.resolve() };
  Object.defineProperty(dom.document, "fonts", { configurable: true, value: mockFonts });
  for (const key of DOM_GLOBALS) {
    if (key === "ResizeObserver") {
      class StubResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      Object.defineProperty(globalThis, key, { configurable: true, value: StubResizeObserver });
      continue;
    }
    if (key === "requestAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
      });
      continue;
    }
    if (key === "cancelAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (id: number) => clearTimeout(id),
      });
      continue;
    }
    if (key === "getComputedStyle") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: dom.getComputedStyle.bind(dom),
      });
      continue;
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key as keyof Window],
    });
  }
  savedClientWidth = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, "clientWidth");
  savedClientHeight = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, "clientHeight");
  Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1280 });
  Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 720 });
}

async function teardownDom() {
  await act(async () => cleanup());
  if (savedClientWidth) Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", savedClientWidth);
  else Reflect.deleteProperty(dom.HTMLElement.prototype, "clientWidth");
  if (savedClientHeight) Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", savedClientHeight);
  else Reflect.deleteProperty(dom.HTMLElement.prototype, "clientHeight");
  dom.close();
  for (const key of DOM_GLOBALS) {
    const desc = savedGlobals.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
}

const FROZEN_ASSETS: Record<string, CachedAsset> = {
  ...builtinHouseImageAssets(),
  "assets/room.png": {
    path: "assets/room.png",
    sha256: "a".repeat(64),
    mediaType: "image",
    width: 1280,
    height: 720,
  },
};

function freezeUrls<T>(value: T): T {
  const walk = (item: unknown, key = "", parent = ""): unknown => {
    if (
      typeof item === "string" &&
      (/url$|^src$/i.test(key) ||
        /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
      item &&
      !item.startsWith("assets/")
    ) {
      return "assets/room.png";
    }
    if (Array.isArray(item)) return item.map((child) => walk(child, key, parent));
    if (item && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item).map(([name, child]) => [name, walk(child, name, key)]),
      );
    }
    return item;
  };
  return walk(value) as T;
}

function toPreIrManifest(input: {
  game: ReplayManifest["game"];
  cues: ExportCue[];
  thinking: boolean;
}): ReplayManifest {
  const stripped = freezeUrls(input.cues).map((cue) => {
    const clone = { ...cue, music: null };
    delete clone.ir;
    return clone;
  });
  const profile = parseTimingProfile(undefined);
  const fps = 30;
  const timeline = compileTiming(stripped.map((c) => c.timing), profile, fps);
  const audio = compileAudio(stripped, timeline, FROZEN_ASSETS, profile, false, 0.25);
  const totalFrames = Math.max(1, Math.ceil((audio.durationMs * fps) / 1000));
  const raw: ReplayManifest = {
    schema: "house.replay-export",
    version: 2,
    game: input.game,
    width: 1280,
    height: 720,
    fps,
    reducedMotion: false,
    thinking: input.thinking,
    profile,
    cues: stripped,
    timeline,
    assets: { ...FROZEN_ASSETS },
    staticFiles: {},
    boundary: {},
    audio,
    range: { fromFrame: 0, untilFrame: totalFrames },
    revision: "legacy-pre-ir",
    dirty: false,
  };
  const roundTripped = JSON.parse(JSON.stringify(raw)) as ReplayManifest;
  validateManifest(roundTripped);
  return roundTripped;
}

const TEST_PLAYERS: GamePlayer[] = [
  { id: "p1", name: "Alice", persona: "strategic", status: "alive", shielded: false },
  { id: "p2", name: "Bob", persona: "diplomat", status: "alive", shielded: false },
  { id: "p3", name: "Cara", persona: "wildcard", status: "eliminated", shielded: false },
];

describe("Canonical Presentation IR consumers & legacy component isolation", () => {
  beforeEach(() => installDom());
  afterEach(async () => teardownDom());

  test("C-6: legacy jury and vote components reject format-kernel, cross-game, structured, and omitted-context entries while preserving historical classic Influence rendering", () => {
    const juryQuestionEntry: TranscriptEntry = {
      id: 1,
      gameId: "g-1",
      round: 5,
      phase: "JURY_QUESTIONS",
      scope: "public",
      fromPlayerId: "p3",
      fromPlayerName: "Cara",
      toPlayerIds: ["p1"],
      text: "[QUESTION to Alice] Why did you cut Bob?",
      timestamp: 1000,
    };
    const structuredJuryEntry: TranscriptEntry = {
      ...juryQuestionEntry,
      id: 2,
      formalSpeech: { kind: "jury_question", targetId: "p1", text: "Why did you cut Bob?" },
    };
    const voteEntry: TranscriptEntry = {
      id: 3,
      gameId: "g-1",
      round: 2,
      phase: "VOTE",
      scope: "public",
      fromPlayerId: "p1",
      fromPlayerName: "Alice",
      toPlayerIds: null,
      text: "Alice votes: empower=Bob, expose=Cara",
      timestamp: 2000,
    };
    const structuredVoteEntry: TranscriptEntry = {
      ...voteEntry,
      id: 4,
      decisionSpeech: { action: "vote", actorId: "p1" },
    };

    // 1) Historical classic Influence unstructured entry STILL renders legacy jury framing & vote cards
    const classicJury = render(
      <JuryQuestionFrame
        message={juryQuestionEntry}
        players={TEST_PLAYERS}
        messagePhase="done"
        onRevealComplete={() => {}}
        gameKind="influence"
        gameKernel="classic"
      />,
    );
    expect(classicJury.container.textContent).toContain("juror");
    expect(classicJury.container.textContent).toContain("finalist");
    expect(classicJury.container.textContent).toContain("Why did you cut Bob?");
    expect(classicJury.container.textContent).not.toContain("[QUESTION to Alice]");
    cleanup();

    const classicVoteCard = render(
      <StyledVoteCard
        text={voteEntry.text}
        players={TEST_PLAYERS}
        gameKind="influence"
        gameKernel="classic"
        entry={voteEntry}
      />,
    );
    expect(classicVoteCard.container.textContent).toContain("Empower");
    expect(classicVoteCard.container.textContent).toContain("Expose");
    cleanup();

    // 2) Format-kernel shared-phase JURY_QUESTIONS & VOTE, Werewolf, Puzzler, and omitted context NEVER parse legacy prose
    const blockedContexts: Array<{ label: string; gameKind?: string | null; gameKernel?: string | null; entry: TranscriptEntry }> = [
      { label: "format-kernel shared JURY_QUESTIONS", gameKind: "influence", gameKernel: "format", entry: juryQuestionEntry },
      { label: "werewolf", gameKind: "werewolf", gameKernel: "classic", entry: juryQuestionEntry },
      { label: "puzzler", gameKind: "puzzler", gameKernel: "classic", entry: juryQuestionEntry },
      { label: "omitted context", entry: juryQuestionEntry },
      { label: "classic structured formalSpeech", gameKind: "influence", gameKernel: "classic", entry: structuredJuryEntry },
    ];

    for (const ctx of blockedContexts) {
      const qView = render(
        <JuryQuestionFrame
          message={ctx.entry}
          players={TEST_PLAYERS}
          messagePhase="done"
          onRevealComplete={() => {}}
          gameKind={ctx.gameKind}
          gameKernel={ctx.gameKernel}
        />,
      );
      expect(qView.container.innerHTML, `JuryQuestionFrame:${ctx.label}`).toBe("");
      cleanup();

      const spectacleView = render(
        <SpectacleMessageContent
          message={ctx.entry}
          scene={{ phase: "JURY_QUESTIONS" }}
          players={TEST_PLAYERS}
          messagePhase="done"
          onRevealComplete={() => {}}
          isSystemMessage={false}
          isElimination={false}
          currentPlayer={TEST_PLAYERS[2]}
          currentPlayerName="Cara"
          gameKind={ctx.gameKind}
          gameKernel={ctx.gameKernel}
        />,
      );
      // Falls back to raw unparsed message text, NOT legacy Juror -> Finalist frame
      expect(spectacleView.container.textContent, `SpectacleMessageContent:${ctx.label}`).toContain(
        "[QUESTION to Alice]",
      );
      expect(spectacleView.container.textContent, `SpectacleMessageContent:${ctx.label}`).not.toContain(
        "finalist",
      );
      cleanup();

      const dmView = render(
        <JuryDMView
          messages={[ctx.entry]}
          players={TEST_PLAYERS}
          gameKind={ctx.gameKind}
          gameKernel={ctx.gameKernel}
        />,
      );
      // Falls back to plain MessageBubble showing literal text rather than legacy "Cara to Alice" strip
      expect(dmView.container.textContent, `JuryDMView:${ctx.label}`).toContain("[QUESTION to Alice]");
      cleanup();
    }

    // 3) VoteTallyOverlay & StyledVoteCard reject format-kernel and structured entries
    for (const [label, gameKind, gameKernel, entry] of [
      ["format", "influence", "format", voteEntry],
      ["structured", "influence", "classic", structuredVoteEntry],
      ["omitted", undefined, undefined, voteEntry],
    ] as const) {
      const tally = render(
        <VoteTallyOverlay
          sceneMessages={[entry]}
          upToIndex={0}
          players={TEST_PLAYERS}
          scenePhase="VOTE"
          gameKind={gameKind}
          gameKernel={gameKernel}
        />,
      );
      expect(tally.container.innerHTML, `VoteTallyOverlay:${label}`).toBe("");
      cleanup();

      const card = render(
        <StyledVoteCard
          text={entry.text}
          players={TEST_PLAYERS}
          gameKind={gameKind}
          gameKernel={gameKernel}
          entry={entry}
        />,
      );
      expect(card.container.innerHTML, `StyledVoteCard:${label}`).toBe("");
      cleanup();
    }
  });

  test("C-5 & C-7: ReplayFrame renders historical pre-IR manifests across Influence, Werewolf, and Puzzler cuts cleanly across forward and reverse seeks", async () => {
    // 1) Pre-IR Influence format + standalone thinking
    const formatFixture = createFormatKernelViewerScenario("safety_bounce_tie");
    const infPlayers = formatFixture.roster.map((player) => ({
      ...player,
      persona: "",
      status: "alive" as const,
      shielded: false,
      avatarUrl: "/avatars/personas/strategic.png",
    }));
    const infFrames: GameWatchReplayFrame[] = formatFixture.decisions.map((event) => ({
      schemaVersion: 3,
      gameId: "inf-render-1",
      slug: "inf-render-1",
      sequence: event.sequence,
      eventType: event.type,
      timestamp: Date.parse(event.timestamp),
      round: event.round,
      phase: event.phase ?? "INIT",
      players: infPlayers,
      viewerDecisionEvent: event,
      counts: {
        totalPlayers: infPlayers.length,
        alivePlayers: infPlayers.length,
        eliminatedPlayers: 0,
        unknownPlayers: 0,
      },
    }));
    const infCues = buildExportCues({
      kind: "influence",
      game: { id: "inf-render-1", slug: "inf-render-1", status: "completed", gameKernel: "format", players: infPlayers },
      messages: [
        {
          id: 101,
          gameId: "inf-render-1",
          entrySequence: (formatFixture.decisions[0]?.sequence ?? 1) + 1,
          round: 1,
          phase: "FORMAT_MINGLE",
          scope: "public",
          fromPlayerId: infPlayers[0]!.id,
          fromPlayerName: infPlayers[0]!.name,
          toPlayerIds: null,
          text: "Let us compare notes before the vote.",
          timestamp: Date.parse(formatFixture.decisions[0]?.timestamp ?? "2026-01-01T00:00:00Z") + 500,
        },
      ],
      frames: infFrames,
      thoughts: {},
      visual: { enabled: false, status: null, portraits: {}, scenes: [] },
    });
    const infSpeech = infCues.find((c) => c.picture.kind === "influence" && Boolean(c.speech?.speakerId))!;
    const infThought = thinkingSegment(infSpeech, "inf-thought-1", "Pre-IR standalone Influence thought.", infSpeech.speech!.speakerId!);
    const infManifest = toPreIrManifest({
      game: { id: "inf-render-1", slug: "inf-render-1", kind: "influence" },
      cues: [infCues[0]!, infThought, infSpeech],
      thinking: true,
    });

    // 2) Pre-IR Werewolf Mystery
    const wwEvents = await completedCurrentWerewolfFixture("ww-render-1", 11);
    const wwProjected = projectWerewolfWatch(wwEvents, "mystery", 1, 64);
    const wwCues = buildExportCues({
      kind: "werewolf",
      title: "Werewolf Mystery Render",
      windows: [
        {
          ...wwProjected,
          moments: wwProjected.moments.map(({ staging: _staging, ...moment }) => {
            void _staging;
            return moment;
          }),
          slug: "ww-render-1",
          status: "completed",
          audience: "mystery",
          publicationCutoff: "fixture",
          media: {},
        },
      ],
      thoughts: [],
    });
    const wwNonOpening = wwCues.filter((c) => c.picture.kind === "werewolf").slice(0, 3);
    const wwManifest = toPreIrManifest({
      game: { id: "ww-render-1", slug: "ww-render-1", kind: "werewolf", audience: "mystery" },
      cues: wwNonOpening,
      thinking: false,
    });

    // 3) Pre-IR Puzzler adjacent thought + response + narrator selected cut in actual 44319056^ serialized shape
    const puzzlerSource: PuzzlerSource = {
      gameId: "puz-render-1",
      versionDigest: `sha256:${"1".repeat(64)}`,
      rendererDigest: `sha256:${"2".repeat(64)}`,
      sourceDigest: `sha256:${"3".repeat(64)}`,
      status: "completed",
      audience: { kind: "combined" },
      seats: [
        { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
        { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
      ],
      assets: [],
      moments: [
        {
          id: "m-conv",
          ordinal: 1,
          scene: { kind: "conversation", title: "Table Talk" },
          speech: {
            speakerId: "p1",
            previousSpeakerId: null,
            channelKind: "lobby",
            participants: ["p1", "p2"],
            text: "Opening with two chips.",
            addressedPlayerId: null,
            replyToPlayerId: null,
          },
          thinking: {
            actorId: "p1",
            text: "Hold back three chips for round two.",
          },
        },
        {
          id: "m-play",
          ordinal: 2,
          scene: {
            kind: "play",
            title: "Round Move",
            action: "Commit",
            actorId: "p2",
            text: "Bram raises the stake by one chip.",
          },
          thinking: {
            actorId: "p2",
            text: "Pressure Aria before the second pass.",
          },
        },
      ],
    };
    const puzBuilt = buildPuzzlerReplayManifest(puzzlerSource, {
      selectedIds: ["m-conv:thinking", "m-conv", "m-play:narrator"],
      thinking: false,
      width: 1280,
      height: 720,
      fps: 30,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ASSETS,
    });
    const puzPreIr: ReplayManifest = JSON.parse(
      JSON.stringify({
        ...puzBuilt.manifest,
        // Reproduce the actual 44319056^ pre-IR serialized shape: bare scene ID in momentId, suffix in timing.key, no ir
        cues: puzBuilt.manifest.cues.map((c) => {
          const clone: ExportCue = {
            ...c,
            momentId: c.source.kind === "puzzler" ? c.source.momentId : c.momentId,
          };
          delete clone.ir;
          return clone;
        }),
      }),
    );
    expect(puzPreIr.cues.map((c) => c.momentId)).toEqual(["m-conv", "m-conv", "m-play"]);
    expect(puzPreIr.cues.map((c) => c.timing.key)).toEqual(["m-conv:thinking", "m-conv", "m-play:narrator"]);
    expect(puzPreIr.cues.map((c) => recordingIdentity(c)?.messageId)).toEqual([
      "m-conv:thinking",
      "m-conv",
      "m-play:narrator",
    ]);
    validateManifest(puzPreIr);

    // 4) Studio-compiled Puzzler response-only cut (omitting preceding m-conv:thinking) matches direct export
    const puzCatalog = assembleProductionCatalog({
      gameId: puzzlerSource.gameId,
      gameKind: "puzzler",
      audience: "omniscient",
      sources: [
        {
          kind: "puzzler-moment",
          momentId: "m-conv",
          eventSequence: 1,
          momentKind: "conversation",
          order: { anchor: 1, offset: 1 },
          actorId: "p1",
          thinking: "Hold back three chips for round two.",
          defaultThinking: true,
        },
        {
          kind: "puzzler-moment",
          momentId: "m-play",
          eventSequence: 2,
          momentKind: "play",
          order: { anchor: 2, offset: 2 },
          actorId: "p2",
          thinking: "Pressure Aria before the second pass.",
          defaultThinking: true,
        },
      ],
    });
    const studioBound = bindPuzzlerProductionPresentation(
      puzzlerSource,
      puzCatalog,
      "auto",
      "assets/room.png",
    );
    const studioCut = compilePresentation({
      source: studioBound,
      selectedIds: ["m-conv"],
      profile: parseTimingProfile(undefined),
      fps: 30,
      assets: FROZEN_ASSETS,
      music: false,
    });
    const directResponseOnly = buildPuzzlerReplayManifest(puzzlerSource, {
      selectedIds: ["m-conv"],
      thinking: false,
      width: 1280,
      height: 720,
      fps: 30,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ASSETS,
    });
    expect(studioCut.timeline).toEqual(directResponseOnly.manifest.timeline);
    expect(studioCut.timeline[0]!.segments[0]!.kind).toBe("establish");
    const studioCutManifest: ReplayManifest = {
      ...directResponseOnly.manifest,
      cues: studioCut.cues.map((c) => ({ ...c, music: null })),
      timeline: studioCut.timeline,
      audio: studioCut.audio,
      range: { fromFrame: 0, untilFrame: Math.max(1, Math.ceil((studioCut.audio.durationMs * 30) / 1000)) },
    };
    validateManifest(studioCutManifest);

    for (const [label, manifest] of [
      ["Influence format + standalone thinking", infManifest],
      ["Werewolf Mystery", wwManifest],
      ["Puzzler 44319056^ pre-IR thought + response + narrator", puzPreIr],
      ["Puzzler Studio Selected Cut response-only", studioCutManifest],
    ] as const) {
      const store = new PreviewAssetStore();
      store.merge(FROZEN_ASSETS);
      const playerRef = createRef<PlayerRef>();
      const view = render(
        <PreviewAssetProvider store={store}>
          <Player
            ref={playerRef}
            component={ReplayFrame}
            inputProps={{ manifest, preview: true }}
            durationInFrames={manifest.range.untilFrame}
            compositionWidth={1280}
            compositionHeight={720}
            fps={30}
            controls={false}
            numberOfSharedAudioTags={0}
          />
        </PreviewAssetProvider>,
      );

      const cueFrames = manifest.timeline.map((t) =>
        Math.min(manifest.range.untilFrame - 1, Math.floor((t.startFrame + t.endFrame) / 2)),
      );
      const expectedAnchors = manifest.cues.map((cue) => resolveExportCueIR(cue).anchor.canonicalKey);
      const expectedMomentIds = manifest.cues.map((cue) => resolveExportCueIR(cue).anchor.momentId);
      expect(new Set(expectedAnchors).size, `${label}:distinct-anchors`).toBe(expectedAnchors.length);

      // Forward seek through every cue, then reverse seek back to cue 0
      const visitOrder = [
        ...cueFrames.map((frame, index) => ({ frame, index })),
        ...[...cueFrames].reverse().map((frame, revIdx) => ({
          frame,
          index: cueFrames.length - 1 - revIdx,
        })),
      ];

      for (const step of visitOrder) {
        await act(async () => {
          playerRef.current?.seekTo(step.frame);
        });
        await waitFor(() => {
          const el = view.container.querySelector("[data-presentation-anchor]");
          expect(el?.getAttribute("data-presentation-anchor"), `${label}@cue${step.index}`).toBe(
            expectedAnchors[step.index],
          );
          if (expectedMomentIds[step.index]) {
            expect(el?.getAttribute("data-composition-moment"), `${label}@moment${step.index}`).toBe(
              expectedMomentIds[step.index],
            );
          }
        });
      }

      await act(async () => cleanup());
    }
  });

  test("C-10: player mount probe preserves identity across imperative seeks and rejects a seek-keyed child remount (negative control)", async () => {
    const puzzlerSource: PuzzlerSource = {
      gameId: "puz-mount-probe",
      versionDigest: `sha256:${"1".repeat(64)}`,
      rendererDigest: `sha256:${"2".repeat(64)}`,
      sourceDigest: `sha256:${"3".repeat(64)}`,
      status: "completed",
      audience: { kind: "combined" },
      seats: [
        { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
        { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
      ],
      assets: [],
      moments: [
        {
          id: "m-conv",
          ordinal: 1,
          scene: { kind: "conversation", title: "Table Talk" },
          speech: {
            speakerId: "p1",
            previousSpeakerId: null,
            channelKind: "lobby",
            participants: ["p1", "p2"],
            text: "Opening with two chips.",
            addressedPlayerId: null,
            replyToPlayerId: null,
          },
        },
      ],
    };
    const manifest = buildPuzzlerReplayManifest(puzzlerSource, {
      selectedIds: ["m-conv"],
      thinking: false,
      width: 640,
      height: 360,
      fps: 30,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ASSETS,
    }).manifest;

    const store = new PreviewAssetStore();
    store.merge(FROZEN_ASSETS);

    // Positive control: imperative Player.seekTo keeps exact DOM player subtree mounted
    const playerRef = createRef<PlayerRef>();
    const positiveView = render(
      <PreviewAssetProvider store={store}>
        <div data-preview-frame="0">
          <Player
            ref={playerRef}
            component={ReplayFrame}
            inputProps={{ manifest, preview: true }}
            durationInFrames={manifest.range.untilFrame}
            compositionWidth={640}
            compositionHeight={360}
            fps={30}
            controls={false}
            numberOfSharedAudioTags={0}
          />
        </div>
      </PreviewAssetProvider>,
    );
    const positiveProbe = createPlayerMountProbe(positiveView.container, "[data-preview-frame] > div");
    await act(async () => {
      playerRef.current?.seekTo(20);
      playerRef.current?.seekTo(0);
      playerRef.current?.seekTo(20);
    });
    const positiveSnap = positiveProbe.snapshot();
    expect(positiveSnap).toEqual({
      mountCount: 1,
      remountCount: 0,
      sameInstance: true,
      connected: true,
    });
    expect(() => assertPlayerNeverRemounted("positive", positiveSnap)).not.toThrow();
    positiveProbe.disconnect();
    await act(async () => cleanup());

    // Negative control: a seek-dependent child key remounts the player even though parent stays mounted -> MUST FAIL!
    const negativeView = render(
      <PreviewAssetProvider store={store}>
        <div data-preview-frame="0">
          <Player
            key="seek-0"
            component={ReplayFrame}
            inputProps={{ manifest, preview: true }}
            durationInFrames={manifest.range.untilFrame}
            compositionWidth={640}
            compositionHeight={360}
            fps={30}
            initialFrame={0}
            controls={false}
            numberOfSharedAudioTags={0}
          />
        </div>
      </PreviewAssetProvider>,
    );
    const negativeProbe = createPlayerMountProbe(negativeView.container, "[data-preview-frame] > div");
    negativeView.rerender(
      <PreviewAssetProvider store={store}>
        <div data-preview-frame="20">
          <Player
            key="seek-20"
            component={ReplayFrame}
            inputProps={{ manifest, preview: true }}
            durationInFrames={manifest.range.untilFrame}
            compositionWidth={640}
            compositionHeight={360}
            fps={30}
            initialFrame={20}
            controls={false}
            numberOfSharedAudioTags={0}
          />
        </div>
      </PreviewAssetProvider>,
    );
    // Allow MutationObserver microtasks to deliver
    await act(async () => {
      await Promise.resolve();
    });
    const negativeSnap = negativeProbe.snapshot();
    expect(negativeSnap.sameInstance).toBe(false);
    expect(negativeSnap.mountCount).toBeGreaterThan(1);
    expect(() => assertPlayerNeverRemounted("negative-control", negativeSnap)).toThrow(
      "Player remounted during seek sequence",
    );
    negativeProbe.disconnect();
    await act(async () => cleanup());
  });
});
