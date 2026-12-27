import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { validHeadRectangle } from "@influence/engine/character-portrait";
import { enabledGameKinds } from "@influence/engine/game-availability";
import {
  hydrateInfluencePublicationReplayHrefs,
  type HouseCutsPublication,
  type PublishedHouseCut,
} from "@influence/engine/house-cuts/publication";
import { walkWerewolfHistory } from "@influence/engine/werewolf/watch";
import type { VisualRoomId } from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../db/index.js";
import type { TranscriptSafeContext } from "../db/schema.js";
import { resolveOptionalPublicObjectDeliveryUrl } from "../lib/storage.js";
import { readAudioPublication } from "./audio-publication.js";
import { readCharacterArtwork } from "./character-art.js";
import { readEpisodePresentations, type EpisodeCast } from "./episode-presentation.js";
import { publicGameFilter } from "./game-visibility.js";
import { loadHouseCutSource } from "./house-cut-source.js";
import { loadPayloads } from "./payload-storage.js";
import { WerewolfReferenceError, werewolfReferenceMetadata } from "./werewolf-production.js";

const MAX_GAMES_PER_KIND = 12;
const MAX_SCENES_PER_KIND = 12;
const MAX_CUTS_PER_GAME = 2;
const MAX_BEATS_PER_SCENE = 4;
const MAX_ACTORS_PER_SCENE = 4;

const INFLUENCE_ROOM_PLATES = {
  lobby: "/visual/influence/rooms-v1/lobby.jpg",
  "mingle-1": "/visual/influence/rooms-v1/mingle-1.jpg",
  "mingle-2": "/visual/influence/rooms-v1/mingle-2.jpg",
  "mingle-3": "/visual/influence/rooms-v1/mingle-3.jpg",
  "mingle-4": "/visual/influence/rooms-v1/mingle-4.jpg",
  "mingle-5": "/visual/influence/rooms-v1/mingle-5.jpg",
  tribunal: "/visual/influence/rooms-v1/council.jpg",
  finals: "/visual/influence/rooms-v1/empower.jpg",
  diary: "/visual/influence/rooms-v1/diary.jpg",
} as const satisfies Record<VisualRoomId, string>;

const WEREWOLF_VILLAGE_BACKDROP = "/visual/werewolf/rooms-v1/village-hall.webp";
const WEREWOLF_INTRO_BACKDROP = "/visual/werewolf/lantern-village.webp";

const INFLUENCE_CLEAN_BACKDROP_URLS: ReadonlySet<string> = new Set(
  Object.values(INFLUENCE_ROOM_PLATES),
);
const WEREWOLF_CLEAN_BACKDROP_URLS: ReadonlySet<string> = new Set([
  WEREWOLF_VILLAGE_BACKDROP,
  WEREWOLF_INTRO_BACKDROP,
]);

export type InfluenceEndgameStage = "reckoning" | "tribunal" | "judgment";

export interface ResolveInfluenceBackdropInput {
  phase?: string | null;
  roomId?: number | null;
  safeContext?: TranscriptSafeContext | null;
  endgameStage?: InfluenceEndgameStage;
}

export function isCleanHomepageBackdropUrl(
  backdropUrl: string,
  gameKind: "influence" | "werewolf",
): boolean {
  return gameKind === "influence"
    ? INFLUENCE_CLEAN_BACKDROP_URLS.has(backdropUrl)
    : WEREWOLF_CLEAN_BACKDROP_URLS.has(backdropUrl);
}

/**
 * Always pair 2.5D homepage cutouts with clean empty room plates so characters are never
 * duplicated against baked-in Visual Mode group illustrations.
 */
