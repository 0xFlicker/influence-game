import { prepareCommittedHuddleScene } from "./visual-huddle-boundary.js";
import { prepareCommittedDiaryScenes } from "./visual-diary-boundary.js";
import { applyPublishedVisualScene } from "./visual-scene-store.js";
import { hasCompleteVisualHeads } from "@influence/engine/visual-mode";
import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { resolveVisualRoomBackground, VISUAL_ROOMS } from "@influence/engine/visual-mode";
import { recordVisualOperationEvent, readVisualOperationEvents, visualFailureEvidence } from "./visual-diagnostics.js";
import { visualFailurePolicy, VisualPreparationBlocked } from "./visual-policy.js";
import { GameState, selectActiveJury, type GameRunnerOptions, type DurableGameTurnSnapshotV1, type CanonicalGameEvent } from "@influence/engine";
import { planVisualScene, sameVisualArrangement, type VisualPlacement } from "@influence/engine/visual-scene-plan";
import type { VisualRoomId } from "@influence/engine/visual-mode";
import type { DrizzleDB } from "../db/index.js";
import { prepareVisualGameAssets, requiredVisualRoomVersion } from "./visual-game-assets.js";
import { visualExecutionBoundaryGuard } from "./visual-execution-boundary.js";
import { prepareCommittedMingleScenes } from "./visual-mingle-boundary.js";
import { prepareVisualScene, readCurrentVisualScene } from "./visual-scene-store.js";
import { renderVisualSceneBestEffort } from "./visual-best-effort.js";
import { createVisualTurnContextReader } from "./visual-turn-context.js";
import { planFinalsScene } from "./visual-finals-plan.js";

