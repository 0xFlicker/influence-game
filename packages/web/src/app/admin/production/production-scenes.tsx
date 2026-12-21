"use client";
/* eslint-disable @next/next/no-img-element -- The inspector compares exact original media. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { ProductionMoment } from "@influence/engine/production-moments";
import { isActiveStudioTaskStatus, type StudioTaskItem } from "@influence/engine/production-studio-contracts";
import { DEFAULT_VISUAL_IMAGE_MODEL, VISUAL_IMAGE_MODEL_OPTIONS, type VisualImageModelId } from "@influence/engine/visual-mode";
import { usePermissions } from "@/hooks/use-permissions";
import type { ExportCue } from "@/lib/replay-export/cues";
import { productionGameRoot, type LoadedProductionSource, type ProductionLibraryGame } from "@/lib/production-studio";
import { RefreshIcon } from "@/components/studio/studio-icons";
import { useAdminRead, useAdminSession } from "../admin-session";
import { useMissingProductionScene, ReconcileAttempt } from "../production-recovery-tools";
import { SceneRepairPanel, isActiveMediaJob, type MediaRecords, type MediaAttempt, type MediaJob, type MediaVersion } from "../games/[id]/visual/scene-repair-panel";
import { EvidenceImage } from "../games/[id]/visual/visual-operations";
import { StudioSelect } from "./studio-select";
import styles from "./studio.module.css";

export interface SceneSummary {
  key: string;
  previewHash: string;
  sceneId: string | null;
  roomId: string;
  roomName: string;
  round: number | null;
  boundarySequence: number;
  afterDialogueSequence: number | null;
  participants: { id: string; name: string }[];
  available: boolean;
  originalFailed: boolean;
  purpose?: string;
  audience?: string;
  latestVersion: number | null;
  publishedVersion: number | null;
  activeJob: { id: string; status: string; step: string; version: number } | null;
  attention: boolean;
}

interface SceneIndex {
  gameId: string;
  items: SceneSummary[];
  nextOffset: number | null;
  total: number;
}

interface SceneDetail {
  scene: SceneSummary;
  visualImageModel?: VisualImageModelId;
  media: MediaRecords;
  attempts: (MediaAttempt & { imageEvidenceUrl?: string })[];
  pages: {
    nextVersionOffset: number | null;
    nextJobOffset: number | null;
    nextPublicationOffset: number | null;
    nextRequestOffset: number | null;
    nextAttemptOffset: number | null;
  };
}

export interface CursorSceneContext {
  sceneId: string | null;
  roomId: string | null;
  roomLabel: string | null;
  round: number | null;
  eventSequence: number | null;
  transcriptSequence: number | null;
  werewolfCursor: number | null;
  participantIds: readonly string[];
  actorId: string | null;
  isDiary: boolean;
  isHuddle: boolean;
  purpose: string | null;
}

export type SceneStatusTone = "published" | "candidate" | "active" | "failed" | "missing";

export interface ResolvedSceneStatus {
  label: string;
  tone: SceneStatusTone;
  active: boolean;
  hasUnpublishedCandidate: boolean;
  candidateVersion: number | null;
  step?: string;
}

function inferInfluenceRoomId(phase?: string | null, chapterRoomId?: string | null): string | null {
  if (chapterRoomId) {
    if (/^[1-5]$/.test(chapterRoomId)) return `mingle-${chapterRoomId}`;
    if (["lobby", "tribunal", "finals", "diary", "mingle-1", "mingle-2", "mingle-3", "mingle-4", "mingle-5"].includes(chapterRoomId)) {
      return chapterRoomId;
    }
  }
  switch (phase) {
    case "LOBBY":
    case "PLEA":
      return "lobby";
    case "ACCUSATION":
    case "DEFENSE":
      return "tribunal";
    case "OPENING_STATEMENTS":
    case "JURY_QUESTIONS":
    case "CLOSING_ARGUMENTS":
      return "finals";
    case "DIARY_ROOM":
      return "diary";
    default:
      return null;
  }
}

function inferWerewolfPurpose(phase?: string | null, entryKind?: string | null): string | null {
  if (entryKind === "night" || phase === "NIGHT_RESOLVE" || phase === "HUNT") return "hunt";
  if (phase === "PACK" || phase === "NIGHT" || entryKind === "proposal") return "pack";
  if (phase === "DAY" || phase === "VOTE" || phase === "VILLAGE" || entryKind === "discussion" || entryKind === "conversation") {
    return "village";
  }
  return null;
}

/** Extract canonical cursor scene context from the inspected/active moment and its cue. */
export function extractCursorSceneContext(
  moment: ProductionMoment | undefined,
  cue: ExportCue | undefined,
): CursorSceneContext | null {
  if (!moment && !cue) return null;
  const picture = cue?.picture;
  const chapter = moment?.chapter;

  let sceneId: string | null = null;
  let roomId: string | null = null;
  let roomLabel: string | null = null;
  let round: number | null = chapter?.index ?? null;
  let participantIds: readonly string[] = [];
  let actorId: string | null = moment?.actorId ?? cue?.speech?.speakerId ?? null;
  let isDiary = chapter?.phase === "DIARY_ROOM";
  let isHuddle = Boolean(chapter?.huddleSessionId) || (cue?.source.kind === "influence" && Boolean(cue.source.huddleSessionId));
  let purpose: string | null = null;

  const eventSequence = cue?.source.kind === "influence" ? cue.source.eventSequence : null;
  const transcriptSequence = cue?.source.kind === "influence" ? (cue.source.transcriptSequence ?? null) : null;
  const werewolfCursor = cue?.source.kind === "werewolf" ? cue.source.cursor : null;

  if (picture?.kind === "influence") {
    if (round === null && picture.cue.source !== "opening") round = picture.cue.round;
    const beat = picture.beat;
    if (beat?.kind === "scene") {
      sceneId = beat.sceneId;
      roomId = beat.roomId;
      roomLabel = beat.roomLabel ?? null;
    } else if (beat?.kind === "diary-highlight") {
      sceneId = beat.scene?.id ?? null;
      roomId = "diary";
      isDiary = true;
      actorId = beat.player.id;
      participantIds = [beat.player.id];
    } else if (beat?.kind === "portrait-room") {
      participantIds = beat.participants.map((p) => p.id);
      roomLabel = beat.roomLabel ?? null;
      if (isHuddle) {
        roomId = "mingle-5";
      } else if (beat.roomNumber !== null && beat.roomNumber >= 1 && beat.roomNumber <= 5) {
        roomId = `mingle-${beat.roomNumber}`;
      } else {
        const cuePhase = picture.cue.source !== "opening" ? picture.cue.phase : null;
        roomId = inferInfluenceRoomId(chapter?.phase ?? cuePhase, chapter?.roomId);
      }
    } else if (beat?.kind === "portrait") {
      actorId = beat.player.id;
      if (beat.purpose === "Diary") isDiary = true;
      roomId = isDiary ? "diary" : inferInfluenceRoomId(chapter?.phase, chapter?.roomId);
    } else if (beat?.kind === "alliance-introduction") {
      isHuddle = true;
      roomId = "mingle-5";
      participantIds = beat.participants.map((p) => p.id);
      roomLabel = beat.allianceName;
    } else {
      const cuePhase = picture.cue.source !== "opening" ? picture.cue.phase : null;
      roomId = inferInfluenceRoomId(chapter?.phase ?? cuePhase, chapter?.roomId);
    }
  } else if (picture?.kind === "thinking") {
    sceneId = picture.scene?.id ?? null;
    actorId = picture.actor.id;
    if (picture.diaryFraming) isDiary = true;
    roomLabel = picture.sceneRoomLabel ?? picture.room?.label ?? null;
    if (picture.gameKind === "werewolf") {
      purpose = inferWerewolfPurpose(chapter?.phase, null);
      roomId = picture.scene?.roomId ?? (purpose === "pack" ? "mingle-1" : purpose === "hunt" ? "mingle-2" : purpose === "village" ? "lobby" : null);
      participantIds = picture.room?.players.map((p) => p.id) ?? [picture.actor.id];
    } else if (isDiary) {
      roomId = "diary";
      participantIds = [picture.actor.id];
    } else {
      participantIds = picture.room?.players.map((p) => p.id) ?? [picture.actor.id];
      if (picture.scene?.roomId) {
        roomId = picture.scene.roomId;
      } else if (isHuddle) {
        roomId = "mingle-5";
      } else if (picture.room?.number !== null && picture.room?.number !== undefined && picture.room.number >= 1 && picture.room.number <= 5) {
        roomId = `mingle-${picture.room.number}`;
      } else {
        roomId = inferInfluenceRoomId(chapter?.phase, chapter?.roomId);
      }
    }
  } else if (picture?.kind === "werewolf") {
    sceneId = picture.scene?.id ?? null;
    const wm = picture.cue.moment;
    if (round === null) round = wm.snapshot.day;
    const entryKind = wm.entry.kind;
    purpose = inferWerewolfPurpose(chapter?.phase, entryKind);
    if (wm.entry.kind === "night" && !picture.cue.nightAction && (wm.entry.killedId || wm.entry.snipeKilledId)) {
      purpose = "hunt";
    }
    roomId = picture.scene?.roomId ?? (purpose === "pack" ? "mingle-1" : purpose === "hunt" ? "mingle-2" : purpose === "village" ? "lobby" : null);
    participantIds = wm.snapshot.players.filter((p) => p.alive).map((p) => p.id);
  } else if (chapter) {
    roomId = isDiary ? "diary" : isHuddle ? "mingle-5" : inferInfluenceRoomId(chapter.phase, chapter.roomId);
  }

  return {
    sceneId,
    roomId,
    roomLabel,
    round,
    eventSequence,
    transcriptSequence,
    werewolfCursor,
    participantIds,
    actorId,
    isDiary,
    isHuddle,
    purpose,
  };
}