export function resolveInfluenceHomepageBackdrop(
  input?: ResolveInfluenceBackdropInput | null,
): string {
  if (!input) return INFLUENCE_ROOM_PLATES.lobby;

  const { phase, safeContext, endgameStage } = input;
  const numericRoomId = safeContext?.roomId ?? input.roomId ?? null;

  if (phase === "DIARY_ROOM" || safeContext?.diaryHighlight) {
    return INFLUENCE_ROOM_PLATES.diary;
  }

  if (safeContext?.acceptedBallot) {
    return safeContext.acceptedBallot.purpose === "empower"
      || safeContext.acceptedBallot.purpose === "winner"
      ? INFLUENCE_ROOM_PLATES.finals
      : INFLUENCE_ROOM_PLATES.tribunal;
  }

  if (safeContext?.presentationPurpose === "farewell" || safeContext?.decisionSpeech) {
    return phase === "VOTE" || phase === "FORMAT_MENU" || phase === "FORMAT_PICK"
      ? INFLUENCE_ROOM_PLATES.finals
      : INFLUENCE_ROOM_PLATES.tribunal;
  }

  const recordedRoomId = safeContext?.visualScene?.roomId;
  if (recordedRoomId && Object.hasOwn(INFLUENCE_ROOM_PLATES, recordedRoomId)) {
    return INFLUENCE_ROOM_PLATES[recordedRoomId];
  }

  if (
    phase === "MINGLE"
    || phase === "MINGLE_I"
    || phase === "POST_VOTE_MINGLE"
    || phase === "FORMAT_MINGLE"
  ) {
    if (
      typeof numericRoomId === "number"
      && Number.isInteger(numericRoomId)
      && numericRoomId >= 1
      && numericRoomId <= 5
    ) {
      return INFLUENCE_ROOM_PLATES[`mingle-${numericRoomId}` as VisualRoomId];
    }
    return INFLUENCE_ROOM_PLATES["mingle-1"];
  }

  switch (phase) {
    case "LOBBY":
      if (endgameStage === "tribunal") return INFLUENCE_ROOM_PLATES.tribunal;
      if (endgameStage === "judgment") return INFLUENCE_ROOM_PLATES.finals;
      return INFLUENCE_ROOM_PLATES.lobby;
    case "PLEA":
      return endgameStage === "reckoning"
        ? INFLUENCE_ROOM_PLATES.lobby
        : INFLUENCE_ROOM_PLATES.tribunal;
    case "ACCUSATION":
    case "DEFENSE":
    case "COUNCIL":
    case "FORMAT_RESOLVE":
    case "REVEAL":
    case "POWER":
      return INFLUENCE_ROOM_PLATES.tribunal;
    case "VOTE":
    case "FORMAT_MENU":
    case "FORMAT_PICK":
    case "OPENING_STATEMENTS":
    case "JURY_QUESTIONS":
    case "CLOSING_ARGUMENTS":
    case "JURY_VOTE":
      return INFLUENCE_ROOM_PLATES.finals;
    default:
      return INFLUENCE_ROOM_PLATES.lobby;
  }
}

export interface HomepageSceneBeat {
  id: string;
  speakerId: string;
  speakerName: string;
  thinking: string | null;
  speech: string;
  audioUrl: string | null;
  thinkingAudioUrl: string | null;
}

export interface HomepageHeadRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HomepageSceneActor {
  playerId: string;
  name: string;
  avatarUrl: string | null;
  cutoutUrl: string | null;
  personaKey: string | null;
  headRectangle?: HomepageHeadRectangle | null;
}

export interface HomepageCuratedScene {
  id: string;
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  cutTitle: string;
  phaseLabel: string;
  replayHref: string;
  completedAt: string;
  backdropUrl: string;
  actors: HomepageSceneActor[];
  beats: HomepageSceneBeat[];
}

export interface PublicHomepageScenesSnapshot {
  schemaVersion: 2;
  generatedAt: string;
  influence: HomepageCuratedScene[];
  werewolf: HomepageCuratedScene[];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isHomepageSceneBeat(value: unknown): value is HomepageSceneBeat {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value.id === "string"
    && typeof value.speakerId === "string"
    && typeof value.speakerName === "string"
    && (value.thinking === null || typeof value.thinking === "string")
    && typeof value.speech === "string"
    && value.speech.length > 0
    && (value.audioUrl === null || typeof value.audioUrl === "string")
    && (value.thinkingAudioUrl === null || typeof value.thinkingAudioUrl === "string")
  );
}

