import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { GameState, Phase, selectActiveJury } from "@influence/engine";
import { MILLICREDITS_PER_CREDIT, PRO_VIEWER_MIN_BILLABLE_MILLICREDITS } from "@influence/engine/credit-metering";
import {
  resolveProductionMomentIds,
  type ProductionCatalog,
  type ProductionMoment,
} from "@influence/engine/production-moments";
import type {
  BatchVisualEnqueueRequest,
  BatchVisualEnqueueResponse,
  BatchVisualQueuedItem,
  BatchVisualSkippedItem,
  StudioMediaEnqueueAudioError,
  StudioMediaEnqueueRequest,
  StudioMediaEnqueueResponse,
  StudioMediaEnqueueSkippedSceneItem,
  StudioMediaEnqueueVisualJobItem,
  StudioMediaPlanRequest,
  StudioMediaPlanResponse,
  StudioMediaPlanSceneItem,
  StudioMediaPlanSceneStatus,
} from "@influence/engine/production-studio-contracts";
import {
  DEFAULT_VISUAL_IMAGE_MODEL,
  visualRoomForPhase,
  type VisualImageModelId,
} from "@influence/engine/visual-mode";
import { projectWerewolfProductionWatch } from "@influence/engine/werewolf/watch";
import { schema, type DrizzleDB } from "../db/index.js";
import { audioCharacters } from "./audio-provider.js";
import { audioRecipe, audioSourceHash, readAudioSource, type AudioSourceLine } from "./audio-source.js";
import { AudioTrackConflict, preflightSparseAudioGenerate, queueSparseAudioGenerate } from "./audio-tracks.js";
import { previewGameVoices } from "./audio-voices.js";
import {
  combineCreditQuotes,
  computeFixedAudioUpgradeMillicredits,
  computeFixedPlayerUpgradeCredits,
  computeFixedVisualSceneMillicredits,
  CreditAccountPausedError,
  estimateAudioClipsQuote,
  estimateVisualSceneQuote,
  InsufficientCreditsError,
  readStudioSessionSpend,
  visualScenePanelCount,
} from "./credit-metering.js";
import { readLatestDiaryHighlightPublication } from "./diary-highlight-publications.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { operatorInspectionGameFilter } from "./game-visibility.js";
import { buildInfluenceProductionSourceSnapshot } from "./influence-production-source.js";
import { buildPuzzlerProductionSourceSnapshot } from "./puzzler/production-source.js";
import { loadPayloads, readJson } from "./payload-storage.js";
import { StudioInputError } from "./production-export-selection.js";
import { replayHuddleForDialogue, replayHuddleSchedules } from "./replay-huddle-staging.js";
import { sha256StableJson } from "./stable-hash.js";
import {
  controlVisualMedia,
  parseVisualWolfFunding,
  readVisualSceneSummaries,
  visualWolfFundingKey,
} from "./visual-media-repair.js";
import {
  readReplayVisualSceneCatalog,
  renderMissingReplayScene,
  ReplayVisualError,
} from "./visual-replay-production.js";
import { readWerewolfNarratedEvents, WerewolfGameError } from "./werewolf-games.js";
import { buildWerewolfProductionSourceSnapshot } from "./werewolf-production-source.js";
import { WEREWOLF_FORM_REVISION } from "./werewolf-scene-plan.js";

export class StudioMediaPlanConflictError extends Error {
  readonly status = 409 as const;

  constructor(message: string) {
    super(message);
    this.name = "StudioMediaPlanConflictError";
  }
}

type SceneCatalog = Awaited<ReturnType<typeof readReplayVisualSceneCatalog>>;
type CatalogScene = SceneCatalog["scenes"][number];

function catalogSceneWolfIds(scene: CatalogScene): readonly string[] {
  return "wolfIds" in scene && Array.isArray(scene.wolfIds) ? scene.wolfIds : [];
}

function matchesCatalogScene(
  sceneInput: { key: string; previewHash: string; sceneId?: string | null },
  catalogScene: CatalogScene | undefined,
): catalogScene is CatalogScene {
  if (!catalogScene || catalogScene.previewHash !== sceneInput.previewHash) return false;
  if (sceneInput.sceneId !== undefined && sceneInput.sceneId !== null) {
    return catalogScene.sceneId === sceneInput.sceneId;
  }
  return true;
}

async function readActiveGameWolfFormPlayerIds(
  db: Pick<DrizzleDB, "select">,
  game: { id: string; gameKind: string; status: string },
  catalog: SceneCatalog,
): Promise<Set<string>> {
  if (game.gameKind !== "werewolf") return new Set();
  const [activeJobs, preparingScenes, assetRows] = await Promise.all([
    db
      .select({
        id: schema.visualRepairJobs.id,
        sceneId: schema.visualRepairJobs.sceneId,
        plan: schema.visualRepairJobs.plan,
      })
      .from(schema.visualRepairJobs)
      .where(
        and(
          eq(schema.visualRepairJobs.gameId, game.id),
          inArray(schema.visualRepairJobs.status, ["queued", "rendering", "verifying"]),
        ),
      ),
    game.status === "in_progress"
      ? db
          .select({ id: schema.visualScenes.id })
          .from(schema.visualScenes)
          .where(
            and(
              eq(schema.visualScenes.gameId, game.id),
              eq(schema.visualScenes.status, "preparing"),
            ),
          )
      : Promise.resolve([]),
    db
      .select({ cast: schema.visualGameAssets.cast })
      .from(schema.visualGameAssets)
      .where(eq(schema.visualGameAssets.gameId, game.id))
      .limit(1),
  ]);
  const frozenRefByPlayer = new Map(
    (assetRows[0]?.cast ?? []).map((member) => [member.id, member.referenceArtifactId]),
  );
  const matchesInitialWolfVariant = (
    member: {
      id: string;
      variant?: { sourceArtifactId: string; revision: string; generation: string } | null;
    },
  ): boolean => {
    if (!member.variant) return false;
    if (member.variant.revision !== WEREWOLF_FORM_REVISION) return false;
    if (member.variant.generation !== "initial") return false;
    const frozenRef = frozenRefByPlayer.get(member.id);
    return !frozenRef || frozenRef === member.variant.sourceArtifactId;
  };

  const activeWolfIds = new Set<string>();
  if (activeJobs.length > 0) {
    const jobIds = activeJobs.map((j) => j.id);
    const fundingKeys = jobIds.map((id) => visualWolfFundingKey(id));
    const [fundingRows, openHolds] = await Promise.all([
      db
        .select({ key: schema.appSettings.key, value: schema.appSettings.value })
        .from(schema.appSettings)
        .where(inArray(schema.appSettings.key, fundingKeys)),
      db
        .select({ targetId: schema.creditHolds.targetId })
        .from(schema.creditHolds)
        .where(
          and(
            eq(schema.creditHolds.operationKind, "visual_scene"),
            inArray(schema.creditHolds.targetId, jobIds),
            inArray(schema.creditHolds.state, ["held", "uncertain"]),
          ),
        ),
    ]);
    const fundingByKey = new Map(
      fundingRows.map((row) => [row.key, parseVisualWolfFunding(row.value)]),
    );
    const openHoldTargets = new Set(openHolds.map((h) => h.targetId));

    for (const job of activeJobs) {
      const funding = fundingByKey.get(visualWolfFundingKey(job.id));
      if (funding) {
        // Only count explicitly funded wolf variants matching the standard initial generation
        // and current frozen character artwork while the job's hold is still open; an unfunded
        // sibling (`wolfIds: []`) or a request-specific producer regeneration (`generation != "initial"`)
        // must NEVER suppress wolf charges for unresolved initial-generation scenes.
        if (openHoldTargets.has(job.id)) {
          const fundedSet = new Set(funding.wolfIds);
          for (const member of job.plan?.cast ?? []) {
            if (fundedSet.has(member.id) && matchesInitialWolfVariant(member)) {
              activeWolfIds.add(member.id);
            }
          }
        }
        continue;
      }
      // Legacy active jobs without a funding record fall back to unresolved initial-generation variants.
      for (const member of job.plan?.cast ?? []) {
        if (member.variant && !member.variant.resolved && matchesInitialWolfVariant(member)) {
          activeWolfIds.add(member.id);
        }
      }
    }
  }

  const preparingSceneIds = new Set(preparingScenes.map((row) => row.id));
  if (preparingSceneIds.size > 0) {
    for (const scene of catalog.scenes) {
      if (scene.sceneId && preparingSceneIds.has(scene.sceneId)) {
        for (const wolfId of catalogSceneWolfIds(scene)) activeWolfIds.add(wolfId);
      }
    }
  }
  return activeWolfIds;
}

