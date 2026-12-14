import { and, asc, eq, inArray } from "drizzle-orm";
import { Phase, selectActiveJury, type JuryMember } from "@influence/engine";
import { visualRoomForPhase } from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../db/index.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { replayHuddleForDialogue, replayHuddleSchedules } from "./replay-huddle-staging.js";
import { readLatestDiaryHighlightPublication } from "./diary-highlight-publications.js";

/** Viewer selection only; no accepted game or transcript records are rewritten. */
export async function readViewerMedia(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  snapshot?: Record<string, number>,
  options: {
    includeHidden?: boolean;
    artifactUrl?: (id: string) => string;
    sceneIds?: readonly string[];
    /** Explicit pinned diary highlight publication (or null for no publication overlay). Omit to read latest live publication. */
    diaryHighlightPublication?: Awaited<ReturnType<typeof readLatestDiaryHighlightPublication>>;
  } = {},
) {
  const [game] = await db.select({ kind: schema.games.gameKind, hidden: schema.games.hiddenAt }).from(schema.games).where(eq(schema.games.id, gameId));
  // Werewolf uses its own audience/cursor-checked presentation and media routes.
  if (!game || game.kind === "werewolf" || game.hidden && !options.includeHidden) return { publicationSnapshot: {} as Record<string, number>, bindings: {} as Record<string, string>, scenes: [] };
  const diaryPublicationPromise = "diaryHighlightPublication" in options
    ? Promise.resolve(options.diaryHighlightPublication ?? null)
    : readLatestDiaryHighlightPublication(db, gameId);
  const [sceneRows, publications, versions, dialogue, canonicalEvents, diaryPublication] = await Promise.all([
    db.select().from(schema.visualScenes).where(eq(schema.visualScenes.gameId, gameId)).orderBy(asc(schema.visualScenes.boundarySequence)),
    db.select().from(schema.visualMediaPublications).where(eq(schema.visualMediaPublications.gameId, gameId)).orderBy(asc(schema.visualMediaPublications.revision)),
    db.select().from(schema.visualMediaVersions).where(eq(schema.visualMediaVersions.gameId, gameId)),
    db.select({ id: schema.transcripts.id, sequence: schema.transcripts.entrySequence, round: schema.transcripts.round, kind: schema.transcripts.dialogueKind, scope: schema.transcripts.scope, phase: schema.transcripts.phase, speaker: schema.transcripts.speakerPlayerId,
      context: schema.transcripts.safeContext, audience: schema.transcripts.audiencePlayerIds, turn: schema.gameTurns.turnSequence, baseEvents: schema.gameTurns.baseEventSequence }).from(schema.transcripts)
      .innerJoin(schema.gameTurns, eq(schema.transcripts.gameTurnId, schema.gameTurns.id))
      .where(and(eq(schema.transcripts.gameId, gameId), eq(schema.gameTurns.status, "committed"))),
    db.select({ sequence: schema.gameEvents.sequence, envelope: schema.gameEvents.envelope }).from(schema.gameEvents).where(and(eq(schema.gameEvents.gameId, gameId), inArray(schema.gameEvents.eventType, ["game.roster_initialized", "endgame.stage_set", "game.phase_entered", "player.eliminated"]))).orderBy(asc(schema.gameEvents.sequence)),
    diaryPublicationPromise,
  ]);
  const scenes = options.sceneIds ? sceneRows.filter(scene => options.sceneIds!.includes(scene.id)) : sceneRows;
  const selection = snapshot ?? Object.fromEntries(publications.map(p => [p.sceneId, p.revision]));
  const huddleScenes = new Map(scenes.flatMap(scene => scene.plan.replayHuddleSessionId
    && publications.some(p => p.sceneId === scene.id && p.revision === selection[scene.id] && p.audience === "public")
    ? [[scene.plan.replayHuddleSessionId, scene] as const] : []));
  const schedules = huddleScenes.size
    ? replayHuddleSchedules((await getPersistedGameEvents(db, gameId)).events.map(event => event.envelope))
    : null;
  const bindings: Record<string, string> = {};
  const publishedDiaryPlayerByTranscriptId = new Map<number, string>();
  const publishedHighlightIds = new Set<string>();
  if (diaryPublication) {
    for (const entry of diaryPublication.entries) {
      publishedDiaryPlayerByTranscriptId.set(entry.questionTranscriptId, entry.playerId);
      publishedDiaryPlayerByTranscriptId.set(entry.answerTranscriptId, entry.playerId);
      publishedHighlightIds.add(entry.highlightId);
    }
  }
  for (const row of dialogue) {
    const publishedDiaryPlayerId = publishedDiaryPlayerByTranscriptId.get(row.id);
    if (publishedDiaryPlayerId && row.sequence) {
      const diaryScene = scenes.find(scene => scene.roomId === "diary"
        && scene.plan.cast.length === 1 && scene.plan.cast[0]!.id === publishedDiaryPlayerId);
      if (diaryScene) bindings[row.sequence] = diaryScene.id;
      continue;
    }
    if (row.context?.diaryHighlight && row.sequence) {
      if (!diaryPublication || publishedHighlightIds.has(row.context.diaryHighlight.highlightId)) {
        const playerId = row.context.diaryHighlight.playerId;
        const diaryScene = scenes.find(scene => scene.roomId === "diary"
          && scene.plan.cast.length === 1 && scene.plan.cast[0]!.id === playerId);
        if (diaryScene) bindings[row.sequence] = diaryScene.id;
      }
      continue;
    }
    if (!row.sequence || !row.speaker || row.scope === "diary" || row.scope === "thinking" || row.context?.presentationPurpose === "farewell" || (row.context?.acceptedBallot || row.context?.decisionSpeech)) continue;
    if (row.context?.visualScene) { bindings[row.sequence] = row.context.visualScene.id; continue; }
    if (row.scope === "huddle" && schedules && row.context?.sessionId) {
      const scene = huddleScenes.get(row.context.sessionId);
      const huddle = scene && replayHuddleForDialogue(schedules, row);
      if (scene && huddle && scene.boundarySequence < row.turn && scene.afterDialogueSequence < row.sequence
        && scene.plan.cast.length === huddle.schedule.memberIds.length
        && scene.plan.cast.every(member => huddle.schedule.memberIds.includes(member.id))) bindings[row.sequence] = scene.id;
      if (scene) continue;
    }
    const phase = row.phase as Phase;
    if (phase === Phase.INTRODUCTION || (phase === Phase.MINGLE || phase === Phase.MINGLE_I || phase === Phase.POST_VOTE_MINGLE || phase === Phase.FORMAT_MINGLE) && row.context?.roomId == null) continue;
    const prefix = canonicalEvents.filter(s => s.sequence <= row.baseEvents);
    const stage = prefix.filter(s => s.envelope.type === "endgame.stage_set").at(-1)?.envelope;
    const stageValue = (stage?.payload as { stage?: unknown } | undefined)?.stage;
    const endgame = stageValue === "reckoning" || stageValue === "tribunal" || stageValue === "judgment" ? stageValue : undefined;
    const room = visualRoomForPhase(phase, row.context?.roomId, endgame);
    if (!room) continue;
    let participants: Set<string> | null = null;
    let totalPlayers = 0;
    const jury: JuryMember[] = [];
    for (const { envelope } of prefix) {
      if (envelope.type === "game.roster_initialized") {
        const payload = envelope.payload as { players: Array<{ id: string; status: string }> };
        totalPlayers = payload.players.length;
        participants = new Set(payload.players.filter(player => player.status === "alive").map(player => player.id));
      } else if (envelope.type === "game.phase_entered") {
        const payload = envelope.payload as { remainingPlayers: Array<{ id: string }> };
        participants = new Set(payload.remainingPlayers.map(player => player.id));
      } else if (envelope.type === "player.eliminated") {
        const payload = envelope.payload as { playerId: string; juryMember?: JuryMember };
        participants?.delete(payload.playerId);
        if (payload.juryMember && !jury.some(member => member.playerId === payload.playerId)) jury.push(payload.juryMember);
      }
    }
    if (room.startsWith("mingle-")) participants = new Set([row.speaker, ...(row.audience ?? [])]);
    else if (room === "finals" && participants && totalPlayers) {
      for (const member of selectActiveJury(jury, totalPlayers)) participants.add(member.playerId);
    }
    if ((endgame === "reckoning" || endgame === "tribunal") && !participants) continue;
    const scene = scenes.filter(s => !s.plan.replayHuddleSessionId && s.roomId === room && s.boundarySequence < row.turn && s.afterDialogueSequence < row.sequence!
      && (!participants || s.plan.cast.length === participants.size && s.plan.cast.every(member => participants.has(member.id)))).at(-1);
    if (!scene || !scene.plan.cast.some(m => m.id === row.speaker)) continue;
    // Saved canonical rosters prevent an earlier room image from retaining voted-off players.
    if (room.startsWith("mingle-")) {
      const members = new Set([row.speaker, ...(row.audience ?? [])]);
      if (members.size !== scene.plan.cast.length || scene.plan.cast.some(m => !members.has(m.id))) continue;
    }
    bindings[row.sequence] = scene.id;
  }
  const url = options.artifactUrl ?? ((id: string) => `/api/games/${gameId}/visual/artifacts/${id}`);
  return { publicationSnapshot: selection, bindings,
    scenes: scenes.flatMap(scene => {
      const selected = publications.find(p => p.sceneId === scene.id && p.revision === selection[scene.id]);
      const version = selected && versions.find(v => v.id === selected.versionId);
      if (scene.plan.replayHuddleSessionId && (!version || selected?.audience !== "public")) return [];
      const shots = version ? version.shots : scene.shots;
      if (shots?.mode === "portraits") return [];
      const publicShot = (shot: import("@influence/engine/visual-mode").StoredVisualShot) => ({ participantIds: shot.participantIds, visibleParticipantIds: shot.visibleParticipantIds, anchors: shot.anchors, pointers: shot.pointers, imageUrl: url(shot.imageArtifactId), annotatedImageUrl: "" });
      const image = version?.imageArtifactId ?? (scene.status === "ready" ? scene.imageArtifactId : null);
      if (!image) return [];
      return [{ id: scene.id, roomId: scene.roomId, version: scene.boundarySequence, mediaVersionId: version?.id ?? null, publicationRevision: selected?.revision ?? 0,
        ...(scene.plan.replayHuddleSessionId && { huddleOnly: true as const }),
        ...(shots && { shots: { mode: shots.mode, overview: shots.overview ? publicShot(shots.overview) : null, groups: shots.groups.map(publicShot) } }),
        afterDialogueSequence: scene.afterDialogueSequence, imageUrl: url(image), participantIds: (version?.plan ?? scene.plan).cast.map(m => m.id), anchors: version?.localization.anchors ?? scene.anchors ?? [] }];
    }),
  };
}