function isHomepageSceneActor(value: unknown): value is HomepageSceneActor {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value.playerId === "string"
    && typeof value.name === "string"
    && (value.avatarUrl === null || typeof value.avatarUrl === "string")
    && (value.cutoutUrl === null || typeof value.cutoutUrl === "string")
    && (value.personaKey === null || typeof value.personaKey === "string")
    && (value.headRectangle === undefined || value.headRectangle === null || validHeadRectangle(value.headRectangle))
  );
}

function isHomepageCuratedScene(value: unknown): value is HomepageCuratedScene {
  if (!isObjectRecord(value)) return false;
  const gameKind = value.gameKind;
  if (gameKind !== "influence" && gameKind !== "werewolf") return false;
  return (
    typeof value.id === "string"
    && typeof value.gameId === "string"
    && typeof value.gameSlug === "string"
    && typeof value.gameTitle === "string"
    && typeof value.cutTitle === "string"
    && typeof value.phaseLabel === "string"
    && typeof value.replayHref === "string"
    && typeof value.completedAt === "string"
    && typeof value.backdropUrl === "string"
    && isCleanHomepageBackdropUrl(value.backdropUrl, gameKind)
    && Array.isArray(value.actors)
    && value.actors.every(isHomepageSceneActor)
    && Array.isArray(value.beats)
    && value.beats.length > 0
    && value.beats.every(isHomepageSceneBeat)
  );
}

export function isHomepageScenesSnapshot(value: unknown): value is PublicHomepageScenesSnapshot {
  if (!isObjectRecord(value)) return false;
  return (
    value.schemaVersion === 2
    && typeof value.generatedAt === "string"
    && Array.isArray(value.influence)
    && value.influence.every((scene) => isHomepageCuratedScene(scene) && scene.gameKind === "influence")
    && Array.isArray(value.werewolf)
    && value.werewolf.every((scene) => isHomepageCuratedScene(scene) && scene.gameKind === "werewolf")
  );
}

function normalizeCopy(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\s+/g, " ").trim();
  return normalized || null;
}

function formatInfluencePhaseLabel(round: number, phase: string): string {
  const cleanPhase = phase
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  if (phase === "INTRODUCTION") return "Introductions";
  if (phase === "OPENING_STATEMENTS" || phase === "JURY_QUESTIONS" || phase === "CLOSING_ARGUMENTS" || phase === "JURY_VOTE") {
    return `Finale · ${cleanPhase}`;
  }
  return round > 0 ? `Round ${round} · ${cleanPhase}` : cleanPhase;
}

function parseInfluenceDialogueSequences(cut: PublishedHouseCut): number[] {
  const seen = new Set<number>();
  const refs = [
    ...cut.sourceRefs,
    ...cut.quotes.map((quote) => quote.sourceRef).filter((ref): ref is string => Boolean(ref)),
  ];
  for (const ref of refs) {
    const match = /^i:dialogue:([1-9]\d*)$/.exec(ref);
    if (!match) continue;
    const seq = Number(match[1]);
    if (Number.isSafeInteger(seq)) seen.add(seq);
  }
  return [...seen].sort((a, b) => a - b);
}

function parseWerewolfCursors(cut: PublishedHouseCut): number[] {
  const seen = new Set<number>();
  const refs = [
    ...cut.sourceRefs,
    ...cut.quotes.map((quote) => quote.sourceRef).filter((ref): ref is string => Boolean(ref)),
  ];
  for (const ref of refs) {
    const match = /^w:([1-9]\d*)(?::speech)?$/.exec(ref);
    if (!match) continue;
    const cursor = Number(match[1]);
    if (Number.isSafeInteger(cursor)) seen.add(cursor);
  }
  return [...seen].sort((a, b) => a - b);
}

function selectCutsForGame(cuts: readonly PublishedHouseCut[]): PublishedHouseCut[] {
  const withDialogue = cuts.filter((cut) => cut.quotes.length > 0 || cut.sourceRefs.length > 0);
  const sorted = [...withDialogue].sort((a, b) => {
    const aHasReplay = a.replayHref ? 1 : 0;
    const bHasReplay = b.replayHref ? 1 : 0;
    if (bHasReplay !== aHasReplay) return bHasReplay - aHasReplay;
    return b.quotes.length - a.quotes.length;
  });
  return sorted.slice(0, MAX_CUTS_PER_GAME);
}