function sameParticipantSet(sceneParticipants: readonly { id: string }[], cursorIds: readonly string[]): boolean {
  if (cursorIds.length === 0 || sceneParticipants.length !== cursorIds.length) return false;
  const set = new Set(cursorIds);
  return sceneParticipants.every((person) => set.has(person.id));
}

function isHuddleScene(scene: SceneSummary): boolean {
  return Boolean(scene.roomName?.startsWith("Alliance huddle"));
}

function pickNearestBySequence(
  candidates: readonly SceneSummary[],
  sequence: number | null,
  round: number | null,
  participantIds: readonly string[],
  actorId: string | null,
): SceneSummary | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  let best: SceneSummary | null = null;
  let bestScore = -Infinity;

  for (const scene of candidates) {
    let score = 0;
    if (round !== null && scene.round === round) score += 200;
    else if (round !== null && scene.round !== null) {
      score -= Math.abs(scene.round - round) * 40;
    }

    if (sameParticipantSet(scene.participants, participantIds)) score += 120;
    else if (actorId && scene.participants.some((p) => p.id === actorId)) score += 45;

    if (sequence !== null && scene.afterDialogueSequence !== null) {
      const diff = sequence - scene.afterDialogueSequence;
      if (diff >= 0) {
        // Prefer the latest scene boundary established at or just before this beat
        score += 100 - Math.min(99, diff * 0.1);
      } else {
        score -= 50 + Math.min(99, Math.abs(diff) * 0.1);
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = scene;
    }
  }

  return best;
}

