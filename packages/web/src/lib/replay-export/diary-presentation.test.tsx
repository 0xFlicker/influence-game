import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { assembleProductionCatalog, selectProductionMoments } from "@influence/engine/production-moments";
import { buildInfluenceProductionSources } from "@influence/engine/production-moments/influence-source";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import type { GameWatchReplayFrame, TranscriptEntry } from "../api";
import { INFLUENCE_ROOMS } from "../../app/games/[slug]/components/influence-rooms";
import { INFLUENCE_MUSIC } from "../../app/games/[slug]/components/influence-music";
import { VisualPresentationFrame } from "../../app/games/[slug]/components/visual-presentation";
import { SoloPresentation } from "../../app/games/[slug]/components/solo-presentation";
import { SceneThinkingProvider } from "../../components/watch/watch-thinking";
import { DIARY_ROOM_BACKDROP, DIARY_ROOM_LABEL } from "../../components/watch/diary-presentation";
import { buildExportCues } from "./cues";
import { bindInfluenceProductionPresentation } from "./production-presentation";
import { compilePresentation } from "./presentation";
import { attachGeneratedAudio, recordingIdentity } from "./generated-audio";
import { exportContinuedActor } from "./room-continuity";
import { parseTimingProfile } from "./timing";
import type { ReplaySource } from "./source";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function diaryFixture(options: {
  gameKernel?: "classic" | "format";
  projectionVersion?: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
  withFullBodies?: boolean;
  diaryOnly?: boolean;
} = {}) {
  const gameId = "diary-parity-game";
  const gameKernel = options.gameKernel ?? "format";
  const players = [
    { id: "atlas", name: "Atlas", persona: "", status: "alive" as const, shielded: false, avatarUrl: "/avatars/personas/strategic.png" },
    { id: "lyra", name: "Lyra of the Northern Observatory", persona: "", status: "alive" as const, shielded: false, avatarUrl: "/avatars/personas/loyalist.png" },
  ];
  const frames: GameWatchReplayFrame[] = [
    { schemaVersion: 3, gameId, slug: gameId, sequence: 1, eventType: "game.phase_entered", timestamp: 100, round: 1, phase: "LOBBY", players, counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 } },
    { schemaVersion: 3, gameId, slug: gameId, sequence: 2, eventType: "game.phase_entered", timestamp: 200, round: 1, phase: "DIARY_ROOM", players, counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 } },
    { schemaVersion: 3, gameId, slug: gameId, sequence: 3, eventType: "game.phase_entered", timestamp: 300, round: 2, phase: "LOBBY", players, counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 } },
  ];
  const lobbyMessages: TranscriptEntry[] = options.diaryOnly ? [] : [
    { id: 10, entrySequence: 10, firstDurableEventSequence: 1, gameId, round: 1, phase: "LOBBY", scope: "public", speakerPlayerId: "atlas", fromPlayerId: "atlas", fromPlayerName: "Atlas", toPlayerIds: null, text: "Everyone is watching closely.", timestamp: 110 },
    { id: 40, entrySequence: 40, firstDurableEventSequence: 3, gameId, round: 2, phase: "LOBBY", scope: "public", speakerPlayerId: "lyra", fromPlayerId: "lyra", fromPlayerName: players[1]!.name, toPlayerIds: null, text: "New round, new alliances.", timestamp: 310 },
  ];
  const diaryMessages: TranscriptEntry[] = [
    { id: 20, entrySequence: 20, firstDurableEventSequence: 2, gameId, round: 1, phase: "DIARY_ROOM", scope: "diary", speakerPlayerId: null, fromPlayerId: "House -> Lyra", fromPlayerName: "House", toPlayerIds: ["lyra"], text: "Lyra, who do you trust least in the house right now?", timestamp: 210 },
    { id: 21, entrySequence: 21, firstDurableEventSequence: 2, gameId, round: 1, phase: "DIARY_ROOM", scope: "diary", speakerPlayerId: "lyra", fromPlayerId: "Lyra of the Northern Observatory", fromPlayerName: players[1]!.name, toPlayerIds: null, text: "Atlas smiles at everyone in the Lobby, but I saw him pivoting the moment the numbers shifted.", thinking: "If I expose Atlas too early, I lose my shield.", timestamp: 220 },
    { id: 22, entrySequence: 22, firstDurableEventSequence: 2, gameId, round: 1, phase: "DIARY_ROOM", scope: "diary", speakerPlayerId: null, fromPlayerId: "House", fromPlayerName: "House", toPlayerIds: null, text: "Diary Room closed.", timestamp: 230 },
  ];
  const messages = [...lobbyMessages, ...diaryMessages].sort((a, b) => a.timestamp - b.timestamp);
  const source: Extract<ReplaySource, { kind: "influence" }> = {
    kind: "influence",
    ...(options.projectionVersion !== undefined ? { projectionVersion: options.projectionVersion } : {}),
    game: { id: gameId, slug: gameId, status: "completed", gameKernel, players },
    messages,
    frames,
    thoughts: {},
    visual: {
      enabled: false,
      status: null,
      portraits: {},
      scenes: [],
      ...(options.withFullBodies !== false
        ? { fullBodies: { atlas: "/avatars/personas/full-body-v1/strategic.webp", lyra: "/avatars/personas/full-body-v1/loyalist.webp" } }
        : {}),
    },
  };
  const includeDiary = options.projectionVersion === undefined || options.projectionVersion >= 11;
  const includeChapters = options.projectionVersion === undefined || options.projectionVersion >= 11;
  const sources = buildInfluenceProductionSources({
    gameId,
    gameKernel,
    transcripts: messages,
    frames,
    includeDiary,
    includeChapters,
  });
  const catalog = assembleProductionCatalog({ gameId, gameKind: "influence", audience: "public", sources });
  return { source, catalog, players, messages, frames };
}