function buildActorsForScene(
  beats: readonly HomepageSceneBeat[],
  participants: readonly { id: string; name: string }[],
  actorById: ReadonlyMap<string, HomepageSceneActor>,
): HomepageSceneActor[] {
  const orderedIds: string[] = [];
  const pushId = (id: string) => {
    if (!id || orderedIds.includes(id)) return;
    orderedIds.push(id);
  };
  for (const beat of beats) pushId(beat.speakerId);
  for (const participant of participants) pushId(participant.id);

  const actors: HomepageSceneActor[] = [];
  for (const id of orderedIds.slice(0, MAX_ACTORS_PER_SCENE)) {
    const known = actorById.get(id);
    if (known) {
      actors.push(known);
      continue;
    }
    const fallbackName =
      beats.find((beat) => beat.speakerId === id)?.speakerName
      ?? participants.find((participant) => participant.id === id)?.name
      ?? "Contestant";
    actors.push({
      playerId: id,
      name: fallbackName,
      avatarUrl: null,
      cutoutUrl: null,
      personaKey: null,
    });
  }
  return actors;
}

interface ReadyCutGameRow {
  gameId: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  endedAt: string;
  seasonId: string | null;
  publication: HouseCutsPublication;
  cuts: PublishedHouseCut[];
}

async function queryReadyCutGames(
  db: Pick<DrizzleDB, "select">,
  gameKind: "influence" | "werewolf",
): Promise<ReadyCutGameRow[]> {
  const audience = gameKind === "werewolf" ? "mystery" : "public";
  const rows = await loadPayloads(
    db
      .select({
        gameId: schema.games.id,
        slug: schema.games.slug,
        gameKind: schema.games.gameKind,
        endedAt: schema.games.endedAt,
        seasonId: schema.games.seasonId,
        publication: schema.houseCutJobs.publication,
      })
      .from(schema.houseCutJobs)
      .innerJoin(schema.games, eq(schema.houseCutJobs.gameId, schema.games.id))
      .where(
        and(
          eq(schema.games.gameKind, gameKind),
          eq(schema.games.status, "completed"),
          isNotNull(schema.games.endedAt),
          publicGameFilter(),
          eq(schema.houseCutJobs.audience, audience),
          eq(schema.houseCutJobs.status, "ready"),
        ),
      )
      .orderBy(desc(sql`${schema.games.endedAt}::timestamptz`), asc(schema.games.id))
      .limit(MAX_GAMES_PER_KIND),
  );

  return rows.flatMap((row) => {
    if (!row.endedAt || !row.publication?.cuts?.length) return [];
    return [{
      gameId: row.gameId,
      slug: row.slug,
      gameKind,
      endedAt: row.endedAt,
      seasonId: row.seasonId,
      publication: row.publication,
      cuts: row.publication.cuts,
    }];
  });
}