async function readCachedWolfFormPlayerIds(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
): Promise<Set<string>> {
  const [variantRows, assetRows] = await Promise.all([
    db
      .select({
        playerId: schema.visualCharacterVariants.playerId,
        sourceArtifactId: schema.visualCharacterVariants.sourceArtifactId,
      })
      .from(schema.visualCharacterVariants)
      .where(
        and(
          eq(schema.visualCharacterVariants.gameId, gameId),
          eq(schema.visualCharacterVariants.revision, WEREWOLF_FORM_REVISION),
        ),
      ),
    db
      .select({ cast: schema.visualGameAssets.cast })
      .from(schema.visualGameAssets)
      .where(eq(schema.visualGameAssets.gameId, gameId))
      .limit(1),
  ]);
  if (variantRows.length === 0) return new Set();
  const frozenRefByPlayer = new Map(
    (assetRows[0]?.cast ?? []).map((member) => [member.id, member.referenceArtifactId]),
  );
  const cached = new Set<string>();
  for (const row of variantRows) {
    const frozenRef = frozenRefByPlayer.get(row.playerId);
    if (!frozenRef || frozenRef === row.sourceArtifactId) {
      cached.add(row.playerId);
    }
  }
  return cached;
}

async function resolveProductionGame(db: Pick<DrizzleDB, "select">, idOrSlug: string) {
  const [game] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
    })
    .from(schema.games)
    .where(
      and(
        operatorInspectionGameFilter(),
        or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)),
      ),
    )
    .limit(1);
  if (!game) throw new WerewolfGameError("Production game not found", 404);
  return game;
}

function sameCastIds(ids: readonly string[], participants: readonly { id: string }[]): boolean {
  return ids.length === participants.length && participants.every(member => ids.includes(member.id));
}

async function readSceneSummariesChunked(
  db: DrizzleDB,
  gameId: string,
  sceneIds: readonly string[],
) {
  const uniqueIds = Array.from(new Set(sceneIds));
  const combined = new Map<
    string,
    {
      latestVersion: number | null;
      publishedVersion: number | null;
      activeJob: { id: string; status: string; step: string; version: number } | null;
      attention: boolean;
      published: boolean;
      privatePublishedVersion: number | null;
    }
  >();
  if (uniqueIds.length === 0) return combined;

  for (let offset = 0; offset < uniqueIds.length; offset += 50) {
    const chunk = uniqueIds.slice(offset, offset + 50);
    const [chunkMap, privatePubs] = await Promise.all([
      readVisualSceneSummaries(db, gameId, chunk),
      db
        .selectDistinctOn([schema.visualMediaPublications.sceneId], {
          sceneId: schema.visualMediaPublications.sceneId,
          version: schema.visualMediaVersions.version,
        })
        .from(schema.visualMediaPublications)
        .innerJoin(
          schema.visualMediaVersions,
          and(
            eq(schema.visualMediaVersions.id, schema.visualMediaPublications.versionId),
            eq(schema.visualMediaVersions.gameId, gameId),
            eq(schema.visualMediaVersions.sceneId, schema.visualMediaPublications.sceneId),
          ),
        )
        .where(
          and(
            eq(schema.visualMediaPublications.gameId, gameId),
            inArray(schema.visualMediaPublications.sceneId, chunk),
            eq(schema.visualMediaPublications.audience, "private"),
          ),
        )
        .orderBy(
          asc(schema.visualMediaPublications.sceneId),
          desc(schema.visualMediaPublications.revision),
          desc(schema.visualMediaPublications.id),
        ),
    ]);
    const privateByScene = new Map(privatePubs.map(row => [row.sceneId, row.version]));
    for (const [sceneId, summary] of chunkMap.entries()) {
      combined.set(sceneId, {
        ...summary,
        privatePublishedVersion: privateByScene.get(sceneId) ?? null,
      });
    }
  }
  return combined;
}

function classifySceneStatus(
  scene: CatalogScene,
  gameKind: string,
  summary:
    | {
        latestVersion: number | null;
        publishedVersion: number | null;
        activeJob: { id: string; status: string; step: string; version: number } | null;
        attention: boolean;
        published: boolean;
        privatePublishedVersion: number | null;
      }
    | undefined,
  preparingSceneIds: ReadonlySet<string>,
): StudioMediaPlanSceneStatus {
  if (summary?.activeJob) return "active";
  if (scene.sceneId && preparingSceneIds.has(scene.sceneId)) return "active";
  if (!scene.sceneId) return "missing";
  if (summary?.attention) return "stale";

  const isWerewolfPrivateScene =
    gameKind === "werewolf" && "purpose" in scene && scene.purpose !== "village";
  const effectivePublishedVersion = isWerewolfPrivateScene
    ? (summary?.privatePublishedVersion ?? summary?.publishedVersion ?? null)
    : (summary?.publishedVersion ?? null);
  if (scene.originalFailed && effectivePublishedVersion === null) return "stale";
  const isAvailable = isWerewolfPrivateScene
    ? effectivePublishedVersion !== null
    : gameKind === "werewolf"
      ? Boolean(summary?.published)
      : scene.available || Boolean(summary?.published) || effectivePublishedVersion !== null;

  if (!isAvailable && (summary?.latestVersion === null || summary?.latestVersion === undefined)) {
    return "missing";
  }
  if (!isAvailable) {
    return "stale";
  }
  if (
    effectivePublishedVersion !== null
    && summary?.latestVersion !== null
    && summary?.latestVersion !== undefined
    && summary.latestVersion > effectivePublishedVersion
  ) {
    return "stale";
  }
  return "ready";
}