export function createVisualGameRuntime(db: DrizzleDB, gameId: string, ownerEpoch: string): Pick<GameRunnerOptions, "prepareVisualBoundary" | "prepareVisualTurn"> {
  let readContext = createVisualTurnContextReader(db, { gameId, ownerEpoch, frozenCast: [] });
  let latestSnapshot: DurableGameTurnSnapshotV1 | undefined;
  let requireVisuals = false;
  return {
    prepareVisualBoundary: async (snapshot: DurableGameTurnSnapshotV1) => {
      latestSnapshot = snapshot;
      const [game] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
      requireVisuals = visualFailurePolicy(JSON.parse(game?.config ?? "{}")) === "require_visuals";
      const { execution } = snapshot;
      const guard = visualExecutionBoundaryGuard(db, { gameId, ownerEpoch, heads: execution.heads, cursor: execution.cursor });
      const prepare = async () => {
      try {
        // Resolve the active room and any already-persisted boundary scene BEFORE preparing game
        // assets so resuming a frozen v1 Tribunal boundary never triggers unrelated v2 generation.
        const coordinate = execution.xstateSnapshot.value;
        const roomId: VisualRoomId | null = execution.cursor.kind === "huddle_conversation" || execution.cursor.kind === "mingle"
          ? null
          : coordinate === "lobby" || coordinate === "reckoning_lobby" || coordinate === "reckoning_plea" ? "lobby"
          : ["tribunal_lobby", "tribunal_accusation", "tribunal_defense"].includes(String(coordinate)) ? "tribunal"
          : ["judgment_opening", "judgment_jury_questions", "judgment_closing"].includes(String(coordinate)) ? "finals" : null;
        const previous = roomId ? await applyPublishedVisualScene(db, await readCurrentVisualScene(db, gameId, roomId)) : null;
        const persistedAtBoundary = previous?.boundarySequence === execution.heads.turnSequence ? previous : null;
        const activeRoom = roomId
          ? {
              roomId,
              version: persistedAtBoundary ? persistedAtBoundary.plan.roomVersion : VISUAL_ROOMS[roomId].version,
              ...(persistedAtBoundary && persistedAtBoundary.plan.backgroundArtifactId === null && !requireVisuals
                ? { allowMissingBackground: true }
                : {}),
            }
          : undefined;
        const assets = await prepareVisualGameAssets(db, gameId, guard, { activeRoom });
        readContext = createVisualTurnContextReader(db, { gameId, ownerEpoch, requireVisuals, frozenCast: assets.cast });
        if (
          requireVisuals
          && (
            assets.cast.some((member) => member.portraitFallback === true)
            || Object.values(VISUAL_ROOMS).some((room) => !resolveVisualRoomBackground(assets.backgrounds, room.id, requiredVisualRoomVersion(assets, room.id, activeRoom)))
          )
        ) {
          throw new Error("Required character references or room backgrounds are unavailable");
        }
        await prepareCommittedDiaryScenes(db, { snapshot, frozenCast: assets.cast, backgrounds: assets.backgrounds, requireVisuals });
        if (execution.cursor.kind === "huddle_conversation") {
          const huddleScene = await prepareCommittedHuddleScene(db, { snapshot, frozenCast: assets.cast, backgrounds: assets.backgrounds, requireVisuals });
          readContext = createVisualTurnContextReader(db, { gameId, ownerEpoch, requireVisuals, frozenCast: assets.cast, huddleScene });
          return;
        }
        if (execution.cursor.kind === "mingle") {
          await prepareCommittedMingleScenes(db, { snapshot, frozenCast: assets.cast, backgrounds: assets.backgrounds, requireVisuals });
          return;
        }
        if (!roomId) return;
        const state = GameState.fromCanonicalEvents(snapshot.canonicalEvents);
        const ids = [...new Set([...state.getAlivePlayerIds(), ...(roomId === "finals" ? selectActiveJury(state.jury, state.getAllPlayers().length).map((member) => member.playerId) : [])])];
        const cast = ids.map((id) => {
          const member = assets.cast.find((entry) => entry.id === id);
          if (!member) throw new Error("Scene participant lacks a frozen reference");
          return member;
        });
        const roles: Record<string, VisualPlacement["role"]> = {};
        if (roomId === "finals") for (const id of ids) roles[id] = state.getAlivePlayerIds().includes(id) ? "finalist" : "juror";
        const cues = snapshot.canonicalEvents.filter((event): event is Extract<CanonicalGameEvent, { type: "visual.cue_recorded" }> => event.type === "visual.cue_recorded" && event.payload.sceneId === previous?.id)
          .map((event) => ({ playerId: event.payload.playerId, cue: event.payload.cue }));
        // Reuse the frozen scene plan when resuming an already-admitted boundary (e.g., a v1 Tribunal
        // boundary persisted prior to a roomVersion upgrade). Apply new layouts only to new boundaries.
        const plan = persistedAtBoundary
          ? persistedAtBoundary.plan
          : roomId === "finals"
            ? planFinalsScene(state, assets.cast, resolveVisualRoomBackground(assets.backgrounds, "finals", VISUAL_ROOMS.finals.version), previous ?? undefined)
            : planVisualScene({
                roomId,
                backgroundArtifactId: resolveVisualRoomBackground(assets.backgrounds, roomId, VISUAL_ROOMS[roomId].version),
                cast,
                roles,
                previous: previous?.plan,
                allianceGroups: state.getHuddleEligibleAlliances().map((alliance) => alliance.memberIds),
                cues,
              });
        if (previous?.status === "ready" && (persistedAtBoundary !== null || sameVisualArrangement(previous.plan, plan))) {
          if (requireVisuals && !hasCompleteVisualHeads(previous, plan.cast.map(m => m.id))) throw new Error("Required agent annotations are unavailable");
          return;
        }
        await guard();
        const scene = await prepareVisualScene(db, { gameId, boundarySequence: execution.heads.turnSequence, afterDialogueSequence: execution.heads.dialogueSequence, plan, assertBoundary: guard });
        const accepted = await renderVisualSceneBestEffort(db, scene, guard, undefined, !requireVisuals);
        if (!accepted && !requireVisuals) await recordVisualOperationEvent(db, gameId, `${scene.id}:boundary:${execution.heads.turnSequence}:portraits`, { sceneId: scene.id, boundarySequence: execution.heads.turnSequence, kind: "presentation", outcome: "portraits", message: "Best effort: scene unavailable; continue dialogue using portraits and text context" });
        if (requireVisuals && (!accepted || !hasCompleteVisualHeads(accepted, plan.cast.map(m => m.id)))) throw new Error("Required scene or verified agent annotations are unavailable");
      } catch (error) {
        await recordVisualOperationEvent(db, gameId, `boundary:${execution.heads.turnSequence}:preparation-failure`, {
          boundarySequence: execution.heads.turnSequence, kind: "failure", outcome: "failed", message: "Visual boundary preparation failed",
        }, visualFailureEvidence(error, "internal"));
        if (requireVisuals) throw new VisualPreparationBlocked(error instanceof Error ? error.message : "Visual preparation failed", snapshot);
        await recordVisualOperationEvent(db, gameId, `boundary:${execution.heads.turnSequence}:portraits`, { boundarySequence: execution.heads.turnSequence, kind: "presentation", outcome: "portraits", message: "Best effort: preparation unavailable; continue with portraits and text context" });
      }
      };
      await prepare();
      const recorded = new Set(snapshot.canonicalEvents.flatMap((event) => event.type === "visual.operation_recorded" ? [event.payload.id] : []));
      return (await readVisualOperationEvents(db, gameId)).filter((row) => !recorded.has(row.id)).map((row) => row.event);
    },
    prepareVisualTurn: async (input) => {
      if (!readContext) return { performanceInstructions: "" };
      try {
        const context = await readContext(input);
        if (requireVisuals && context.observableRoom && !context.room && latestSnapshot) throw new VisualPreparationBlocked("Required annotated room imagery could not be supplied to the agent", latestSnapshot);
        return context;
      } catch (error) {
        await recordVisualOperationEvent(db, gameId, `turn:${input.turnId}:${input.context.selfId}:context-failure`, {
          boundarySequence: input.committedHeads.turnSequence, kind: "failure", outcome: "failed", message: "Agent visual context unavailable",
        }, visualFailureEvidence(error, "internal"));
        if (requireVisuals && latestSnapshot) throw error instanceof VisualPreparationBlocked ? error : new VisualPreparationBlocked("Required agent imagery is unavailable", latestSnapshot);
        return { performanceInstructions: "" };
      }
    },
  };
}