async function hydrateInfluenceGameScenes(
  db: Pick<DrizzleDB, "select" | "transaction">,
  row: ReadyCutGameRow,
  gameTitle: string,
  episodeCast: readonly EpisodeCast[],
): Promise<HomepageCuratedScene[]> {
  let publication = row.publication;
  if (publication.cuts.some((cut) => cut.replayHref === null && cut.sourceRefs.length > 0)) {
    try {
      const source = await loadHouseCutSource(db, row.gameId, "public");
      publication = hydrateInfluencePublicationReplayHrefs(publication, source);
    } catch {
      // Preserve previously published cuts as-is when canonical anchor verification is unavailable.
    }
  }
  const selectedCuts = selectCutsForGame(publication.cuts);
  if (selectedCuts.length === 0) return [];

  const allSequences = [...new Set(selectedCuts.flatMap(parseInfluenceDialogueSequences))];
  const [transcriptRows, stageEventRows, artworkRows, audioTrack] = await Promise.all([
    allSequences.length > 0
      ? db
          .select({
            entrySequence: schema.transcripts.entrySequence,
            round: schema.transcripts.round,
            phase: schema.transcripts.phase,
            roomId: schema.transcripts.roomId,
            firstDurableEventSequence: schema.transcripts.firstDurableEventSequence,
            safeContext: schema.transcripts.safeContext,
            speakerPlayerId: schema.transcripts.speakerPlayerId,
            text: schema.transcripts.text,
            thinking: schema.transcripts.thinking,
          })
          .from(schema.transcripts)
          .where(
            and(
              eq(schema.transcripts.gameId, row.gameId),
              eq(schema.transcripts.scope, "public"),
              inArray(schema.transcripts.entrySequence, allSequences),
            ),
          )
          .orderBy(asc(schema.transcripts.entrySequence))
      : Promise.resolve([]),
    allSequences.length > 0
      ? db
          .select({
            sequence: schema.gameEvents.sequence,
            envelope: schema.gameEvents.envelope,
          })
          .from(schema.gameEvents)
          .where(
            and(
              eq(schema.gameEvents.gameId, row.gameId),
              eq(schema.gameEvents.eventType, "endgame.stage_set"),
            ),
          )
          .orderBy(asc(schema.gameEvents.sequence))
      : Promise.resolve([]),
    readCharacterArtwork(db, row.gameId).catch(() => []),
    readAudioPublication(db, row.gameId, "public", true).catch(() => null),
  ]);

  const transcriptBySeq = new Map(
    transcriptRows.flatMap((t) => (t.entrySequence !== null ? [[t.entrySequence, t] as const] : [])),
  );
  const endgameStages: Array<{ sequence: number; stage: InfluenceEndgameStage }> = [];
  for (const ev of stageEventRows) {
    if (ev.envelope.type === "endgame.stage_set" && isObjectRecord(ev.envelope.payload)) {
      const stage = ev.envelope.payload.stage;
      if (stage === "reckoning" || stage === "tribunal" || stage === "judgment") {
        endgameStages.push({ sequence: ev.sequence, stage });
      }
    }
  }
  const resolveEndgameStageAt = (
    firstDurableEventSequence: number | null,
  ): InfluenceEndgameStage | undefined => {
    if (firstDurableEventSequence === null || endgameStages.length === 0) return undefined;
    let active: InfluenceEndgameStage | undefined;
    for (const entry of endgameStages) {
      if (entry.sequence <= firstDurableEventSequence) {
        active = entry.stage;
      } else {
        break;
      }
    }
    return active;
  };
  const artworkByPlayerId = new Map(artworkRows.map((a) => [a.id, a] as const));
  const actorById = new Map<string, HomepageSceneActor>();
  for (const member of episodeCast) {
    const art = artworkByPlayerId.get(member.id);
    const cutoutUrl = resolveOptionalPublicObjectDeliveryUrl(art?.fullBodyReferenceUrl ?? null);
    actorById.set(member.id, {
      playerId: member.id,
      name: member.name,
      avatarUrl: member.avatarUrl ?? null,
      cutoutUrl: cutoutUrl ?? member.avatarUrl ?? null,
      personaKey: member.personaKey ?? null,
      headRectangle: cutoutUrl ? (art?.headRectangle ?? null) : null,
    });
  }

  const speechAudioByEntrySeq = new Map<number, string>();
  const thinkingAudioByEntrySeq = new Map<number, string>();
  if (audioTrack) {
    for (const clip of audioTrack.clips) {
      if (clip.watch?.kind !== "influence" || typeof clip.watch.entrySequence !== "number") continue;
      if (clip.watch.part === "thinking") {
        if (!thinkingAudioByEntrySeq.has(clip.watch.entrySequence)) {
          thinkingAudioByEntrySeq.set(clip.watch.entrySequence, clip.url);
        }
      } else if (clip.watch.part === "speech") {
        if (!speechAudioByEntrySeq.has(clip.watch.entrySequence)) {
          speechAudioByEntrySeq.set(clip.watch.entrySequence, clip.url);
        }
      }
    }
  }

  const scenes: HomepageCuratedScene[] = [];
  for (const cut of selectedCuts) {
    const sequences = parseInfluenceDialogueSequences(cut);
    const beats: HomepageSceneBeat[] = [];
    let firstTranscript: (typeof transcriptRows)[number] | null = null;

    for (const seq of sequences) {
      if (beats.length >= MAX_BEATS_PER_SCENE) break;
      const tr = transcriptBySeq.get(seq);
      if (!tr || !tr.speakerPlayerId) continue;
      const speech = normalizeCopy(tr.text);
      if (!speech) continue;
      if (!firstTranscript) {
        firstTranscript = tr;
      }
      const speakerName =
        actorById.get(tr.speakerPlayerId)?.name
        ?? cut.participants.find((p) => p.id === tr.speakerPlayerId)?.name
        ?? "Contestant";
      const thinking = normalizeCopy(tr.thinking);
      beats.push({
        id: `i:dialogue:${seq}`,
        speakerId: tr.speakerPlayerId,
        speakerName,
        thinking,
        speech,
        audioUrl: speechAudioByEntrySeq.get(seq) ?? null,
        thinkingAudioUrl: thinking ? (thinkingAudioByEntrySeq.get(seq) ?? null) : null,
      });
    }

    // Fallback to published canonical quotes when transcript refs did not resolve
    if (beats.length === 0) {
      for (const [idx, quote] of cut.quotes.slice(0, MAX_BEATS_PER_SCENE).entries()) {
        const speech = normalizeCopy(quote.text);
        if (!speech) continue;
        const participant = cut.participants.find((p) => p.name === quote.name) ?? cut.participants[0];
        beats.push({
          id: quote.sourceRef ?? `${cut.id}:q:${idx}`,
          speakerId: participant?.id ?? `speaker-${idx}`,
          speakerName: quote.name,
          thinking: null,
          speech,
          audioUrl: null,
          thinkingAudioUrl: null,
        });
      }
    }

    if (beats.length === 0) continue;

    const backdropUrl = resolveInfluenceHomepageBackdrop(
      firstTranscript
        ? {
            phase: firstTranscript.phase,
            roomId: firstTranscript.roomId,
            safeContext: firstTranscript.safeContext,
            endgameStage: resolveEndgameStageAt(firstTranscript.firstDurableEventSequence),
          }
        : null,
    );

    scenes.push({
      id: `${row.gameId}:${cut.id}`,
      gameId: row.gameId,
      gameSlug: row.slug,
      gameKind: "influence",
      gameTitle,
      cutTitle: cut.title,
      phaseLabel: firstTranscript?.phase
        ? formatInfluencePhaseLabel(firstTranscript.round, firstTranscript.phase)
        : "Influence",
      replayHref: cut.replayHref ?? `/games/${encodeURIComponent(row.slug)}/replay`,
      completedAt: row.endedAt,
      backdropUrl,
      actors: buildActorsForScene(beats, cut.participants, actorById),
      beats,
    });
  }

  return scenes;
}