async function mapInfluenceMomentsToScenes(
  db: DrizzleDB,
  gameId: string,
  resolvedMoments: readonly ProductionMoment[],
  sceneCatalog: SceneCatalog,
  visualBindings: Readonly<Record<string, string>>,
): Promise<{ momentIdsBySceneKey: Map<string, string[]>; nonSceneMomentCount: number }> {
  const sceneById = new Map<string, CatalogScene>();
  for (const scene of sceneCatalog.scenes) {
    if (scene.sceneId) sceneById.set(scene.sceneId, scene);
  }

  const transcriptIdsNeeded = new Set<number>();
  for (const moment of resolvedMoments) {
    if (moment.kind === "thinking") continue;
    if (moment.source.kind === "influence-transcript") {
      const id = Number(moment.source.transcriptId);
      if (Number.isSafeInteger(id) && id > 0) transcriptIdsNeeded.add(id);
    }
  }

  const [dialogueRows, events, diaryPublication] = await Promise.all([
    transcriptIdsNeeded.size > 0
      ? db
          .select({
            id: schema.transcripts.id,
            sequence: schema.transcripts.entrySequence,
            round: schema.transcripts.round,
            kind: schema.transcripts.dialogueKind,
            phase: schema.transcripts.phase,
            scope: schema.transcripts.scope,
            speaker: schema.transcripts.speakerPlayerId,
            audience: schema.transcripts.audiencePlayerIds,
            context: schema.transcripts.safeContext,
            turn: schema.gameTurns.turnSequence,
            baseEvents: schema.gameTurns.baseEventSequence,
            baseDialogue: schema.gameTurns.baseDialogueSequence,
          })
          .from(schema.transcripts)
          .leftJoin(
            schema.gameTurns,
            and(
              eq(schema.transcripts.gameTurnId, schema.gameTurns.id),
              eq(schema.gameTurns.status, "committed"),
            ),
          )
          .where(
            and(
              eq(schema.transcripts.gameId, gameId),
              inArray(schema.transcripts.id, [...transcriptIdsNeeded]),
            ),
          )
      : Promise.resolve([]),
    transcriptIdsNeeded.size > 0 ? getPersistedGameEvents(db, gameId) : Promise.resolve(null),
    transcriptIdsNeeded.size > 0 ? readLatestDiaryHighlightPublication(db, gameId) : Promise.resolve(null),
  ]);

  const dialogueById = new Map(dialogueRows.map(row => [String(row.id), row]));
  const publishedDiaryPlayerByTranscriptId = new Map<number, string>();
  const publishedHighlightIds = new Set<string>();
  if (diaryPublication) {
    for (const entry of diaryPublication.entries) {
      publishedDiaryPlayerByTranscriptId.set(entry.questionTranscriptId, entry.playerId);
      publishedDiaryPlayerByTranscriptId.set(entry.answerTranscriptId, entry.playerId);
      publishedHighlightIds.add(entry.highlightId);
    }
  }
  const schedules = events ? replayHuddleSchedules(events.events.map(e => e.envelope)) : null;

  const momentIdsBySceneKey = new Map<string, string[]>();
  const addMomentToScene = (sceneKey: string, momentId: string) => {
    const list = momentIdsBySceneKey.get(sceneKey) ?? [];
    list.push(momentId);
    momentIdsBySceneKey.set(sceneKey, list);
  };

  let nonSceneMomentCount = 0;

  for (const moment of resolvedMoments) {
    if (moment.kind === "thinking" || moment.source.kind !== "influence-transcript") {
      nonSceneMomentCount++;
      continue;
    }
    if (moment.kind !== "speech" && moment.kind !== "scene") {
      nonSceneMomentCount++;
      continue;
    }
    const row = dialogueById.get(moment.source.transcriptId);
    if (!row) {
      nonSceneMomentCount++;
      continue;
    }

    // 1. Diary highlight scenes
    const publishedDiaryPlayerId = publishedDiaryPlayerByTranscriptId.get(row.id);
    if (publishedDiaryPlayerId && row.sequence) {
      const diaryScene = sceneCatalog.scenes.find(
        scene => scene.roomId === "diary" && scene.participants.length === 1 && scene.participants[0]!.id === publishedDiaryPlayerId,
      );
      if (diaryScene) {
        addMomentToScene(diaryScene.key, moment.id);
        continue;
      }
      nonSceneMomentCount++;
      continue;
    }
    if (row.context?.diaryHighlight && row.sequence) {
      if (!diaryPublication || publishedHighlightIds.has(row.context.diaryHighlight.highlightId)) {
        const diaryScene = sceneCatalog.scenes.find(
          scene => scene.roomId === "diary" && scene.participants.length === 1 && scene.participants[0]!.id === row.context!.diaryHighlight!.playerId,
        );
        if (diaryScene) {
          addMomentToScene(diaryScene.key, moment.id);
          continue;
        }
      }
      nonSceneMomentCount++;
      continue;
    }

    // 2. Non-scene solo / ballot / farewell / diary / thinking dialogue
    if (
      !row.sequence
      || !row.speaker
      || row.scope === "diary"
      || row.scope === "thinking"
      || row.context?.acceptedBallot
      || row.context?.decisionSpeech
      || row.context?.presentationPurpose === "farewell"
    ) {
      nonSceneMomentCount++;
      continue;
    }

    // 3. Explicit scene binding or already-bound viewer media scene
    const explicitSceneId = row.context?.visualScene?.id ?? visualBindings[String(row.sequence)];
    if (explicitSceneId) {
      const matched = sceneById.get(explicitSceneId);
      if (matched) {
        addMomentToScene(matched.key, moment.id);
        continue;
      }
    }

    // 4. Huddle scenes (including missing replay huddles)
    if (row.scope === "huddle" && schedules && row.baseEvents !== null) {
      const huddle = replayHuddleForDialogue(schedules, {
        ...row,
        baseEvents: row.baseEvents,
      });
      if (huddle) {
        const matched = sceneCatalog.scenes.find(
          scene => "replayHuddleSessionId" in scene && scene.replayHuddleSessionId === huddle.sessionId,
        );
        if (matched) {
          addMomentToScene(matched.key, moment.id);
          continue;
        }
      }
      nonSceneMomentCount++;
      continue;
    }

    // 5. Regular room scene (existing or missing candidate)
    if (
      [Phase.MINGLE, Phase.MINGLE_I, Phase.POST_VOTE_MINGLE, Phase.FORMAT_MINGLE].includes(row.phase as Phase)
      && row.context?.roomId == null
    ) {
      nonSceneMomentCount++;
      continue;
    }
    if (!events || row.turn === null || row.baseEvents === null) {
      nonSceneMomentCount++;
      continue;
    }
    const prefix = events.events.filter(event => event.sequence <= row.baseEvents!).map(event => event.envelope);
    if (!prefix.length || prefix.at(-1)!.sequence !== row.baseEvents) {
      nonSceneMomentCount++;
      continue;
    }
    const state = GameState.fromCanonicalEvents(prefix);
    const roomId = visualRoomForPhase(row.phase as Phase, row.context?.roomId, state.endgameStage ?? undefined);
    if (!roomId) {
      nonSceneMomentCount++;
      continue;
    }
    const alive = state.getAlivePlayerIds();
    const ids = roomId.startsWith("mingle-")
      ? [...new Set([row.speaker, ...(row.audience ?? [])])]
      : [
          ...new Set([
            ...alive,
            ...(roomId === "finals"
              ? selectActiveJury(state.jury, state.getAllPlayers().length).map(member => member.playerId)
              : []),
          ]),
        ];
    if (!ids.includes(row.speaker) || (roomId.startsWith("mingle-") && ids.some(id => !alive.includes(id)))) {
      nonSceneMomentCount++;
      continue;
    }
    const matched = sceneCatalog.scenes
      .filter(
        scene =>
          !("replayHuddleSessionId" in scene && scene.replayHuddleSessionId)
          && scene.roomId === roomId
          && scene.boundarySequence < row.turn!
          && scene.afterDialogueSequence < row.sequence!
          && sameCastIds(ids, scene.participants),
      )
      .at(-1);
    if (matched) {
      addMomentToScene(matched.key, moment.id);
    } else {
      nonSceneMomentCount++;
    }
  }

  return { momentIdsBySceneKey, nonSceneMomentCount };
}

async function mapWerewolfMomentsToScenes(
  db: DrizzleDB,
  gameId: string,
  audience: "mystery" | "omniscient",
  resolvedMoments: readonly ProductionMoment[],
  sceneCatalog: SceneCatalog,
): Promise<{ momentIdsBySceneKey: Map<string, string[]>; nonSceneMomentCount: number }> {
  const permittedScenes = sceneCatalog.scenes.filter(
    scene =>
      audience === "omniscient"
      || ("audience" in scene && scene.audience === "public" && "purpose" in scene && scene.purpose === "village"),
  );
  const events = await readWerewolfNarratedEvents(db, gameId, audience);
  const projection = projectWerewolfProductionWatch(events, audience);
  const watchByCursor = new Map(projection.moments.map(moment => [moment.cursor, moment]));

  const momentIdsBySceneKey = new Map<string, string[]>();
  const addMomentToScene = (sceneKey: string, momentId: string) => {
    const list = momentIdsBySceneKey.get(sceneKey) ?? [];
    list.push(momentId);
    momentIdsBySceneKey.set(sceneKey, list);
  };

  let nonSceneMomentCount = 0;

  for (const moment of resolvedMoments) {
    if (moment.kind === "thinking" || moment.kind === "opening") {
      nonSceneMomentCount++;
      continue;
    }
    const watchMoment = watchByCursor.get(moment.order.anchor);
    if (!watchMoment) {
      nonSceneMomentCount++;
      continue;
    }
    const staging = watchMoment.staging;
    if ((staging.roomId === null && staging.purpose !== "hunt") || (audience === "mystery" && staging.purpose !== "village")) {
      nonSceneMomentCount++;
      continue;
    }
    const participantSet = new Set(staging.participantIds);
    const matched = permittedScenes
      .filter(scene => {
        if (!("purpose" in scene) || scene.purpose !== staging.purpose) return false;
        if (staging.roomId !== null && scene.roomId !== staging.roomId) return false;
        if (scene.boundarySequence > staging.boundary) return false;
        return (
          scene.participants.length === staging.participantIds.length
          && scene.participants.every(p => participantSet.has(p.id))
        );
      })
      .sort((a, b) => b.boundarySequence - a.boundarySequence)[0];
    if (matched) {
      addMomentToScene(matched.key, moment.id);
    } else {
      nonSceneMomentCount++;
    }
  }

  return { momentIdsBySceneKey, nonSceneMomentCount };
}

/**
 * Compute a deterministic pre-flight Visuals + Sparse Audio plan and quote for selected beats.
 * Supports both Influence and Werewolf games using canonical projections only.
 */