const compileOptions = { profile: parseTimingProfile({ ending: { holdMs: 0 } }), fps: 30, assets: {}, music: false };

for (const kernel of ["classic", "format"] as const) {
  test(`${kernel} v11 Influence binds Diary Room prompts, confessionals, thoughts, and recordings without disturbing bridges`, async () => {
    const { source, catalog } = diaryFixture({ gameKernel: kernel, projectionVersion: 11 });
    const diaries = catalog.moments.filter((m) => m.kind === "diary");
    expect(diaries).toHaveLength(2);
    expect(diaries.every((m) => m.defaultIncluded === false)).toBe(true);
    expect(diaries[0]!.actorId).toBeUndefined();
    expect(diaries[1]!.actorId).toBe("lyra");

    const diaryThought = catalog.moments.find(
      (m) => m.kind === "thinking" && m.source.kind === "influence-transcript" && m.source.transcriptId === "21",
    );
    expect(diaryThought).toMatchObject({ actorId: "lyra", defaultIncluded: false });

    const bound = await bindInfluenceProductionPresentation({ source, catalog, thoughts: [] });
    expect(bound.map((m) => m.id)).toEqual(catalog.moments.map((m) => m.id));

    // Default full cut stays identical to v10 (diary moments are opt-in, bridges preserved).
    const v10 = diaryFixture({ gameKernel: kernel, projectionVersion: 10 });
    expect(v10.catalog.moments.some((m) => m.kind === "diary")).toBe(false);
    expect(v10.catalog.moments.every((m) => m.chapter === undefined)).toBe(true);
    expect(buildExportCues(v10.source).some((cue) => cue.timing.kind === "diary")).toBe(false);
    const v10Bound = await bindInfluenceProductionPresentation({ source: v10.source, catalog: v10.catalog, thoughts: [] });
    const v11FullIds = selectProductionMoments(catalog, { mode: "full", thinking: true }).map((m) => m.id);
    const v10FullIds = selectProductionMoments(v10.catalog, { mode: "full", thinking: true }).map((m) => m.id);
    expect(v11FullIds).toEqual(v10FullIds);
    expect(v10Bound.length).toBeGreaterThan(0);

    // Inspect House prompt, contestant confessional, and isolated thought beats.
    const promptMoment = bound.find((m) => m.id === diaries[0]!.id)!;
    const confessionalMoment = bound.find((m) => m.id === diaries[1]!.id)!;
    const thoughtMoment = bound.find((m) => m.id === diaryThought!.id)!;

    const promptCue = promptMoment.segments[0]!;
    expect(promptCue.timing.kind).toBe("diary");
    expect(promptCue.label).toBe("Round 1 · Diary Room");
    expect(promptCue.speech).toMatchObject({ messageId: "20", speakerId: null, speaker: "The House" });
    expect(promptCue.music?.src).toBe(INFLUENCE_MUSIC.reflection.src);
    expect(promptCue.picture).toMatchObject({
      kind: "influence",
      cue: { compactEmpower: true },
      beat: { kind: "house", backgroundUrl: DIARY_ROOM_BACKDROP, text: promptCue.speech?.text },
    });

    const confessionalCue = confessionalMoment.segments[0]!;
    expect(confessionalCue.timing.kind).toBe("diary");
    expect(confessionalCue.label).toBe("Round 1 · Diary Room");
    expect(confessionalCue.speech).toMatchObject({ messageId: "21", speakerId: "lyra", speaker: "Lyra of the Northern Observatory" });
    expect(confessionalCue.music?.src).toBe(INFLUENCE_MUSIC.reflection.src);
    expect(confessionalCue.picture).toMatchObject({
      kind: "influence",
      cue: { speechPresentation: "solo" },
      beat: {
        kind: "portrait",
        purpose: "Diary",
        caption: DIARY_ROOM_LABEL,
        player: { id: "lyra", fullBodyReferenceUrl: "/avatars/personas/full-body-v1/loyalist.webp" },
        speech: { formalLabel: DIARY_ROOM_LABEL, playerId: "lyra" },
      },
    });

    // Isolated Diary Room thought keeps Diary Room backdrop without leaking diary speech.
    const thoughtCue = thoughtMoment.segments[0]!;
    expect(thoughtCue.speech).toBeNull();
    expect(thoughtCue.picture).toMatchObject({
      kind: "thinking",
      gameKind: "influence",
      actor: { id: "lyra" },
      backgroundUrl: INFLUENCE_ROOMS.mingle[4],
      diaryFraming: true,
    });
    expect(JSON.stringify(thoughtCue)).not.toContain(confessionalCue.speech!.text);
    expect(JSON.stringify(thoughtCue)).not.toContain("formalLabel");
    expect(exportContinuedActor(confessionalCue, thoughtCue)).toBe("lyra");

    // Verify generated audio binds cleanly to House prompt, Diary confessional, and Diary thought.
    const diarySelected = [diaries[0]!.id, diaryThought!.id, diaries[1]!.id];
    const publication: PublishedAudioTrack = {
      id: "diary-audio",
      clips: diarySelected.map((id, index) => {
        const segment = bound.find((m) => m.id === id)!.segments[0]!;
        const identity = recordingIdentity(segment)!;
        return {
          momentId: id,
          speakerId: identity.speakerId,
          textHash: sha256(identity.text),
          versionId: `ver-${index}`,
          sha256: sha256(`audio-${index}`),
          durationMs: 2500 + index * 500,
          url: `/api/admin/production/games/diary/audio/${index}`,
        };
      }),
    };
    const attached = await attachGeneratedAudio({
      source: bound,
      selectedIds: diarySelected,
      publication,
      hash: sha256,
      asset: async (clip) => ({ path: clip.url, sha256: clip.sha256, mediaType: "audio", durationMs: clip.durationMs }),
    });
    const compiled = compilePresentation({
      ...compileOptions,
      source: attached.source,
      selectedIds: diarySelected,
      assets: attached.assets,
    });
    expect(compiled.cues).toHaveLength(3);
    expect(compiled.audio.clips.filter((c) => c.purpose === "speech")).toHaveLength(3);
    expect(compiled.audio.clips.map((c) => c.endMs - c.startMs)).toEqual([2500, 3000, 3500]);
  });
}

