import { and, desc, eq } from "drizzle-orm";
import type { DurableGameTurnSnapshotV1 } from "@influence/engine";
import { hasCompleteVisualHeads, type VisualRoomBackgroundKey } from "@influence/engine/visual-mode";
import { planVisualScene, type VisualCastMember } from "@influence/engine/visual-scene-plan";
import { schema, type DrizzleDB } from "../db/index.js";
import { applyPublishedVisualScene, prepareVisualScene, type StoredVisualScene } from "./visual-scene-store.js";
import { visualExecutionBoundaryGuard } from "./visual-execution-boundary.js";
import { renderVisualSceneBestEffort } from "./visual-best-effort.js";
import { recordVisualOperationEvent } from "./visual-diagnostics.js";

/**
 * Render each featured contestant seated in the Diary Room chair once, then reuse
 * that exact visual scene for every future Diary Room beat featuring that player.
 */
export async function prepareCommittedDiaryScenes(db: DrizzleDB, input: {
  snapshot: DurableGameTurnSnapshotV1;
  frozenCast: readonly VisualCastMember[];
  backgrounds: Readonly<Partial<Record<VisualRoomBackgroundKey, string>>>;
  requireVisuals?: boolean;
}): Promise<StoredVisualScene[]> {
  const { execution, transcriptEntries } = input.snapshot;
  const earliestSequenceByPlayer = new Map<string, number>();
  for (const entry of transcriptEntries) {
    const highlight = entry.dialogueContext?.diaryHighlight;
    if (!highlight || entry.entrySequence == null) continue;
    const current = earliestSequenceByPlayer.get(highlight.playerId);
    if (current === undefined || entry.entrySequence < current) {
      earliestSequenceByPlayer.set(highlight.playerId, entry.entrySequence);
    }
  }
  if (earliestSequenceByPlayer.size === 0) return [];

  const guard = visualExecutionBoundaryGuard(db, {
    gameId: execution.gameId,
    ownerEpoch: execution.ownerEpoch,
    heads: execution.heads,
    cursor: execution.cursor,
  });
  await guard();

  const existingScenes = await db.select()
    .from(schema.visualScenes)
    .where(and(eq(schema.visualScenes.gameId, execution.gameId), eq(schema.visualScenes.roomId, "diary")))
    .orderBy(desc(schema.visualScenes.boundarySequence));

  const readyScenes: StoredVisualScene[] = [];
  let usedCurrentBoundary = existingScenes.some((scene) => scene.boundarySequence === execution.heads.turnSequence);

  for (const [playerId, firstEntrySequence] of earliestSequenceByPlayer) {
    const existingForPlayer = existingScenes.find(
      (scene) => scene.plan.cast.length === 1 && scene.plan.cast[0]!.id === playerId,
    );
    if (existingForPlayer) {
      const published = await applyPublishedVisualScene(db, existingForPlayer);
      if (published?.status === "ready") {
        if (input.requireVisuals && !hasCompleteVisualHeads(published, [playerId])) {
          throw new Error("Required Diary Room chair localization is unavailable");
        }
        readyScenes.push(published);
        continue;
      }
      // If a previous attempt at the same boundary failed or is still preparing, let prepareVisualScene resume it.
      if (existingForPlayer.boundarySequence !== execution.heads.turnSequence && usedCurrentBoundary) {
        continue;
      }
    }

    const member = input.frozenCast.find((entry) => entry.id === playerId);
    if (!member) throw new Error("Diary Room participant lacks a frozen visual reference");

    const boundarySequence = existingForPlayer && existingForPlayer.boundarySequence === execution.heads.turnSequence
      ? existingForPlayer.boundarySequence
      : execution.heads.turnSequence;

    if (usedCurrentBoundary && (!existingForPlayer || existingForPlayer.boundarySequence !== boundarySequence)) {
      continue;
    }

    const plan = planVisualScene({
      roomId: "diary",
      backgroundArtifactId: input.backgrounds.diary ?? null,
      cast: [member],
    });
    await guard();
    const scene = await prepareVisualScene(db, {
      gameId: execution.gameId,
      boundarySequence,
      afterDialogueSequence: Math.max(0, firstEntrySequence - 1),
      plan,
      assertBoundary: guard,
    });
    usedCurrentBoundary = true;
    const accepted = await renderVisualSceneBestEffort(db, scene, guard, undefined, !input.requireVisuals);
    if (!accepted && !input.requireVisuals) {
      await recordVisualOperationEvent(db, execution.gameId, `${scene.id}:boundary:${boundarySequence}:portraits`, {
        sceneId: scene.id,
        boundarySequence,
        kind: "presentation",
        outcome: "portraits",
        message: "Best effort: diary chair scene unavailable; continue with standard standing Diary Room",
      });
    }
    if (input.requireVisuals && (!accepted || !hasCompleteVisualHeads(accepted, [playerId]))) {
      throw new Error("Required Diary Room chair scene or head localization is unavailable");
    }
    if (accepted) readyScenes.push(accepted);
  }

  return readyScenes;
}