export async function planStudioMedia(
  db: DrizzleDB,
  gameIdOrSlug: string,
  request: StudioMediaPlanRequest,
): Promise<StudioMediaPlanResponse> {
  const game = await resolveProductionGame(db, gameIdOrSlug);
  if (game.gameKind === "werewolf" && request.audience === "public") {
    throw new StudioInputError("Werewolf requires Mystery or Omniscient audience");
  }
  if (game.gameKind === "puzzler") {
    if (request.audience !== "public" && request.audience !== "omniscient") {
      throw new StudioInputError("Puzzler requires Public or Omniscient audience");
    }
    if (request.audience === "public" && request.thinking) {
      throw new StudioInputError("Puzzler public audience excludes private thinking");
    }
  } else if (game.gameKind !== "werewolf" && request.audience !== "public") {
    throw new StudioInputError("Influence uses its public audience");
  }

  let catalog: ProductionCatalog;
  let influenceBindings: Readonly<Record<string, string>> = {};
  if (game.gameKind === "werewolf") {
    const source = await buildWerewolfProductionSourceSnapshot(db, game.id, {
      audience: request.audience as "mystery" | "omniscient",
      thinking: request.thinking,
    });
    catalog = source.catalog;
  } else if (game.gameKind === "puzzler") {
    const source = await buildPuzzlerProductionSourceSnapshot(db, game.id, {
      audience: request.audience as "public" | "omniscient",
      thinking: request.thinking,
      allowMaterialize: true,
    });
    catalog = source.catalog;
  } else {
    const source = await buildInfluenceProductionSourceSnapshot(db, game.id, {});
    catalog = source.catalog;
    influenceBindings = source.visual.bindings;
  }

  const effectiveCatalog: ProductionCatalog = request.thinking
    ? catalog
    : { ...catalog, moments: catalog.moments.filter(moment => moment.kind !== "thinking") };

  let resolvedMoments: ProductionMoment[];
  try {
    resolvedMoments = resolveProductionMomentIds(effectiveCatalog, request.momentIds);
  } catch (error) {
    throw new StudioInputError(error instanceof Error ? error.message : "Invalid moment selection");
  }

  const effectiveImageModel: VisualImageModelId = request.imageModel ?? DEFAULT_VISUAL_IMAGE_MODEL;

  const missingScenes: StudioMediaPlanSceneItem[] = [];
  const staleScenes: StudioMediaPlanSceneItem[] = [];
  const activeScenes: StudioMediaPlanSceneItem[] = [];
  const readyScenes: StudioMediaPlanSceneItem[] = [];
  let nonSceneMomentCount = resolvedMoments.length;

  const zeroVisualQuote = estimateVisualSceneQuote({ imageModel: effectiveImageModel, sceneCount: 0 });

  // 1. Visual scene resolution & deduplication (Influence & Werewolf only; Puzzler rooms belong to the competition package)
  if (game.gameKind !== "puzzler") {
    const [sceneCatalog, preparingRows] = await Promise.all([
      readReplayVisualSceneCatalog(db, game.id),
      game.status === "in_progress"
        ? db
            .select({ id: schema.visualScenes.id })
            .from(schema.visualScenes)
            .where(and(eq(schema.visualScenes.gameId, game.id), eq(schema.visualScenes.status, "preparing")))
        : Promise.resolve([]),
    ]);
    const preparingSceneIds = new Set(preparingRows.map(row => row.id));

    const mapped =
      game.gameKind === "werewolf"
        ? await mapWerewolfMomentsToScenes(
            db,
            game.id,
            request.audience as "mystery" | "omniscient",
            resolvedMoments,
            sceneCatalog,
          )
        : await mapInfluenceMomentsToScenes(
            db,
            game.id,
            resolvedMoments,
            sceneCatalog,
            influenceBindings,
          );
    nonSceneMomentCount = mapped.nonSceneMomentCount;

    const referencedScenes = sceneCatalog.scenes.filter(scene => mapped.momentIdsBySceneKey.has(scene.key));
    const referencedSceneIds = referencedScenes.flatMap(scene => (scene.sceneId ? [scene.sceneId] : []));
    const summaries = await readSceneSummariesChunked(db, game.id, referencedSceneIds);

    const missingRaw: CatalogScene[] = [];
    const staleRaw: CatalogScene[] = [];
    const activeRaw: CatalogScene[] = [];
    const readyRaw: CatalogScene[] = [];
    for (const scene of referencedScenes) {
      const summary = scene.sceneId ? summaries.get(scene.sceneId) : undefined;
      const status = classifySceneStatus(scene, game.gameKind, summary, preparingSceneIds);
      if (status === "missing") missingRaw.push(scene);
      else if (status === "stale") staleRaw.push(scene);
      else if (status === "active") activeRaw.push(scene);
      else readyRaw.push(scene);
    }

    const [cachedWolfIds, activeWolfIds] =
      game.gameKind === "werewolf" && (missingRaw.length > 0 || staleRaw.length > 0)
        ? await Promise.all([
            readCachedWolfFormPlayerIds(db, game.id),
            readActiveGameWolfFormPlayerIds(db, game, sceneCatalog),
          ])
        : [new Set<string>(), new Set<string>()];
    const billedWolfIds = new Set<string>([...cachedWolfIds, ...activeWolfIds]);

    const buildBillableSceneItem = (
      scene: CatalogScene,
      status: "missing" | "stale",
    ): StudioMediaPlanSceneItem => {
      const panelCount = visualScenePanelCount(scene.participants.length);
      const newWolfIds = catalogSceneWolfIds(scene).filter(id => !billedWolfIds.has(id));
      for (const id of newWolfIds) billedWolfIds.add(id);
      return {
        key: scene.key,
        previewHash: scene.previewHash,
        sceneId: scene.sceneId,
        roomId: scene.roomId,
        roomName: scene.roomName,
        round: scene.round,
        status,
        momentIds: mapped.momentIdsBySceneKey.get(scene.key)!,
        quote: estimateVisualSceneQuote({
          imageModel: effectiveImageModel,
          sceneCount: 1,
          panelCount,
          uncachedWolfForms: newWolfIds.length,
        }),
      };
    };

    for (const scene of missingRaw) missingScenes.push(buildBillableSceneItem(scene, "missing"));
    for (const scene of staleRaw) staleScenes.push(buildBillableSceneItem(scene, "stale"));
    for (const scene of activeRaw) {
      activeScenes.push({
        key: scene.key,
        previewHash: scene.previewHash,
        sceneId: scene.sceneId,
        roomId: scene.roomId,
        roomName: scene.roomName,
        round: scene.round,
        status: "active",
        momentIds: mapped.momentIdsBySceneKey.get(scene.key)!,
        quote: zeroVisualQuote,
      });
    }
    for (const scene of readyRaw) {
      readyScenes.push({
        key: scene.key,
        previewHash: scene.previewHash,
        sceneId: scene.sceneId,
        roomId: scene.roomId,
        roomName: scene.roomName,
        round: scene.round,
        status: "ready",
        momentIds: mapped.momentIdsBySceneKey.get(scene.key)!,
        quote: zeroVisualQuote,
      });
    }
  }

  const visualsQuote = request.visuals && missingScenes.length > 0
    ? combineCreditQuotes(missingScenes.map(scene => scene.quote))
    : zeroVisualQuote;

  // 2. Speakable audio line resolution
  const [audioSource, existingTracks] = await Promise.all([
    readAudioSource(db, game.id),
    db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, game.id))
      .orderBy(desc(schema.gameAudioTracks.active), desc(schema.gameAudioTracks.createdAt)),
  ]);
  const activeTrack = existingTracks.find(track => track.active) ?? existingTracks[0] ?? null;
  const voices = activeTrack ? await readJson(activeTrack.voices) : await previewGameVoices(db, game.id);

  // Ready clips on active/latest track + reusable ready versions across all game tracks
  const [trackClips, gameReadyVersions] = await Promise.all([
    activeTrack
      ? db
          .select({
            momentId: schema.gameAudioClips.momentId,
            sourceHash: schema.gameAudioClips.sourceHash,
            activeVersionId: schema.gameAudioClips.activeVersionId,
          })
          .from(schema.gameAudioClips)
          .where(eq(schema.gameAudioClips.trackId, activeTrack.id))
      : Promise.resolve([]),
    db
      .select({
        sourceHash: schema.gameAudioClips.sourceHash,
        recipeHash: schema.gameAudioVersions.recipeHash,
      })
      .from(schema.gameAudioVersions)
      .innerJoin(schema.gameAudioClips, eq(schema.gameAudioClips.id, schema.gameAudioVersions.clipId))
      .innerJoin(schema.gameAudioTracks, eq(schema.gameAudioTracks.id, schema.gameAudioClips.trackId))
      .where(eq(schema.gameAudioTracks.gameId, game.id)),
  ]);
  const activeClipByMoment = new Map(trackClips.map(clip => [clip.momentId, clip]));
  const readyPairKeys = new Set(gameReadyVersions.map(row => `${row.sourceHash}:${row.recipeHash}`));

  const linesByStudioMoment = new Map<string, AudioSourceLine[]>();
  for (const line of audioSource.lines) {
    if (!line.audiences.includes(request.audience)) continue;
    if (!request.thinking && line.context.endsWith("thinking")) continue;
    const studioId = line.productionMomentId ?? line.momentId;
    const list = linesByStudioMoment.get(studioId) ?? [];
    list.push(line);
    linesByStudioMoment.set(studioId, list);
  }

  const unvoicedMomentIds: string[] = [];
  const voicedMomentIds: string[] = [];
  const nonSpeakableMomentIds: string[] = [];
  const unvoicedLines: AudioSourceLine[] = [];

  for (const moment of resolvedMoments) {
    const matchedLines = linesByStudioMoment.get(moment.id);
    if (!matchedLines || matchedLines.length === 0) {
      nonSpeakableMomentIds.push(moment.id);
      continue;
    }
    const missingForMoment: AudioSourceLine[] = [];
    for (const line of matchedLines) {
      const sourceHash = audioSourceHash(line);
      const existingClip = activeClipByMoment.get(line.momentId);
      if (existingClip?.activeVersionId && existingClip.sourceHash === sourceHash) {
        continue;
      }
      const voice = voices[line.speakerId ?? "house"];
      if (voice) {
        const recipeHash = sha256StableJson(audioRecipe(line, voice));
        if (readyPairKeys.has(`${sourceHash}:${recipeHash}`)) {
          continue;
        }
      }
      missingForMoment.push(line);
    }
    if (missingForMoment.length === 0) {
      voicedMomentIds.push(moment.id);
    } else {
      unvoicedMomentIds.push(moment.id);
      unvoicedLines.push(...missingForMoment);
    }
  }

  const hasGeminiClips = unvoicedLines.some(
    line => voices[line.speakerId ?? "house"]?.provider === "google",
  );
  const effectiveGeminiDeliveryMode = request.geminiDeliveryMode ?? "standard";
  const audioQuote =
    request.audio && unvoicedLines.length > 0
      ? estimateAudioClipsQuote({
          clips: unvoicedLines.map(line => {
            const voice = voices[line.speakerId ?? "house"]!;
            return {
              characters: audioCharacters(line.synthesisText),
              provider: voice.provider === "google" ? "gemini" : "xai",
              deliveryMode: effectiveGeminiDeliveryMode,
            };
          }),
        })
      : estimateAudioClipsQuote({ clips: [] });

  const totalQuote = combineCreditQuotes([visualsQuote, audioQuote]);

  const planHash = sha256StableJson({
    version: 1,
    gameId: game.id,
    audience: request.audience,
    thinking: request.thinking,
    visuals: request.visuals,
    audio: request.audio,
    momentIds: resolvedMoments.map(moment => moment.id),
    imageModel: request.visuals ? effectiveImageModel : null,
    autoPublishVerified: request.visuals ? Boolean(request.autoPublishVerified) : false,
    geminiDeliveryMode: request.audio && hasGeminiClips ? effectiveGeminiDeliveryMode : null,
    missingScenes: missingScenes.map(scene => ({
      key: scene.key,
      previewHash: scene.previewHash,
      sceneId: scene.sceneId,
      quoteMinMillicredits: scene.quote.minMillicredits,
    })),
    staleScenes: staleScenes.map(scene => ({
      key: scene.key,
      previewHash: scene.previewHash,
      sceneId: scene.sceneId,
      quoteMinMillicredits: scene.quote.minMillicredits,
    })),
    activeScenes: activeScenes.map(scene => ({ key: scene.key, sceneId: scene.sceneId })),
    readyScenes: readyScenes.map(scene => ({ key: scene.key, sceneId: scene.sceneId })),
    unvoicedMomentIds,
    voicedMomentIds,
    totalQuote,
  });

  return {
    planHash,
    momentCount: resolvedMoments.length,
    visuals: {
      requested: request.visuals,
      missingScenes,
      staleScenes,
      activeScenes,
      readyScenes,
      nonSceneMomentCount,
      quote: visualsQuote,
    },
    audio: {
      requested: request.audio,
      unvoicedMomentIds,
      voicedMomentIds,
      nonSpeakableMomentIds,
      activeTrackId: activeTrack?.id ?? null,
      activeTrackStatus: activeTrack?.status ?? null,
      hasGeminiClips,
      quote: audioQuote,
    },
    totalQuote,
  };
}