test("Diary Room confessional renders solo framing, Diary Room formal label, 2px outline, portrait fallback, and zero scroll", async () => {
  for (const withFullBodies of [true, false]) {
    const { source, catalog } = diaryFixture({ projectionVersion: 11, withFullBodies, diaryOnly: true });
    const bound = await bindInfluenceProductionPresentation({ source, catalog, thoughts: [] });
    const confessional = bound.find((m) => m.segments[0]?.speech?.speakerId === "lyra")!.segments[0]!;
    if (confessional.picture.kind !== "influence" || !confessional.picture.beat) {
      throw new Error("Expected Influence Diary Room beat");
    }
    const html = renderToStaticMarkup(
      <VisualPresentationFrame
        naturalHouseMessages
        beat={confessional.picture.beat}
        rooms={confessional.picture.rooms}
        elapsedMs={1500}
        reducedMotion
        fullscreen
        controlsInset={0}
        roster={confessional.picture.roster}
        speechPresentation={confessional.picture.cue.speechPresentation}
      />,
    );
    expect(html).toContain(`data-solo-image="${withFullBodies ? "full-body" : "portrait"}"`);
    expect(html).toContain("data-formal-speech-label");
    expect(html).toContain(DIARY_ROOM_LABEL);
    expect(html).toContain("Lyra of the Northern Observatory");
    expect(html).toContain("border:2px solid rgba(255,255,255,.6)");
    expect(html).not.toContain("overflow-auto");
    expect(html).not.toContain("overflow-scroll");

    const thought = bound.find((m) => m.segments[0]?.picture.kind === "thinking")!.segments[0]!;
    if (thought.picture.kind !== "thinking") throw new Error("Expected Diary thought");
    const thoughtHtml = renderToStaticMarkup(
      <SceneThinkingProvider thought={{ text: thought.timing.thinking!, speaker: thought.picture.actor.name, elapsedMs: 600, durationMs: 3000, opacity: 1, focus: 1 }}>
        <SoloPresentation
          beat={{ kind: "portrait", purpose: thought.picture.diaryFraming ? "Diary" : "Conversation", player: thought.picture.actor, speech: { id: thought.picture.actor.id, playerId: thought.picture.actor.id, speaker: thought.picture.actor.name, text: "" } }}
          backgroundUrl={thought.picture.backgroundUrl}
          reserveSpeechSpace
          hideSpeech
          elapsedMs={650}
          imageOpacity={1}
          reducedMotion
        />
      </SceneThinkingProvider>,
    );
    expect(thoughtHtml).toContain('aria-label="Diary: Lyra of the Northern Observatory"');
    expect(thoughtHtml).toContain(INFLUENCE_ROOMS.mingle[4]);
    expect(thoughtHtml).not.toContain(confessional.speech!.text);
  }
});