/**
 * Lock onto the exact SceneSummary for the current playhead/cursor beat — works for BOTH
 * generated scenes (exact sceneId) AND missing scenes (sceneId === null) via roomId,
 * diary/huddle identity, cast, round, and dialogue/boundary sequence.
 */
export function matchCursorScene(
  scenes: readonly SceneSummary[],
  cursor: CursorSceneContext | null | undefined,
): SceneSummary | null {
  if (!cursor || scenes.length === 0) return null;

  // 1. Exact generated sceneId match
  if (cursor.sceneId) {
    const exact = scenes.find((scene) => scene.sceneId === cursor.sceneId);
    if (exact) return exact;
  }

  // 2. Diary Room match (1 chair scene per player per game, even when sceneId === null)
  if (cursor.isDiary || cursor.roomId === "diary") {
    const diaryScenes = scenes.filter((scene) => scene.roomId === "diary");
    if (diaryScenes.length > 0) {
      if (cursor.actorId) {
        const byPlayer = diaryScenes.filter((scene) =>
          scene.participants.some((person) => person.id === cursor.actorId),
        );
        if (byPlayer.length > 0) {
          return pickNearestBySequence(byPlayer, cursor.transcriptSequence, cursor.round, cursor.participantIds, cursor.actorId);
        }
      }
      return pickNearestBySequence(diaryScenes, cursor.transcriptSequence, cursor.round, cursor.participantIds, cursor.actorId);
    }
  }

  // 3. Werewolf purpose/room match
  if (cursor.werewolfCursor !== null || cursor.purpose !== null) {
    const byPurpose = cursor.purpose
      ? scenes.filter((scene) => scene.purpose === cursor.purpose)
      : [];
    const byRoom = cursor.roomId
      ? scenes.filter((scene) => scene.roomId === cursor.roomId)
      : [];
    const pool = byPurpose.length > 0 ? byPurpose : byRoom;
    if (pool.length > 0) {
      return pickNearestBySequence(pool, cursor.werewolfCursor, cursor.round, cursor.participantIds, cursor.actorId);
    }
  }

  // 4. Influence Alliance Huddle match
  if (cursor.isHuddle) {
    const huddles = scenes.filter(isHuddleScene);
    if (huddles.length > 0) {
      const castMatches = huddles.filter((scene) => sameParticipantSet(scene.participants, cursor.participantIds));
      const pool = castMatches.length > 0 ? castMatches : huddles;
      return pickNearestBySequence(pool, cursor.transcriptSequence, cursor.round, cursor.participantIds, cursor.actorId);
    }
  }

  // 5. RoomId match (Lobby, Mingle 1-5, Tribunal, Finals — including missing scenes!)
  if (cursor.roomId) {
    const exactRoom = scenes.filter((scene) => scene.roomId === cursor.roomId && (!isHuddleScene(scene) || cursor.isHuddle));
    if (exactRoom.length > 0) {
      return pickNearestBySequence(
        exactRoom,
        cursor.transcriptSequence ?? cursor.eventSequence,
        cursor.round,
        cursor.participantIds,
        cursor.actorId,
      );
    }
  }

  // 6. Nearest scene by round/actor fallback (e.g. non-room beat like Ballot/Result)
  if (cursor.round !== null) {
    const sameRound = scenes.filter((scene) => scene.round === cursor.round);
    if (sameRound.length > 0) {
      return pickNearestBySequence(
        sameRound,
        cursor.transcriptSequence ?? cursor.eventSequence ?? cursor.werewolfCursor,
        cursor.round,
        cursor.participantIds,
        cursor.actorId,
      );
    }
  }

  return null;
}

/** Resolve either a catalog scene.key OR a visual_scenes sceneId (e.g. from Task Drawer jump). */
export function resolveSceneRef(
  scenes: readonly SceneSummary[],
  ref: string | null | undefined,
): SceneSummary | null {
  if (!ref) return null;
  return scenes.find((scene) => scene.key === ref || (scene.sceneId !== null && scene.sceneId === ref)) ?? null;
}