export interface BatchVisualEnqueueOptions {
  studioSessionId?: string;
  isProducer?: boolean;
  bypassCreditEnforcement?: boolean;
  forceCreditEnforcement?: boolean;
  fixedPrice?: boolean;
  /** Optional lease-ownership fencing check invoked right before each scene admission. */
  onBeforeUnitDispatch?: () => Promise<void>;
  /** Optional transactional lease row fence validated with FOR UPDATE inside each admission tx. */
  leaseFence?: { key: string; token: string };
  /**
   * Optional maximum visual reservation authorized by a validated `planStudioMedia` quote.
   * Rejects the batch with `StudioMediaPlanConflictError` before reserving any credits if an
   * external wolf-form sponsor disappeared after plan validation and drove the required batch
   * price above what the caller confirmed.
   */
  maxAuthorizedVisualMillicredits?: number;
}

function effectiveEnforcedHoldMillicredits(rawHoldMillicredits: number): number {
  return rawHoldMillicredits > 0
    ? Math.max(rawHoldMillicredits, PRO_VIEWER_MIN_BILLABLE_MILLICREDITS)
    : 0;
}

async function assertOperatorCreditHeadroom(
  db: DrizzleDB,
  operatorId: string,
  requiredMillicredits: number,
  options: { isProducer?: boolean; bypassCreditEnforcement?: boolean; forceCreditEnforcement?: boolean },
): Promise<void> {
  if (options.bypassCreditEnforcement) return;
  if (requiredMillicredits <= 0) return;
  const [account] = await db
    .select()
    .from(schema.creditAccounts)
    .where(eq(schema.creditAccounts.userId, operatorId))
    .limit(1);
  if (!account) {
    // Match reserveCreditHold's provisioning policy without mutating credit_accounts on rejection:
    // non-producers without an account default to credit_enforced with 0 available millicredits.
    if (options.isProducer === false || options.forceCreditEnforcement) {
      throw new InsufficientCreditsError(
        `Insufficient credits: 0 mCr available, ${requiredMillicredits} mCr required`,
        { availableMillicredits: 0, requiredMillicredits },
      );
    }
    return;
  }
  const enforceCredits =
    account.billingMode === "credit_enforced"
    || (Boolean(options.forceCreditEnforcement) && account.billingMode === "admin_metered");
  if (!enforceCredits) return;
  if (account.paused) {
    throw new CreditAccountPausedError();
  }
  const available = account.purchasedMillicredits + account.grantMillicredits - account.heldMillicredits;
  if (available < requiredMillicredits) {
    throw new InsufficientCreditsError(
      `Insufficient credits: ${available} mCr available, ${requiredMillicredits} mCr required`,
      { availableMillicredits: available, requiredMillicredits },
    );
  }
}

/**
 * Batch-enqueue visual scene generation/regeneration across multiple canonical scenes in one call.
 * Idempotent per `(requestId, scene.key)` and pre-checks whole-batch credit admission before dispatching.
 */