async function hydrateWerewolfGameScenes(
  db: Pick<DrizzleDB, "select">,
  row: ReadyCutGameRow,
  gameTitle: string,
  episodeCast: readonly EpisodeCast[],
): Promise<HomepageCuratedScene[]> {
  const selectedCuts = selectCutsForGame(row.cuts);
  if (selectedCuts.length === 0) return [];

  const [eventRows, audioTrack] = await Promise.all([
    db
      .select({ sequence: schema.werewolfEvents.sequence, event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(eq(schema.werewolfEvents.gameId, row.gameId))
      .orderBy(asc(schema.werewolfEvents.sequence)),
    readAudioPublication(db, row.gameId, "mystery", false).catch(() => null),
  ]);

  const events = eventRows.map((r) => r.event);
  if (events.length === 0) return [];

  const startedEvent = events.find((e) => e.type === "werewolf.started");
  const startedPlayers =
    startedEvent && startedEvent.type === "werewolf.started"
      ? startedEvent.payload.players
      : [];
  let references: Awaited<ReturnType<typeof werewolfReferenceMetadata>> | null = null;
  if (startedPlayers.length > 0) {
    try {
      references = await werewolfReferenceMetadata(db, row.gameId, startedPlayers);
    } catch (error) {
      if (!(error instanceof WerewolfReferenceError)) throw error;
      references = null;
    }
  }
  const referenceByPlayerId = new Map(
    (references ?? []).map((ref) => [ref.profile.id, ref] as const),
  );
  const startedFullBodyIds =
    references === null
      ? new Set(startedPlayers.filter((p) => Boolean(p.fullBodyReferenceUrl)).map((p) => p.id))
      : null;

  const actorById = new Map<string, HomepageSceneActor>();
  for (const member of episodeCast) {
    const reference = referenceByPlayerId.get(member.id);
    const hasFullBody =
      references !== null
        ? reference?.kind === "full_body"
        : Boolean(startedFullBodyIds?.has(member.id));
    const resolvedTransparentBody =
      hasFullBody && reference?.transparentUrl
        ? resolveOptionalPublicObjectDeliveryUrl(reference.transparentUrl)
        : null;
    const cutoutUrl = hasFullBody
      ? (resolvedTransparentBody
        ?? `/api/werewolf/${encodeURIComponent(row.gameId)}/characters/${encodeURIComponent(member.id)}?audience=mystery&cursor=1&image=body`)
      : member.avatarUrl ?? null;
    actorById.set(member.id, {
      playerId: member.id,
      name: member.name,
      avatarUrl: member.avatarUrl ?? null,
      cutoutUrl,
      personaKey: member.personaKey ?? null,
      headRectangle: hasFullBody ? (reference?.profile.headPosition?.rect ?? null) : null,
    });
  }

  const mysteryDialogueByCursor = new Map<number, { speakerId: string; text: string; day: number }>();
  try {
    for (const frame of walkWerewolfHistory(events, "mystery")) {
      const { entry, cursor } = frame;
      if (!entry || entry.kind === "phase" || entry.kind === "result") continue;
      if (entry.kind === "speech" && entry.purpose === "retrospective") continue;
      if (entry.kind === "discussion") {
        const text = entry.contribution.text?.trim();
        if (text) {
          mysteryDialogueByCursor.set(cursor, {
            speakerId: entry.contribution.actorId,
            text,
            day: entry.day,
          });
        }
      } else if (entry.kind === "speech" || entry.kind === "conversation") {
        const text = entry.text?.trim();
        if (text) {
          mysteryDialogueByCursor.set(cursor, {
            speakerId: entry.actorId,
            text,
            day: entry.day,
          });
        }
      } else if ((entry.kind === "ballot" || entry.kind === "proposal") && entry.text?.trim()) {
        mysteryDialogueByCursor.set(cursor, {
          speakerId: entry.actorId,
          text: entry.text,
          day: entry.day,
        });
      }
    }
  } catch {
    return [];
  }

  const audioByCursor = new Map<number, string>();
  if (audioTrack) {
    for (const clip of audioTrack.clips) {
      if (clip.watch?.kind === "werewolf" && typeof clip.watch.cursor === "number" && !audioByCursor.has(clip.watch.cursor)) {
        audioByCursor.set(clip.watch.cursor, clip.url);
      }
    }
  }

  const scenes: HomepageCuratedScene[] = [];
  for (const cut of selectedCuts) {
    const cursors = parseWerewolfCursors(cut);
    const beats: HomepageSceneBeat[] = [];
    let firstDay: number | null = null;

    for (const cursor of cursors) {
      if (beats.length >= MAX_BEATS_PER_SCENE) break;
      const entry = mysteryDialogueByCursor.get(cursor);
      if (!entry) continue;
      const speech = normalizeCopy(entry.text);
      if (!speech) continue;
      if (firstDay === null) firstDay = entry.day;
      const speakerName =
        actorById.get(entry.speakerId)?.name
        ?? cut.participants.find((p) => p.id === entry.speakerId)?.name
        ?? "Villager";
      // Mystery audience strictly omits private wolf/role thinking to stay spoiler-free.
      beats.push({
        id: `w:${cursor}`,
        speakerId: entry.speakerId,
        speakerName,
        thinking: null,
        speech,
        audioUrl: audioByCursor.get(cursor) ?? null,
        thinkingAudioUrl: null,
      });
    }

    if (beats.length === 0) {
      for (const [idx, quote] of cut.quotes.slice(0, MAX_BEATS_PER_SCENE).entries()) {
        const speech = normalizeCopy(quote.text);
        if (!speech) continue;
        const participant = cut.participants.find((p) => p.name === quote.name) ?? cut.participants[0];
        beats.push({
          id: quote.sourceRef ?? `${cut.id}:q:${idx}`,
          speakerId: participant?.id ?? `speaker-${idx}`,
          speakerName: quote.name,
          thinking: null,
          speech,
          audioUrl: null,
          thinkingAudioUrl: null,
        });
      }
    }

    if (beats.length === 0) continue;

    const phaseLabel = firstDay === null
      ? "Werewolf"
      : firstDay === 0
        ? "Introductions"
        : `Day ${firstDay} · Village`;

    scenes.push({
      id: `${row.gameId}:${cut.id}`,
      gameId: row.gameId,
      gameSlug: row.slug,
      gameKind: "werewolf",
      gameTitle,
      cutTitle: cut.title,
      phaseLabel,
      replayHref: cut.replayHref ?? `/games/${encodeURIComponent(row.slug)}/replay?mode=mystery`,
      completedAt: row.endedAt,
      backdropUrl: firstDay === 0 ? WEREWOLF_INTRO_BACKDROP : WEREWOLF_VILLAGE_BACKDROP,
      actors: buildActorsForScene(beats, cut.participants, actorById),
      beats,
    });
  }

  return scenes;
}

export async function buildPublicHomepageScenesSnapshot(
  db: Pick<DrizzleDB, "select" | "selectDistinctOn" | "transaction">,
  now = new Date(),
): Promise<PublicHomepageScenesSnapshot> {
  const kinds = new Set(enabledGameKinds());
  const [influenceRows, werewolfRows] = await Promise.all([
    kinds.has("influence") ? queryReadyCutGames(db, "influence") : Promise.resolve([]),
    kinds.has("werewolf") ? queryReadyCutGames(db, "werewolf") : Promise.resolve([]),
  ]);

  const allGameRows = [...influenceRows, ...werewolfRows];
  if (allGameRows.length === 0) {
    return {
      schemaVersion: 2,
      generatedAt: now.toISOString(),
      influence: [],
      werewolf: [],
    };
  }

  const episodes = await readEpisodePresentations(
    db,
    allGameRows.map((row) => ({
      id: row.gameId,
      slug: row.slug,
      gameKind: row.gameKind,
      status: "completed" as const,
      seasonId: row.seasonId,
    })),
  );

  const influenceScenes: HomepageCuratedScene[] = [];
  for (const row of influenceRows) {
    if (influenceScenes.length >= MAX_SCENES_PER_KIND) break;
    const episode = episodes.get(row.gameId);
    const hydrated = await hydrateInfluenceGameScenes(
      db,
      row,
      episode?.title ?? row.slug,
      episode?.cast ?? [],
    );
    for (const scene of hydrated) {
      if (influenceScenes.length >= MAX_SCENES_PER_KIND) break;
      influenceScenes.push(scene);
    }
  }

  const werewolfScenes: HomepageCuratedScene[] = [];
  for (const row of werewolfRows) {
    if (werewolfScenes.length >= MAX_SCENES_PER_KIND) break;
    const episode = episodes.get(row.gameId);
    const hydrated = await hydrateWerewolfGameScenes(
      db,
      row,
      episode?.title ?? row.slug,
      episode?.cast ?? [],
    );
    for (const scene of hydrated) {
      if (werewolfScenes.length >= MAX_SCENES_PER_KIND) break;
      werewolfScenes.push(scene);
    }
  }

  return {
    schemaVersion: 2,
    generatedAt: now.toISOString(),
    influence: influenceScenes,
    werewolf: werewolfScenes,
  };
}