export function staticRoomPlateUrl(
  gameKind: "influence" | "werewolf" | "puzzler",
  roomId: string | undefined,
  purpose?: string,
): string | null {
  if (!roomId || gameKind === "puzzler") return null;
  if (gameKind === "werewolf") {
    if (purpose === "pack" || purpose === "hunt" || roomId === "mingle-1" || roomId === "mingle-2") {
      return "/visual/werewolf/rooms-v1/pack-lair.webp";
    }
    if (purpose === "village" || roomId === "lobby") {
      return "/visual/werewolf/rooms-v1/village-hall.webp";
    }
    return null;
  }
  switch (roomId) {
    case "lobby":
    case "mingle-1":
    case "mingle-2":
    case "mingle-3":
    case "mingle-4":
    case "mingle-5":
    case "diary":
      return `/visual/influence/rooms-v1/${roomId}.jpg`;
    case "tribunal":
      return "/visual/influence/rooms-v1/council.jpg";
    case "finals":
      return "/visual/influence/rooms-v1/empower.jpg";
    default:
      return null;
  }
}

export function findSceneTask(
  scene: SceneSummary,
  tasks: readonly StudioTaskItem[] | undefined,
): StudioTaskItem | undefined {
  if (!tasks || tasks.length === 0) return undefined;
  return tasks.find((task) => {
    if (task.kind !== "visual_scene") return false;
    if (task.target.sceneKey && (task.target.sceneKey === scene.key || (scene.sceneId && task.target.sceneKey === scene.sceneId))) {
      return true;
    }
    if (scene.activeJob && task.target.jobId === scene.activeJob.id) {
      return true;
    }
    return false;
  });
}

export function resolveSceneStatus(
  scene: SceneSummary,
  detailJobs: readonly MediaJob[] | undefined,
  detailVersions: readonly MediaVersion[] | undefined,
  detailPublications: readonly { versionId: string }[] | undefined,
  matchingTask: StudioTaskItem | undefined,
): ResolvedSceneStatus {
  const activeDetailJob = detailJobs?.find(isActiveMediaJob);
  const activeSummaryJob =
    scene.activeJob && ["queued", "rendering", "verifying"].includes(scene.activeJob.status)
      ? scene.activeJob
      : null;
  const activeTask = matchingTask && isActiveStudioTaskStatus(matchingTask.status) ? matchingTask : undefined;

  const latestVersion = detailVersions?.[0]?.version ?? scene.latestVersion ?? null;
  const publishedVersion = scene.publishedVersion ?? null;
  const published =
    Boolean(detailPublications && detailPublications.length > 0) ||
    publishedVersion !== null ||
    Boolean(scene.available);
  const hasUnpublishedCandidate =
    latestVersion !== null && (publishedVersion === null ? !published || latestVersion > 0 : latestVersion > publishedVersion);

  if (activeDetailJob || activeSummaryJob || activeTask) {
    const rawStatus = activeDetailJob?.status ?? activeSummaryJob?.status ?? activeTask?.status ?? "running";
    const step = activeDetailJob?.step ?? activeSummaryJob?.step ?? activeTask?.progress.step ?? undefined;
    const label =
      rawStatus === "queued"
        ? "Queued"
        : rawStatus === "verifying"
          ? "Verifying"
          : "Rendering";
    return {
      label,
      tone: "active",
      active: true,
      hasUnpublishedCandidate,
      candidateVersion: latestVersion,
      step,
    };
  }

  if (published) {
    return {
      label: "Published",
      tone: "published",
      active: false,
      hasUnpublishedCandidate,
      candidateVersion: latestVersion,
    };
  }

  if (latestVersion !== null || (detailVersions && detailVersions.length > 0)) {
    return {
      label: "Candidate ready",
      tone: "candidate",
      active: false,
      hasUnpublishedCandidate: true,
      candidateVersion: latestVersion,
    };
  }

  const latestJob = detailJobs?.[0];
  if (
    latestJob?.status === "failed" ||
    latestJob?.status === "needs_reconciliation" ||
    scene.originalFailed ||
    matchingTask?.status === "failed" ||
    matchingTask?.status === "needs_reconciliation"
  ) {
    return {
      label: "Failed",
      tone: "failed",
      active: false,
      hasUnpublishedCandidate: false,
      candidateVersion: null,
    };
  }

  return {
    label: "Missing",
    tone: "missing",
    active: false,
    hasUnpublishedCandidate: false,
    candidateVersion: null,
  };
}