export async function enqueueBatchVisuals(
  db: DrizzleDB,
  gameIdOrSlug: string,
  operatorId: string,
  request: BatchVisualEnqueueRequest,
  options: BatchVisualEnqueueOptions = {},
): Promise<BatchVisualEnqueueResponse> {
  const game = await resolveProductionGame(db, gameIdOrSlug);
  if (game.gameKind === "puzzler") {
    throw new StudioInputError("Scene image repair is only available for Influence and Werewolf games");
  }
  const catalog = await readReplayVisualSceneCatalog(db, game.id);
  const catalogByKey = new Map(catalog.scenes.map(scene => [scene.key, scene]));

  const queued: BatchVisualQueuedItem[] = [];
  const skipped: BatchVisualSkippedItem[] = [];
  const autoPublishVerified = request.autoPublishVerified ?? false;

  // Pre-load idempotent receipts once so we can verify whole-batch credit headroom before
  // committing and dispatching the first visual job.
  const sceneRequestIds = request.scenes.map(sceneInput => `${request.requestId}:${sceneInput.key.slice(0, 32)}`);
  const existingRequestRows = sceneRequestIds.length > 0
    ? await loadPayloads(
        db
          .select()
          .from(schema.visualMediaRequests)
          .where(
            and(
              eq(schema.visualMediaRequests.gameId, game.id),
              eq(schema.visualMediaRequests.operatorId, operatorId),
              inArray(schema.visualMediaRequests.requestId, sceneRequestIds),
            ),
          ),
      )
    : [];
  const priorByRequestId = new Map(existingRequestRows.map(row => [row.requestId, row]));

  // Exclude scenes with deterministically active visual repairs or preparing original renders
  // (`controlVisualMedia` rejects these as `already_pending` before reserving a credit hold).
  const candidateSceneIds = new Set<string>();
  for (let i = 0; i < request.scenes.length; i++) {
    const sceneInput = request.scenes[i]!;
    const sceneRequestId = sceneRequestIds[i]!;
    if (priorByRequestId.has(sceneRequestId)) continue;
    const catalogScene = catalogByKey.get(sceneInput.key);
    if (!matchesCatalogScene(sceneInput, catalogScene)) continue;
    if (catalogScene.sceneId) candidateSceneIds.add(catalogScene.sceneId);
  }
  const pendingSceneIds = new Set<string>();
  if (candidateSceneIds.size > 0) {
    const candidateIdList = Array.from(candidateSceneIds);
    const [activeJobs, preparingScenes] = await Promise.all([
      db
        .select({ sceneId: schema.visualRepairJobs.sceneId })
        .from(schema.visualRepairJobs)
        .where(
          and(
            eq(schema.visualRepairJobs.gameId, game.id),
            inArray(schema.visualRepairJobs.sceneId, candidateIdList),
            inArray(schema.visualRepairJobs.status, ["queued", "rendering", "verifying"]),
          ),
        ),
      game.status === "in_progress"
        ? db
            .select({ id: schema.visualScenes.id })
            .from(schema.visualScenes)
            .where(
              and(
                eq(schema.visualScenes.gameId, game.id),
                inArray(schema.visualScenes.id, candidateIdList),
                eq(schema.visualScenes.status, "preparing"),
              ),
            )
        : Promise.resolve([]),
    ]);
    for (const row of activeJobs) {
      if (row.sceneId) pendingSceneIds.add(row.sceneId);
    }
    for (const row of preparingScenes) pendingSceneIds.add(row.id);
  }

  const [cachedWolfIds, activeWolfIds] = game.gameKind === "werewolf"
    ? await Promise.all([
        readCachedWolfFormPlayerIds(db, game.id),
        readActiveGameWolfFormPlayerIds(db, game, catalog),
      ])
    : [new Set<string>(), new Set<string>()];
  const headroomWolfIds = new Set<string>([...cachedWolfIds, ...activeWolfIds]);
  let requiredBatchMillicredits = 0;

  for (let i = 0; i < request.scenes.length; i++) {
    const sceneInput = request.scenes[i]!;
    const sceneRequestId = sceneRequestIds[i]!;
    const catalogScene = catalogByKey.get(sceneInput.key);
    if (priorByRequestId.has(sceneRequestId)) {
      // Active/cached coverage is already established by `cachedWolfIds` + `activeWolfIds`;
      // terminal prior receipts whose jobs failed and released holds must NOT suppress wolf charges.
      continue;
    }
    if (!matchesCatalogScene(sceneInput, catalogScene)) continue;
    const effectiveSceneId = catalogScene.sceneId;
    if (effectiveSceneId && pendingSceneIds.has(effectiveSceneId)) {
      continue;
    }

    const panelCount = visualScenePanelCount(catalogScene.participants.length);
    const newWolfIds = catalogSceneWolfIds(catalogScene).filter(id => !headroomWolfIds.has(id));
    for (const id of newWolfIds) headroomWolfIds.add(id);
    const uncachedWolfForms = newWolfIds.length;
    requiredBatchMillicredits += options.fixedPrice
      ? computeFixedVisualSceneMillicredits({
          imageModel: request.imageModel,
          panelCount,
          uncachedWolfForms,
        })
      : effectiveEnforcedHoldMillicredits(
          estimateVisualSceneQuote({
            imageModel: request.imageModel,
            sceneCount: 1,
            panelCount,
            uncachedWolfForms,
            mode: "regenerate",
          }).maxHoldMillicredits,
        );
  }
  if (
    options.maxAuthorizedVisualMillicredits !== undefined
    && requiredBatchMillicredits > options.maxAuthorizedVisualMillicredits
  ) {
    throw new StudioMediaPlanConflictError(
      "Media plan is stale because character form coverage changed before queueing. Re-plan before queueing.",
    );
  }
  if (requiredBatchMillicredits > 0) {
    await assertOperatorCreditHeadroom(db, operatorId, requiredBatchMillicredits, options);
  }

  // Track wolf forms actually funded by cached variants, currently active funded jobs, or newly
  // accepted dispatches in this loop (never trusting terminal or unfunded sibling jobs).
  const dispatchedWolfIds = new Set<string>([...cachedWolfIds, ...activeWolfIds]);
  // Subset of wolf forms authorized and funded by THIS batch itself; if an earlier scene in
  // this batch fails terminally and releases its hold before a later scene acquires the
  // per-game `visual-media` lock, these IDs may be reallocated within the authorized batch price.
  const batchAuthorizedWolfIds = new Set<string>();
  let remainingAuthorizedVisualMc = options.maxAuthorizedVisualMillicredits;

  for (let i = 0; i < request.scenes.length; i++) {
    const sceneInput = request.scenes[i]!;
    const sceneRequestId = sceneRequestIds[i]!;
    const catalogScene = catalogByKey.get(sceneInput.key);

    // Check prior idempotent receipt first so retries after version increments remain idempotent.
    const priorRequest = priorByRequestId.get(sceneRequestId);
    if (priorRequest) {
      const sameSceneId =
        sceneInput.sceneId === undefined
        || sceneInput.sceneId === null
        || priorRequest.sceneId === sceneInput.sceneId;
      const samePreview =
        priorRequest.input.previewKey === sceneInput.key
        && priorRequest.input.previewHash === sceneInput.previewHash
        && priorRequest.input.imageModel === request.imageModel
        && sameSceneId;
      if (!samePreview) {
        skipped.push({
          sceneKey: sceneInput.key,
          code: "request_conflict",
          message: "Request ID was already used with different scene inputs",
        });
        continue;
      }
      const receipt = priorRequest.receipt;
      if (receipt.accepted && receipt.jobId) {
        queued.push({
          sceneKey: sceneInput.key,
          sceneId: priorRequest.sceneId,
          jobId: receipt.jobId,
          version: receipt.version ?? 1,
        });
      } else {
        skipped.push({
          sceneKey: sceneInput.key,
          code: receipt.code,
          message: receipt.message,
        });
      }
      continue;
    }

    if (!matchesCatalogScene(sceneInput, catalogScene)) {
      skipped.push({
        sceneKey: sceneInput.key,
        code: "stale_preview",
        message: "Scene evidence changed. Refresh the scene list before rendering.",
      });
      continue;
    }

    const effectiveSceneId = catalogScene.sceneId;
    if (effectiveSceneId && pendingSceneIds.has(effectiveSceneId)) {
      skipped.push({
        sceneKey: sceneInput.key,
        code: "already_pending",
        message: "A repair is already active for this scene",
      });
      continue;
    }
    const sceneNewWolfIds = catalogSceneWolfIds(catalogScene).filter(id => !dispatchedWolfIds.has(id));
    const scenePanelCount = visualScenePanelCount(catalogScene.participants.length);
    const sceneExpectedReservationMc = options.fixedPrice
      ? computeFixedVisualSceneMillicredits({
          imageModel: request.imageModel,
          panelCount: scenePanelCount,
          uncachedWolfForms: sceneNewWolfIds.length,
        })
      : effectiveEnforcedHoldMillicredits(
          estimateVisualSceneQuote({
            imageModel: request.imageModel,
            sceneCount: 1,
            panelCount: scenePanelCount,
            uncachedWolfForms: sceneNewWolfIds.length,
            mode: "regenerate",
          }).maxHoldMillicredits,
        );
    if (
      remainingAuthorizedVisualMc !== undefined
      && sceneExpectedReservationMc > remainingAuthorizedVisualMc
    ) {
      throw new StudioMediaPlanConflictError(
        "Media plan is stale because character form coverage changed before queueing. Re-plan before queueing.",
      );
    }
    if (options.onBeforeUnitDispatch) {
      await options.onBeforeUnitDispatch();
    }
    if (!effectiveSceneId) {
      try {
        const receipt = await renderMissingReplayScene(
          db,
          game.id,
          operatorId,
          {
            key: sceneInput.key,
            previewHash: sceneInput.previewHash,
            requestId: sceneRequestId,
            ...(request.imageModel ? { imageModel: request.imageModel } : {}),
          },
          {
            studioSessionId: options.studioSessionId,
            autoPublishVerified,
            isProducer: options.isProducer,
            bypassCreditEnforcement: options.bypassCreditEnforcement,
            forceCreditEnforcement: options.forceCreditEnforcement,
            fixedPrice: options.fixedPrice,
            uncachedWolfFormsOverride: sceneNewWolfIds.length,
            fundedWolfPlayerIdsOverride: sceneNewWolfIds,
            authorizedReallocatableWolfIds: Array.from(batchAuthorizedWolfIds),
            leaseFence: options.leaseFence,
          },
        );
        if (receipt.accepted && receipt.jobId) {
          for (const id of sceneNewWolfIds) {
            dispatchedWolfIds.add(id);
            batchAuthorizedWolfIds.add(id);
          }
          if (remainingAuthorizedVisualMc !== undefined) {
            remainingAuthorizedVisualMc = Math.max(
              0,
              remainingAuthorizedVisualMc - sceneExpectedReservationMc,
            );
          }
          const [jobRow] = await db
            .select({ sceneId: schema.visualRepairJobs.sceneId })
            .from(schema.visualRepairJobs)
            .where(eq(schema.visualRepairJobs.id, receipt.jobId))
            .limit(1);
          queued.push({
            sceneKey: sceneInput.key,
            sceneId: jobRow?.sceneId ?? null,
            jobId: receipt.jobId,
            version: receipt.version ?? 1,
          });
        } else {
          skipped.push({
            sceneKey: sceneInput.key,
            code: receipt.code,
            message: receipt.message,
          });
        }
      } catch (error) {
        if (error instanceof ReplayVisualError) {
          skipped.push({
            sceneKey: sceneInput.key,
            code: error.code,
            message: error.message,
          });
          continue;
        }
        if (
          queued.length > 0
          && (error instanceof InsufficientCreditsError || error instanceof CreditAccountPausedError)
        ) {
          skipped.push({
            sceneKey: sceneInput.key,
            code: error instanceof CreditAccountPausedError ? "account_paused" : "insufficient_credits",
            message: error.message,
          });
          continue;
        }
        throw error;
      }
      continue;
    }

    const [latestJob] = await db
      .select({ maxVersion: sql<number | null>`MAX(${schema.visualRepairJobs.version})` })
      .from(schema.visualRepairJobs)
      .where(
        and(
          eq(schema.visualRepairJobs.gameId, game.id),
          eq(schema.visualRepairJobs.sceneId, effectiveSceneId),
        ),
      );
    const expectedVersion = latestJob?.maxVersion ?? 0;

    try {
      const receipt = await controlVisualMedia(
        db,
        game.id,
        operatorId,
        {
          requestId: sceneRequestId,
          sceneId: effectiveSceneId,
          expectedVersion,
          action: "regenerate",
          ...(request.imageModel ? { imageModel: request.imageModel } : {}),
          previewKey: sceneInput.key,
          previewHash: sceneInput.previewHash,
        },
        {
          studioSessionId: options.studioSessionId,
          autoPublishVerified,
          isProducer: options.isProducer,
          bypassCreditEnforcement: options.bypassCreditEnforcement,
          forceCreditEnforcement: options.forceCreditEnforcement,
          fixedPrice: options.fixedPrice,
          uncachedWolfFormsOverride: sceneNewWolfIds.length,
          fundedWolfPlayerIdsOverride: sceneNewWolfIds,
          authorizedReallocatableWolfIds: Array.from(batchAuthorizedWolfIds),
          leaseFence: options.leaseFence,
        },
      );
      if (receipt.accepted && receipt.jobId) {
        for (const id of sceneNewWolfIds) {
          dispatchedWolfIds.add(id);
          batchAuthorizedWolfIds.add(id);
        }
        if (remainingAuthorizedVisualMc !== undefined) {
          remainingAuthorizedVisualMc = Math.max(
            0,
            remainingAuthorizedVisualMc - sceneExpectedReservationMc,
          );
        }
        queued.push({
          sceneKey: sceneInput.key,
          sceneId: effectiveSceneId,
          jobId: receipt.jobId,
          version: receipt.version ?? expectedVersion + 1,
        });
      } else {
        skipped.push({
          sceneKey: sceneInput.key,
          code: receipt.code,
          message: receipt.message,
        });
      }
    } catch (error) {
      if (
        queued.length > 0
        && (error instanceof InsufficientCreditsError || error instanceof CreditAccountPausedError)
      ) {
        skipped.push({
          sceneKey: sceneInput.key,
          code: error instanceof CreditAccountPausedError ? "account_paused" : "insufficient_credits",
          message: error.message,
        });
        continue;
      }
      throw error;
    }
  }

  const sessionSpend = options.studioSessionId
    ? await readStudioSessionSpend(db, operatorId, options.studioSessionId)
    : undefined;

  return {
    queued,
    skipped,
    ...(sessionSpend ? { sessionSpend } : {}),
  };
}