/** Reads are bounded to one scene; repair, review and publication retain their existing owner. */
export function ProductionSceneInspector({
  game,
  source,
  audience,
  contextSceneId,
  cursorContext,
  tasks,
  pinnedSceneRequest,
  onOpenGameTools,
}: {
  game: ProductionLibraryGame;
  source?: LoadedProductionSource;
  audience: "public" | "mystery" | "omniscient";
  contextSceneId?: string | null;
  cursorContext?: CursorSceneContext | null;
  tasks?: readonly StudioTaskItem[];
  pinnedSceneRequest?: { ref: string; seq: number } | null;
  onOpenGameTools: () => void;
}) {
  const params = useSearchParams();
  const router = useRouter();
  const [offset, setOffset] = useState(0);
  const [image, setImage] = useState<{ url: string; label: string } | null>(null);
  const [manualPin, setManualPin] = useState<{ ref: string | null; overJumpSeq: number }>(() => ({
    ref: params.get("scene"),
    overJumpSeq: 0,
  }));

  const root = productionGameRoot(game.id);
  const index = useAdminRead<SceneIndex>(`${root}/scenes?offset=${offset}&limit=50&audience=${audience}`);
  const items = useMemo(() => index.data?.items ?? [], [index.data?.items]);

  // Honor explicit Task Drawer jumps to a specific scene without breaking Follow cursor default.
  const pinnedRef =
    pinnedSceneRequest && pinnedSceneRequest.seq > manualPin.overJumpSeq
      ? pinnedSceneRequest.ref
      : manualPin.ref;

  const effectiveCursor = useMemo<CursorSceneContext | null>(() => {
    if (cursorContext) return cursorContext;
    if (!contextSceneId) return null;
    return {
      sceneId: contextSceneId,
      roomId: null,
      roomLabel: null,
      round: null,
      eventSequence: null,
      transcriptSequence: null,
      werewolfCursor: null,
      participantIds: [],
      actorId: null,
      isDiary: false,
      isHuddle: false,
      purpose: null,
    };
  }, [cursorContext, contextSceneId]);

  const cursorMatch = useMemo(() => matchCursorScene(items, effectiveCursor), [items, effectiveCursor]);
  const pinnedScene = useMemo(() => resolveSceneRef(items, pinnedRef), [items, pinnedRef]);
  const activeScene = pinnedScene ?? cursorMatch ?? items[0] ?? null;
  const selected = activeScene?.key;
  const isPinnedToOther = Boolean(pinnedScene && (!cursorMatch || pinnedScene.key !== cursorMatch.key));
  const selectedVersion = params.get("version");

  const returnToCursor = useCallback(() => {
    setManualPin((prev) => ({
      ref: null,
      overJumpSeq: Math.max(prev.overJumpSeq, pinnedSceneRequest?.seq ?? 0),
    }));
    if (params.has("scene") || params.has("version")) {
      const next = new URLSearchParams(params);
      next.delete("scene");
      next.delete("version");
      router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${next}`, { scroll: false });
    }
  }, [params, router, game.id, pinnedSceneRequest?.seq]);

  function choose(key: string) {
    if (cursorMatch && key === cursorMatch.key) {
      returnToCursor();
      return;
    }
    setManualPin((prev) => ({
      ref: key,
      overJumpSeq: Math.max(prev.overJumpSeq, pinnedSceneRequest?.seq ?? 0),
    }));
    const next = new URLSearchParams(params);
    next.set("scene", key);
    next.delete("version");
    router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${next}`, { scroll: false });
  }

  const refreshIndex = useCallback(async () => {
    await index.refresh();
  }, [index]);

  const activeTaskCount = useMemo(
    () => (tasks ?? []).filter((task) => task.kind === "visual_scene" && isActiveStudioTaskStatus(task.status)).length,
    [tasks],
  );

  return (
    <section className={styles.inspectorScene} aria-label="Scene inspector">
      <div className={styles.cursorHeaderRow}>
        <div className={styles.cursorModeGroup}>
          {isPinnedToOther ? (
            <button type="button" className={styles.cursorBackBtn} onClick={returnToCursor}>
              ← Back to cursor scene
            </button>
          ) : (
            <span className={styles.cursorFollowPill} data-matched={Boolean(cursorMatch) || undefined}>
              <span className={styles.cursorPulseDot} aria-hidden="true" />
              {cursorMatch ? "Following cursor" : "Cursor · Nearest scene"}
            </span>
          )}
        </div>
        {activeTaskCount > 0 && (
          <span className={styles.visualQueuePill} role="status">
            {activeTaskCount} rendering
          </span>
        )}
      </div>

      {index.error && (
        <p role="alert" className={styles.warning}>
          {index.error}
        </p>
      )}
      {!index.data && !index.error && <p role="status">Loading scene index…</p>}

      {selected && activeScene && (
        <SelectedScene
          key={selected}
          game={game}
          source={source}
          audience={audience}
          sceneKey={selected}
          summaryScene={activeScene}
          matchingTask={findSceneTask(activeScene, tasks)}
          versionId={selectedVersion}
          onOpenGameTools={onOpenGameTools}
          onOpen={(url, label) => setImage({ url, label })}
          onSceneMutated={refreshIndex}
          onVersionChange={(id) => {
            const next = new URLSearchParams(params);
            next.set("scene", selected);
            next.set("version", id);
            router.replace(`/admin/production/games/${encodeURIComponent(game.id)}?${next}`, { scroll: false });
          }}
        />
      )}

      {index.data && (
        <div className={styles.sceneSwitcherCard}>
          {index.data.total > 0 ? (
            <>
              <StudioSelect
                label="Inspect scene"
                value={items.some((scene) => scene.key === selected) ? selected! : ""}
                onChange={choose}
                options={items.map((scene) => {
                  const status = resolveSceneStatus(scene, undefined, undefined, undefined, findSceneTask(scene, tasks));
                  const roundLabel = scene.round == null ? "Opening" : `${game.gameKind === "werewolf" ? "Day" : "R"}${scene.round}`;
                  return {
                    value: scene.key,
                    label: `${scene.roomName} · ${roundLabel} · ${status.label}${scene.attention && status.tone !== "failed" ? " · Attention" : ""}`,
                  };
                })}
              />
              {(offset > 0 || index.data.nextOffset !== null) && (
                <div className={styles.tagActions}>
                  {offset > 0 && (
                    <button type="button" onClick={() => setOffset(Math.max(0, offset - 50))}>
                      Previous scenes
                    </button>
                  )}
                  {index.data.nextOffset !== null && (
                    <button type="button" onClick={() => setOffset(index.data!.nextOffset!)}>
                      More scenes
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className={styles.hint}>No generated scenes. Portrait moments remain fully editable.</p>
          )}
        </div>
      )}

      {image && <ComparisonImage image={image} onClose={() => setImage(null)} />}
    </section>
  );
}

function SceneCardThumbnail({
  gameId,
  gameKind,
  scene,
  artifactId,
  badge,
  readPrefix,
  onOpen,
}: {
  gameId: string;
  gameKind: "influence" | "werewolf" | "puzzler";
  scene: SceneSummary;
  artifactId: string | null;
  badge: string;
  readPrefix: string;
  onOpen: (url: string, label: string) => void;
}) {
  const session = useAdminSession();
  const [loaded, setLoaded] = useState<{ artifactId: string; url?: string; error?: string } | null>(null);

  useEffect(() => {
    if (!artifactId) return;
    let cancelled = false;
    session
      .read<{ imageUrl: string }>(`${readPrefix}/${gameId}/visual/evidence/artifact/${artifactId}`)
      .then((data) => {
        if (!cancelled) setLoaded({ artifactId, url: data.imageUrl });
      })
      .catch((error) => {
        if (!cancelled) {
          setLoaded({ artifactId, error: error instanceof Error ? error.message : "Preview unavailable" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [gameId, artifactId, readPrefix, session]);

  const plateUrl = !artifactId ? staticRoomPlateUrl(gameKind, scene.roomId, scene.purpose) : null;
  const activeUrl = artifactId && loaded?.artifactId === artifactId ? loaded.url : plateUrl;

  if (!activeUrl) return null;

  return (
    <div className={styles.cursorThumbWrap}>
      <button
        type="button"
        className={styles.cursorThumbBtn}
        onClick={() => onOpen(activeUrl, `${scene.roomName} · ${badge}`)}
        aria-label={`Enlarge ${scene.roomName} preview`}
      >
        <img src={activeUrl} alt={`${scene.roomName} · ${badge}`} className={styles.cursorThumbImg} />
        <span className={styles.cursorThumbBadge}>{badge}</span>
      </button>
    </div>
  );
}

function SelectedScene({
  game,
  source,
  audience,
  sceneKey,
  summaryScene,
  matchingTask,
  versionId,
  onOpen,
  onVersionChange,
  onSceneMutated,
  onOpenGameTools,
}: {
  game: ProductionLibraryGame;
  source?: LoadedProductionSource;
  audience: string;
  sceneKey: string;
  summaryScene: SceneSummary;
  matchingTask?: StudioTaskItem;
  versionId: string | null;
  onOpen: (url: string, label: string) => void;
  onVersionChange: (id: string) => void;
  onSceneMutated: () => Promise<void>;
  onOpenGameTools: () => void;
}) {
  const root = productionGameRoot(game.id);
  const session = useAdminSession();
  const [offset, setOffset] = useState(0);
  const { roles, hasPermission } = usePermissions();
  const producer = roles.includes("producer");
  const canRepair =
    game.capabilities.sceneRepair &&
    producer &&
    (game.gameKind !== "influence" || game.status === "completed" || hasPermission("start_game"));
  const query = new URLSearchParams({ audience, offset: String(offset), limit: "25" });
  if (versionId) query.set("versionId", versionId);
  const detailUrl = `${root}/scenes/${encodeURIComponent(sceneKey)}?${query}`;
  const detail = useAdminRead<SceneDetail>(detailUrl);
  const refetch = detail.refresh;
  const refresh = useCallback(async () => {
    await Promise.all([refetch(), onSceneMutated()]);
  }, [refetch, onSceneMutated]);

  // Scope missing-scene operation per sceneKey so concurrent queuing of multiple scenes never blocks other scenes!
  const { operation, render } = useMissingProductionScene(game.id, refresh, sceneKey);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [missingImageModel, setMissingImageModel] = useState<VisualImageModelId | null>(null);
  const scene = detail.data?.scene ?? summaryScene;
  const resolvedStatus = resolveSceneStatus(
    scene,
    detail.data?.media.jobs,
    detail.data?.media.versions,
    detail.data?.media.publications,
    matchingTask,
  );

  // Poll ONLY while this specific scene has an active render/verify job and the tab is visible (Aurora 0-ACU safe!).
  useEffect(() => {
    if (!resolvedStatus.active) return;
    const poll = () => {
      if (!document.hidden) void refetch();
    };
    const interval = setInterval(poll, 3000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [resolvedStatus.active, refetch]);

  // Immediately refresh scene detail & index when a tracked task transitions active -> terminal.
  const prevTaskActive = useRef(Boolean(matchingTask && isActiveStudioTaskStatus(matchingTask.status)));
  useEffect(() => {
    const isTaskActive = Boolean(matchingTask && isActiveStudioTaskStatus(matchingTask.status));
    if (prevTaskActive.current && !isTaskActive) {
      void refresh();
    }
    prevTaskActive.current = isTaskActive;
  }, [matchingTask, refresh]);

  const sceneId = scene.sceneId;
  const uses = useMemo(() => {
    if (!source?.presentation) return undefined;
    const momentsById = new Map(source.catalog.moments.map((item) => [item.id, item]));
    return source.presentation.filter((moment) =>
      moment.segments.some((cue) => {
        const picture = cue.picture;
        if (sceneId) {
          if (picture.kind === "werewolf" || picture.kind === "thinking") return picture.scene?.id === sceneId;
          if (picture.kind === "influence" && picture.beat?.kind === "scene") return picture.beat.sceneId === sceneId;
          if (picture.kind === "influence" && picture.beat?.kind === "diary-highlight") {
            return picture.beat.scene?.id === sceneId;
          }
          return false;
        }
        const ctx = extractCursorSceneContext(momentsById.get(moment.id), cue);
        if (!ctx) return false;
        if (scene.roomId === "diary") {
          return ctx.isDiary && Boolean(ctx.actorId && scene.participants.some((p) => p.id === ctx.actorId));
        }
        if (isHuddleScene(scene)) {
          return ctx.isHuddle && sameParticipantSet(scene.participants, ctx.participantIds);
        }
        return (
          ctx.roomId === scene.roomId &&
          (scene.round == null || ctx.round == null || ctx.round === scene.round)
        );
      }),
    ).length;
  }, [source, sceneId, scene]);

  if (!detail.data) {
    return detail.error ? (
      <p role="alert" className={styles.warning}>
        {detail.error}
      </p>
    ) : (
      <p role="status">Loading selected scene versions…</p>
    );
  }

  const { media, attempts, visualImageModel } = detail.data;
  const mediaPrefix =
    game.gameKind === "influence" && game.status !== "completed"
      ? "/api/admin/games"
      : "/api/admin/production/games";
  const readPrefix = "/api/admin/production/games";
  const busy = operation?.phase === "submitting" || resolvedStatus.active;
  const unknown = operation?.phase === "unknown";

  const publishedPub = media.publications.find((pub) => (pub.audience ?? "public") === "public");
  const previewVersion =
    media.versions.find((ver) => ver.id === publishedPub?.versionId) ??
    media.versions[0] ??
    null;
  const previewArtifactId =
    previewVersion?.shots?.overview?.imageArtifactId ??
    previewVersion?.shots?.groups[0]?.imageArtifactId ??
    previewVersion?.imageArtifactId ??
    null;
  const previewBadge = previewVersion
    ? previewVersion.id === publishedPub?.versionId
      ? `Published v${previewVersion.version}`
      : `Candidate v${previewVersion.version}`
    : "Unrendered room plate";

  async function renderMissing() {
    setNotice(null);
    try {
      await render({ ...scene, ...(missingImageModel ? { imageModel: missingImageModel } : {}) });
      setConfirm(false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Render request failed");
    }
  }

  const roundBadge =
    scene.round == null
      ? "Opening"
      : `${game.gameKind === "werewolf" ? "Day" : "Round"} ${scene.round}`;

  return (
    <div className={styles.cursorSceneCard} data-scene-status={resolvedStatus.tone}>
      <div className={styles.cursorCardTop}>
        <div className={styles.cursorCardHeading}>
          <span className={styles.roundBadge}>{roundBadge}</span>
          <span className={styles.sceneStatusPill} data-tone={resolvedStatus.tone}>
            {resolvedStatus.label}
          </span>
          {resolvedStatus.tone === "published" && resolvedStatus.hasUnpublishedCandidate && resolvedStatus.candidateVersion !== null && (
            <span className={styles.sceneStatusPill} data-tone="candidate">
              v{resolvedStatus.candidateVersion} ready
            </span>
          )}
        </div>
        <button
          type="button"
          className={styles.refreshIconBtn}
          aria-label="Refresh selected scene"
          title="Refresh selected scene"
          onClick={() => void refresh()}
        >
          <RefreshIcon size={13} />
        </button>
      </div>

      <h3 className={styles.cursorSceneTitle}>{scene.roomName}</h3>

      {scene.participants.length > 0 && (
        <div className={styles.castChipRow} aria-label="Scene cast">
          {scene.participants.map((person) => (
            <span key={person.id} className={styles.castChip}>
              {person.name}
            </span>
          ))}
        </div>
      )}

      <p className={styles.cursorSceneMeta}>
        {uses === undefined
          ? "Source moment usage is unavailable until the accepted source loads."
          : `Used by ${uses} source ${uses === 1 ? "moment" : "moments"}`}
        {resolvedStatus.step ? ` · ${resolvedStatus.step.replaceAll("_", " ")}` : ""}
      </p>

      <SceneCardThumbnail
        gameId={game.id}
        gameKind={game.gameKind}
        scene={scene}
        artifactId={previewArtifactId}
        badge={previewBadge}
        readPrefix={readPrefix}
        onOpen={onOpen}
      />

      {!scene.sceneId ? (
        game.gameKind === "influence" && game.status !== "completed" ? (
          <p className={styles.hint}>
            This accepted boundary uses game-owned visual recovery.{" "}
            <button type="button" onClick={onOpenGameTools}>
              Open game production and recovery
            </button>{" "}
            to repair it.
          </p>
        ) : (
          canRepair && (
            <div className={styles.missingActionBox}>
              <StudioSelect
                label="Image model"
                value={missingImageModel ?? visualImageModel ?? DEFAULT_VISUAL_IMAGE_MODEL}
                disabled={busy}
                onChange={(value) => setMissingImageModel(value as VisualImageModelId)}
                options={VISUAL_IMAGE_MODEL_OPTIONS.map((option) => ({ value: option.id, label: option.label }))}
              />
              <div className={styles.tagActions}>
                <button
                  type="button"
                  className={styles.primaryAction}
                  disabled={busy || unknown}
                  onClick={() => setConfirm(true)}
                >
                  Render missing image
                </button>
                {unknown && (
                  <button type="button" disabled={busy} onClick={() => void renderMissing()}>
                    Check exact render request
                  </button>
                )}
              </div>
              {confirm && (
                <div className={styles.warning}>
                  <p>
                    Requests a paid image render in the background queue. You can queue multiple scenes without waiting. Review the candidate before publishing.
                  </p>
                  <div className={styles.tagActions}>
                    <button
                      type="button"
                      className={styles.primaryAction}
                      disabled={busy}
                      onClick={() => void renderMissing()}
                    >
                      Confirm render for this scene
                    </button>
                    <button type="button" onClick={() => setConfirm(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )
        )
      ) : (
        <SceneRepairPanel
          key={`${scene.sceneId}:${versionId ?? "latest"}`}
          gameId={game.id}
          sceneId={scene.sceneId}
          originalFailed={scene.originalFailed}
          media={media}
          attempts={attempts}
          versionId={versionId}
          onVersionChange={onVersionChange}
          canOperate={canRepair && offset === 0}
          defaultImageModel={visualImageModel}
          apiPrefix={mediaPrefix}
          readApiPrefix={readPrefix}
          publicationAudience="viewers"
          requirePublication={game.gameKind === "werewolf"}
          showQuickPublish
          refresh={refresh}
          refreshError={detail.error}
          onOpen={onOpen}
        />
      )}

      {notice && (
        <p role="alert" className={styles.warning}>
          {notice}
        </p>
      )}
      {detail.error && (
        <p role="alert" className={styles.warning}>
          {detail.error}
        </p>
      )}

      {(offset > 0 || (detail.data.pages && Object.values(detail.data.pages).some((next) => next !== null))) && (
        <div className={styles.tagActions}>
          {offset > 0 && (
            <button type="button" onClick={() => setOffset(Math.max(0, offset - 25))}>
              Newer scene records
            </button>
          )}
          {detail.data.pages && Object.values(detail.data.pages).some((next) => next !== null) && (
            <button type="button" onClick={() => setOffset(offset + 25)}>
              Older scene records
            </button>
          )}
        </div>
      )}
      {offset > 0 && <p className={styles.hint}>Open the newest scene records to run repair or publication.</p>}

      <details id="provider-attempts" className={styles.receiptDetails}>
        <summary>Selected-scene receipts · {attempts.length}</summary>
        {attempts.map((attempt) => (
          <details key={attempt.id}>
            <summary>
              {attempt.id} · {attempt.status} ·{" "}
              {attempt.costMicrousd === null ? "Unpriced" : `$${(attempt.costMicrousd / 1_000_000).toFixed(4)}`}
            </summary>
            <pre className={styles.receipt}>{JSON.stringify(attempt, null, 2)}</pre>
            {attempt.imageEvidenceUrl && (
              <EvidenceImage
                gameId={game.id}
                id={attempt.id}
                kind="attempt"
                apiPrefix={readPrefix}
                onOpen={(url) => onOpen(url, `Attempt ${attempt.id}`)}
              />
            )}
            {attempt.status === "needs_reconciliation" && canRepair && (
              <ReconcileAttempt
                gameId={game.id}
                attemptId={attempt.id}
                refresh={refresh}
                apiPrefix={mediaPrefix}
                readAttempt={async () =>
                  (await session.read<SceneDetail>(detailUrl)).attempts.find((row) => row.id === attempt.id)
                }
              />
            )}
          </details>
        ))}
      </details>
    </div>
  );
}

function ComparisonImage({ image, onClose }: { image: { url: string; label: string }; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog ref={dialog} aria-label={image.label} className={styles.imageDialog} onCancel={onClose}>
      <header>
        <strong>{image.label}</strong>
        <button type="button" autoFocus onClick={onClose}>
          Close comparison
        </button>
      </header>
      <img src={image.url} alt={image.label} />
    </dialog>
  );
}