/**
 * Re-validate `planHash` and dispatch batch visuals and/or sparse audio generation atomically.
 * Throws `StudioMediaPlanConflictError` (409) when the plan is stale so quoted costs never drift.
 * Pre-admits combined visual + audio credit headroom and audio-track readiness before dispatching
 * paid jobs, and preserves accepted visual receipts if a concurrent race prevents later audio admission.
 */
export async function enqueueStudioMedia(
  db: DrizzleDB,
  gameIdOrSlug: string,
  operatorId: string,
  request: StudioMediaEnqueueRequest,
  options: {
    studioSessionId?: string;
    isProducer?: boolean;
    bypassCreditEnforcement?: boolean;
    forceCreditEnforcement?: boolean;
    fixedPrice?: boolean;
    allowResetInterruptedClips?: boolean;
    onBeforeUnitDispatch?: () => Promise<void>;
    /** Optional hook invoked immediately after `planHash` validation and before batch admission. */
    onAfterPlanValidated?: () => Promise<void>;
    leaseFence?: { key: string; token: string };
  } = {},
): Promise<StudioMediaEnqueueResponse> {
  const game = await resolveProductionGame(db, gameIdOrSlug);
  const currentPlan = await planStudioMedia(db, game.id, {
    momentIds: request.momentIds,
    audience: request.audience,
    thinking: request.thinking,
    visuals: request.visuals,
    audio: request.audio,
    ...(request.imageModel !== undefined ? { imageModel: request.imageModel } : {}),
    ...(request.geminiDeliveryMode !== undefined ? { geminiDeliveryMode: request.geminiDeliveryMode } : {}),
    ...(request.autoPublishVerified !== undefined ? { autoPublishVerified: request.autoPublishVerified } : {}),
  });

  if (currentPlan.planHash !== request.planHash) {
    throw new StudioMediaPlanConflictError(
      "Media plan is stale because scene or audio state changed. Re-plan before queueing.",
    );
  }
  if (options.onAfterPlanValidated) {
    await options.onAfterPlanValidated();
  }

  const targetScenes = request.visuals
    ? [
        ...currentPlan.visuals.missingScenes,
        ...(request.includeStaleVisuals ? currentPlan.visuals.staleScenes : []),
      ]
    : [];
  const willQueueAudio = request.audio && currentPlan.audio.unvoicedMomentIds.length > 0;

  // Pre-flight admission: validate audio readiness, exact replay identity, and combined visual + audio
  // credit headroom BEFORE committing or dispatching any visual scene job.
  let requiredAudioMillicredits = 0;
  if (willQueueAudio) {
    const audioPreflight = await preflightSparseAudioGenerate(db, game.id, operatorId, {
      requestId: request.requestId,
      coverage: "partial",
      momentIds: currentPlan.audio.unvoicedMomentIds,
      audience: request.audience,
      thinking: request.thinking,
      geminiDeliveryMode: request.geminiDeliveryMode ?? "standard",
      studioSessionId: options.studioSessionId,
      isProducer: options.isProducer,
      bypassCreditEnforcement: options.bypassCreditEnforcement,
      forceCreditEnforcement: options.forceCreditEnforcement,
      fixedPrice: options.fixedPrice,
      allowResetInterruptedClips: options.allowResetInterruptedClips,
    });
    requiredAudioMillicredits = audioPreflight.hasExactReplayHold
      ? 0
      : options.fixedPrice
        ? computeFixedAudioUpgradeMillicredits(audioPreflight.requiredMinMillicredits)
        : effectiveEnforcedHoldMillicredits(audioPreflight.requiredRawHoldMillicredits);
  }

  let requiredVisualMillicredits = 0;
  let validatedPlanVisualMillicredits = 0;
  if (targetScenes.length > 0) {
    for (const scene of targetScenes) {
      validatedPlanVisualMillicredits += options.fixedPrice
        ? computeFixedPlayerUpgradeCredits(scene.quote.minMillicredits) * MILLICREDITS_PER_CREDIT
        : effectiveEnforcedHoldMillicredits(scene.quote.maxHoldMillicredits);
    }
    const sceneRequestIds = targetScenes.map(scene => `${request.requestId}:${scene.key.slice(0, 32)}`);
    const existingVisualRequests = await loadPayloads(
      db
        .select()
        .from(schema.visualMediaRequests)
        .where(
          and(
            eq(schema.visualMediaRequests.gameId, game.id),
            eq(schema.visualMediaRequests.operatorId, operatorId),
            inArray(schema.visualMediaRequests.requestId, sceneRequestIds),
          ),
        ),
    );
    if (existingVisualRequests.length === 0) {
      requiredVisualMillicredits = validatedPlanVisualMillicredits;
    } else {
      // Partial retry: re-allocate uncached wolf forms across only non-existing scenes using live
      // cached variants + active funded jobs (never crediting terminal failed receipts whose holds released).
      const priorByReqId = new Map(existingVisualRequests.map(row => [row.requestId, row]));
      const catalog = await readReplayVisualSceneCatalog(db, game.id);
      const catalogByKey = new Map(catalog.scenes.map(scene => [scene.key, scene]));
      const [cachedWolfIds, activeWolfIds] = game.gameKind === "werewolf"
        ? await Promise.all([
            readCachedWolfFormPlayerIds(db, game.id),
            readActiveGameWolfFormPlayerIds(db, game, catalog),
          ])
        : [new Set<string>(), new Set<string>()];
      const billedWolfIds = new Set<string>([...cachedWolfIds, ...activeWolfIds]);
      for (let i = 0; i < targetScenes.length; i++) {
        const scene = targetScenes[i]!;
        const reqId = sceneRequestIds[i]!;
        if (priorByReqId.has(reqId)) continue;
        const catalogScene = catalogByKey.get(scene.key);
        const panelCount = catalogScene ? visualScenePanelCount(catalogScene.participants.length) : 1;
        const newWolfIds = catalogScene
          ? catalogSceneWolfIds(catalogScene).filter(id => !billedWolfIds.has(id))
          : [];
        for (const id of newWolfIds) billedWolfIds.add(id);
        requiredVisualMillicredits += options.fixedPrice
          ? computeFixedVisualSceneMillicredits({
              imageModel: request.imageModel,
              panelCount,
              uncachedWolfForms: newWolfIds.length,
            })
          : effectiveEnforcedHoldMillicredits(
              estimateVisualSceneQuote({
                imageModel: request.imageModel,
                sceneCount: 1,
                panelCount,
                uncachedWolfForms: newWolfIds.length,
                mode: "regenerate",
              }).maxHoldMillicredits,
            );
      }
      if (requiredVisualMillicredits > validatedPlanVisualMillicredits) {
        throw new StudioMediaPlanConflictError(
          "Media plan is stale because character form coverage changed before queueing. Re-plan before queueing.",
        );
      }
    }
  }

  await assertOperatorCreditHeadroom(
    db,
    operatorId,
    requiredVisualMillicredits + requiredAudioMillicredits,
    options,
  );

  const queuedVisualJobs: StudioMediaEnqueueVisualJobItem[] = [];
  const skippedVisualScenes: StudioMediaEnqueueSkippedSceneItem[] = [];

  if (targetScenes.length > 0) {
    const batchResult = await enqueueBatchVisuals(
      db,
      game.id,
      operatorId,
      {
        requestId: request.requestId,
        scenes: targetScenes.map(scene => ({
          key: scene.key,
          previewHash: scene.previewHash,
          sceneId: scene.sceneId,
        })),
        ...(request.imageModel !== undefined ? { imageModel: request.imageModel } : {}),
        autoPublishVerified: request.autoPublishVerified ?? false,
      },
      {
        studioSessionId: options.studioSessionId,
        isProducer: options.isProducer,
        bypassCreditEnforcement: options.bypassCreditEnforcement,
        forceCreditEnforcement: options.forceCreditEnforcement,
        fixedPrice: options.fixedPrice,
        onBeforeUnitDispatch: options.onBeforeUnitDispatch,
        leaseFence: options.leaseFence,
        maxAuthorizedVisualMillicredits: validatedPlanVisualMillicredits,
      },
    );
    for (const item of batchResult.queued) {
      queuedVisualJobs.push({
        sceneKey: item.sceneKey,
        sceneId: item.sceneId,
        jobId: item.jobId,
        status: "queued",
      });
    }
    for (const item of batchResult.skipped) {
      skippedVisualScenes.push({
        sceneKey: item.sceneKey,
        reason: item.message,
      });
    }
  }

  let audioTrackId: string | null = currentPlan.audio.activeTrackId;
  let audioCoverage: StudioMediaEnqueueResponse["audioCoverage"] = null;
  let audioQueuedClipCount = 0;
  let audioError: StudioMediaEnqueueAudioError | undefined;

  if (willQueueAudio) {
    if (options.onBeforeUnitDispatch) {
      await options.onBeforeUnitDispatch();
    }
    try {
      const audioResult = await queueSparseAudioGenerate(db, game.id, operatorId, {
        requestId: request.requestId,
        coverage: "partial",
        momentIds: currentPlan.audio.unvoicedMomentIds,
        audience: request.audience,
        thinking: request.thinking,
        geminiDeliveryMode: request.geminiDeliveryMode ?? "standard",
        studioSessionId: options.studioSessionId,
        isProducer: options.isProducer,
        bypassCreditEnforcement: options.bypassCreditEnforcement,
        forceCreditEnforcement: options.forceCreditEnforcement,
        fixedPrice: options.fixedPrice,
        allowResetInterruptedClips: options.allowResetInterruptedClips,
        leaseFence: options.leaseFence,
      });
      audioTrackId = audioResult.trackId;
      audioCoverage = audioResult.coverage;
      audioQueuedClipCount = audioResult.queuedClipCount;
    } catch (error) {
      if (
        queuedVisualJobs.length > 0
        && (error instanceof InsufficientCreditsError
          || error instanceof CreditAccountPausedError
          || error instanceof AudioTrackConflict)
      ) {
        audioError =
          error instanceof InsufficientCreditsError
            ? {
                code: "insufficient_credits",
                message: error.message,
                availableMillicredits: error.availableMillicredits,
                requiredMillicredits: error.requiredMillicredits,
              }
            : error instanceof CreditAccountPausedError
              ? { code: "account_paused", message: error.message }
              : { code: "conflict", message: error.message };
      } else {
        throw error;
      }
    }
  }

  const sessionSpend = options.studioSessionId
    ? await readStudioSessionSpend(db, operatorId, options.studioSessionId)
    : undefined;

  return {
    queuedVisualJobs,
    skippedVisualScenes,
    audioTrackId,
    audioCoverage,
    audioQueuedClipCount,
    ...(audioError ? { audioError } : {}),
    ...(sessionSpend ? { sessionSpend } : {}),
  };
}
