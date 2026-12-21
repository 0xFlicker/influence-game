import sharp from "sharp";
import { isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";
import { VisualIdentityFailure } from "@influence/engine/visual-localization";
import { recordVisualOperationEvent, visualFailureEvidence } from "./visual-diagnostics.js";
import { and, eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { loadPayloads } from "./payload-storage.js";
import { annotateVisualScene, VISUAL_LOCALIZATION_VERSION } from "./visual-scene-localization.js";
import type { VisualBoundaryGuard } from "./visual-execution-boundary.js";
import {
  assertVisualShot,
  resolveVisualFallbackConfig,
  VISUAL_HOUSE_STYLE,
  visualRoomDefinition,
  type StoredVisualShot,
  type VisualImageModelId,
  type VisualShotPresentation,
} from "@influence/engine/visual-mode";
import { cropVisualScene, splitVisualBackground } from "./visual-scene-crops.js";
import { visualRoomCropGroups } from "@influence/engine/visual-scene-plan";
import type { DrizzleDB } from "../db/index.js";
import { savedVisualImageModel } from "./visual-image-provider.js";
import { localizeDurableVisualScene, renderDurableVisualImage } from "./visual-render-journal.js";
import { readGameVisualImageConfig } from "./visual-policy.js";
import { acceptVisualScene, failVisualScene, readVisualArtifact, storeVisualArtifact, type StoredVisualScene } from "./visual-scene-store.js";

/** All external work occurs between short durable reservations and acceptance. */
export async function renderPlannedVisualScene(db: DrizzleDB, scene: StoredVisualScene, signal?: AbortSignal, assertBoundary?: VisualBoundaryGuard, bestEffort = false): Promise<StoredVisualScene> {
  const beforeDispatch: VisualBoundaryGuard = async (tx) => {
    signal?.throwIfAborted();
    await assertBoundary?.(tx);
  };
  await beforeDispatch();
  if (scene.status === "ready") return scene;
  if (scene.status !== "preparing") throw new Error("Visual scene needs operator recovery");
  try {
    const { imageArtifactId, localization, shots } = await renderVisualCandidate(db, scene, signal, beforeDispatch, {
      allowMissing: bestEffort,
      onImage: async (candidateArtifactId) => { await db.transaction(async (tx) => {
        await beforeDispatch(tx);
        await tx.update(schema.visualScenes).set({ candidateArtifactId }).where(and(eq(schema.visualScenes.id, scene.id), eq(schema.visualScenes.renderRevision, scene.renderRevision), eq(schema.visualScenes.status, "preparing")));
      }); },
    });
    await beforeDispatch();
    return await acceptVisualScene(db, { sceneId: scene.id, planHash: scene.planHash, renderRevision: scene.renderRevision, imageArtifactId, shots, anchors: localization.anchors, verifiedParticipantIds: localization.verifiedParticipantIds, assertBoundary: beforeDispatch });
  } catch (error) {
    // A former owner may retain its paid receipt, but cannot change scene state.
    await assertBoundary?.();
    await failVisualScene(db, scene.id, error instanceof Error ? error.message : "Visual scene preparation failed", assertBoundary);
    throw error;
  }
}

/** Shared paid stages, with acceptance owned separately by gameplay or the repair worker. */
export async function renderVisualCandidate(db: DrizzleDB, scene: StoredVisualScene, signal?: AbortSignal, beforeDispatch?: VisualBoundaryGuard, options: {
  renderContext?: { style: string; roomName: string; roomDirection: string; imageModel?: VisualImageModelId };
  allowMissing?: boolean;
  sourcePanels?: StoredVisualShot[];
  operationPrefix?: string; reusePrefix?: string; jobId?: string;
  onStep?: (step: string) => Promise<void>; onImage?: (id: string) => Promise<void>;
} = {}) {
    if (!isOpenAIAuthConfigured()) throw new Error("Missing OpenAI scene verification credential");
    const { plan, gameId } = scene;
    const gameVisualConfig = await readGameVisualImageConfig(db, gameId);
    const imageModel = options.renderContext?.imageModel ?? gameVisualConfig.imageModel;
    const renderKey = options.operationPrefix ?? `${scene.id}:render:${scene.renderRevision}`;
    const reuse = (suffix: string) => options.reusePrefix ? `${options.reusePrefix}:${suffix}` : undefined;
    // A deployment may change this template after a paid scene operation was
    // reserved. Resume its exact prompt; the journal still checks every other
    // input and reuses successful output or fences an uncertain dispatch.
    const renderImage = async (input: Parameters<typeof renderDurableVisualImage>[1]) => {
      const [reserved] = await loadPayloads(db.select().from(schema.visualRenderOperations).where(and(
        eq(schema.visualRenderOperations.gameId, gameId), eq(schema.visualRenderOperations.operationKey, input.operationKey),
      )));
      const prompt = reserved?.request?.prompt;
      if (reserved && (typeof prompt !== "string" || !prompt.trim())) throw new Error("Reserved scene image prompt is unavailable");
      const reservedModel = reserved ? savedVisualImageModel(reserved.request) : undefined;
      const effectiveModel = input.request.imageModel ?? reservedModel ?? imageModel;
      const effectiveFallback = resolveVisualFallbackConfig({
        visualImageModel: effectiveModel,
        visualFallbackImageModel: gameVisualConfig.fallback.model,
        visualFallbackTrigger: gameVisualConfig.fallback.trigger,
      });
      return renderDurableVisualImage(db, {
        ...input,
        fallback: input.fallback ?? effectiveFallback,
        request: {
          ...input.request,
          imageModel: effectiveModel,
          prompt: typeof prompt === "string" ? prompt : input.request.prompt,
        },
      });
    };
    const background = plan.backgroundArtifactId ? await readVisualArtifact(db, gameId, plan.backgroundArtifactId) : null;
    const references = await Promise.all(plan.cast.map(async (member) => ({ member, image: await readVisualArtifact(db, gameId, member.referenceArtifactId) })));
    const localize = (image: Buffer, members: typeof references, suffix: string, allowMissing = options.allowMissing) => localizeDurableVisualScene(db, {
      gameId, sceneId: scene.id, repairJobId: options.jobId, onStep: options.onStep,
      operationKey: `${renderKey}:${suffix}:${VISUAL_LOCALIZATION_VERSION}${allowMissing ? ":partial-v1" : ""}`,
      reuseOperationKey: reuse(`${suffix}:${VISUAL_LOCALIZATION_VERSION}${allowMissing ? ":partial-v1" : ""}`), scene: image,
      references: members.map(({ member, image }) => ({ image, players: [{ id: member.id, name: member.name }] })),
      allowMissing: allowMissing && members.length > 0, signal, beforeDispatch,
    });
    const shot = async (image: Buffer, ids: string[], localization: Awaited<ReturnType<typeof localize>>): Promise<StoredVisualShot> => ({
      imageArtifactId: await storeVisualArtifact(db, gameId, image),
      annotatedArtifactId: await storeVisualArtifact(db, gameId, await annotateVisualScene(image, localization.anchors)),
      participantIds: ids, visibleParticipantIds: localization.verifiedParticipantIds ?? localization.anchors.map(a => a.playerId), anchors: localization.anchors, pointers: [],
    });
    const room = visualRoomDefinition(plan.roomId, plan.roomVersion);
    const direction = plan.direction ?? options.renderContext;
    const common = plan.roomId === "diary"
      ? `${direction?.style ?? VISUAL_HOUSE_STYLE}\nSetting: ${direction?.roomName ?? room.name}.\n${plan.direction ? `Staging direction: ${plan.direction.roomDirection}\n` : ""}Quiet private Diary Room confessional shot photographed from one eye-level camera. Preserve the small velvet-curtained room architecture, the centered confessional armchair, and the contestant's exact face, hair, outfit, and proportions from the reference. Render the contestant seated naturally in the diary room chair facing toward the camera as if speaking candidly to an offscreen producer. Keep their entire head clearly visible and well-framed with comfortable headroom. No interviewer, no microphone, no extra people, no reflections of people, no labels or text.`
      : `${direction?.style ?? VISUAL_HOUSE_STYLE}\nSetting: ${direction?.roomName ?? room.name}.\n${plan.direction ? `Staging direction: ${plan.direction.roomDirection}\n` : ""}One continuous room photographed from one camera, with consistent perspective and lighting. Preserve the room's architecture and each character's face, hair, outfit and overall proportions. Stage a natural unposed conversation scene, not a posed group photo. In conversations, characters look at and react to each other rather than the camera. Allow natural head turns, side profiles, leaning and gestures. Keep every entire head visible, separated, in frame and recognizable from the references. Do not require eye contact with the camera. No extra people, reflections of people, repeated furniture, panels, borders, labels or text.`;
    const ids = references.map(r => r.member.id);
    // Both automatic and producer-requested stitching reuse immutable verified views.
    const harmonize = async (sourcePanels: StoredVisualShot[]) => {
      if (sourcePanels.length < 2) throw new Error("Harmonization requires at least two saved panels");
      for (const panel of sourcePanels) assertVisualShot(panel, ids);
      const panels = await Promise.all(sourcePanels.map(panel => readVisualArtifact(db, gameId, panel.imageArtifactId)));
      const shots: VisualShotPresentation<StoredVisualShot> = { mode: "groups", overview: null, groups: sourcePanels };
      const width = 3072, height = 1536;
      const ordered = await Promise.all(panels.map(async (image, index) => {
        const left = Math.floor(index * width / panels.length);
        const next = Math.floor((index + 1) * width / panels.length);
        return { input: await sharp(image).resize(next - left, height, { fit: "contain", background: "#e5ded0" }).png().toBuffer(), left, top: 0 };
      }));
      const assembly = await sharp({ create: { width, height, channels: 3, background: "#e5ded0" } }).composite(ordered).png().toBuffer();
      const joins = ordered.slice(1).map(({ left }) => left).join(", ");
      const panelOrder = sourcePanels.map(panel => panel.participantIds.map(id => ({
        id, name: plan.cast.find(member => member.id === id)?.name,
      })));
      try {
        await options.onStep?.("harmonizing");
        const rendered = await renderImage({
          gameId, sceneId: scene.id, repairJobId: options.jobId,
          operationKey: `${renderKey}:harmonization:v2`, reuseOperationKey: reuse("harmonization:v2"),
          allowFallback: options.jobId ? true : scene.renderRevision === 0, signal, beforeDispatch,
          request: { operation: "edit", background: "opaque", width, height, references: [assembly, ...panels],
            prompt: [
              common,
              "Create one uninterrupted wide photograph from a single camera. The first reference is the panel assembly. The remaining references show each panel in left-to-right order.",
              `Rebuild the room across the joins at x = ${joins} pixels in the ${width}-pixel-wide assembly. Carry ceiling lines, floor lines, windows, and furniture continuously through each join in one perspective and consistent lighting. Resolve repeated parts of the same furniture into a single object.`,
              `Required contestant order from image left to right, grouped by panel: ${JSON.stringify(panelOrder)}. Keep that order of head centers across the full image and show exactly ${ids.length} distinct contestants, each once. Preserve recognizable faces, hair, and clothing. Keep heads fully visible and poses natural. Adjust posture, seating, and nearby furniture as needed to make the joins disappear.`,
            ].join("\n") },
        });
        await options.onImage?.(await storeVisualArtifact(db, gameId, rendered.image));
        await options.onStep?.("verifying harmonization");
        const localized = await localize(rendered.image, references, "harmonization-localization:v2", false);
        shots.overview = await shot(rendered.image, ids, localized);
        shots.mode = "scene";
        return { imageArtifactId: shots.overview.imageArtifactId, shots, localization: localized };
      } catch (error) {
        signal?.throwIfAborted();
        await beforeDispatch?.();
        if (!(error instanceof VisualIdentityFailure)) throw error;
        await recordVisualOperationEvent(db, gameId, `${renderKey}:rejected-harmonization:v2`, {
          sceneId: scene.id, kind: "failure", outcome: "failed", message: "Harmonized image rejected; retaining verified original panels",
        }, visualFailureEvidence(error, "identity"));
        const visible = [...new Set(shots.groups.flatMap(s => s.visibleParticipantIds))];
        return { imageArtifactId: shots.groups[0]!.imageArtifactId, shots, localization: { count: visible.length, anchors: [], verifiedParticipantIds: visible } };
      }
    };
    if (options.sourcePanels) return harmonize(options.sourcePanels);
    if (scene.repairMode !== "verify" || !scene.candidateArtifactId) {
      const plannedGroups = visualRoomCropGroups(plan);
      const groups = plannedGroups.length ? plannedGroups : [[]];
      let roomImage = background;
      if (!roomImage && groups.length > 1) {
        await options.onStep?.("room-panorama");
        const rendered = await renderImage({ gameId, sceneId: scene.id, repairJobId: options.jobId,
          operationKey: `${renderKey}:room-panorama:v1`, reuseOperationKey: reuse("room-panorama:v1"), signal, beforeDispatch,
          allowFallback: options.jobId ? true : scene.renderRevision === 0,
          request: { operation: "create", background: "opaque", width: 3072, height: 1536, references: [], prompt: `${common}\nRoom design: ${direction?.roomDirection ?? room.direction}. Show an empty wide room, exactly zero people. Distinct furniture and architecture across the left, middle and right of one continuous space.` } });
        roomImage = await readVisualArtifact(db, gameId, await storeVisualArtifact(db, gameId, rendered.image));
      }
      const backgrounds = roomImage && groups.length > 1 ? await splitVisualBackground(roomImage, groups.length) : [];
      const playable: StoredVisualShot[] = [];
      for (const [index, group] of groups.entries()) {
        const members = group.map(placement => {
          const reference = references.find(r => r.member.id === placement.playerId);
          if (!reference) throw new Error("Scene placement has no frozen character reference");
          return { ...reference, placement };
        });
        const crop = backgrounds[index];
        const backdrop = crop ? await readVisualArtifact(db, gameId, await storeVisualArtifact(db, gameId, crop.image)) : roomImage;
        await options.onStep?.(`section:${index + 1}`);
        const framing = crop
          ? `This is view ${index + 1} of ${groups.length}: the first image is ONLY this distinct region cropped from a wide room. Keep its camera, crop framing, architecture, and furniture fixed, especially where lines and objects meet neighboring views at the crop edges. Do not reconstruct the entire room or add furniture from other regions. Stage contestants naturally with headroom and keep them clear of the joins where possible. Place their head centers from image left to right in the exact order of the contestant list below.`
          : plan.roomId === "diary"
            ? "Frame the contestant comfortably seated in the centered Diary Room armchair looking toward the camera."
            : plan.roomId === "tribunal" && plan.roomVersion >= 2
              ? "Show all Tribunal finalists seated in one open three-chair semicircular arc with unobstructed floor space in front, a calm neutral matte charcoal plaster backdrop behind them (no busy doorways or windows), and explicitly no coffee table, center table, or foreground furniture."
              : "Show the whole conversation in one wide view.";
        const rendered = await renderImage({ gameId, sceneId: scene.id, repairJobId: options.jobId,
          operationKey: `${renderKey}:room-crop:v1:${index}`, reuseOperationKey: reuse(`room-crop:v1:${index}`), signal, beforeDispatch,
          allowFallback: options.jobId ? true : scene.renderRevision === 0,
          request: { operation: "create", background: "opaque", width: crop?.width ?? 1536, height: crop?.height ?? 864,
            references: [...(backdrop ? [backdrop] : []), ...members.map(r => r.image)],
            prompt: `${common}\n${backdrop ? "" : direction?.roomDirection ?? room.direction}\n${framing} ${backdrop ? "The remaining references" : "The references"} identify IN ORDER: ${JSON.stringify(members.map(({ member, placement }) => ({ id: member.id, name: member.name, role: placement.role, ...(plan.direction ? { position: placement.position } : {}), performance: member.performanceInstructions })))}. Exactly ${members.length} people, each character exactly once. No additional conversation partners. Observable performance notes: ${JSON.stringify(plan.cues.filter(cue => members.some(r => r.member.id === cue.playerId)))}.` },
        });
        const candidateId = await storeVisualArtifact(db, gameId, rendered.image);
        await options.onImage?.(candidateId);
        try {
          await options.onStep?.(`verifying:section:${index + 1}`);
          const localized = await localize(rendered.image, members, `room-crop-localization:v1:${index}`);
          playable.push(await shot(rendered.image, members.map(r => r.member.id), localized));
        } catch (error) {
          signal?.throwIfAborted();
          await beforeDispatch?.();
          if (!options.allowMissing || !(error instanceof VisualIdentityFailure)) throw error;
          await recordVisualOperationEvent(db, gameId, `${renderKey}:rejected-room-crop:v1:${index}`, {
            sceneId: scene.id, kind: "failure", outcome: "failed", message: `Room view ${index + 1} rejected; retaining other verified views`,
          }, visualFailureEvidence(error, "identity"));
        }
      }
      if (!playable.length) throw new VisualIdentityFailure("No usable room view survived verification");
      if (groups.length > 1 && playable.length === groups.length) return harmonize(playable);
      const shots: VisualShotPresentation<StoredVisualShot> = { mode: groups.length === 1 ? "scene" : "groups", overview: groups.length === 1 ? playable[0]! : null, groups: playable };
      const visible = [...new Set(playable.flatMap(s => s.visibleParticipantIds))];
      return { imageArtifactId: playable[0]!.imageArtifactId, shots, localization: { count: visible.length, anchors: shots.overview?.anchors ?? [], verifiedParticipantIds: visible } };
    }
    const image = await readVisualArtifact(db, gameId, scene.candidateArtifactId);
    const imageArtifactId = await storeVisualArtifact(db, gameId, image);
    await options.onImage?.(imageArtifactId);
    await options.onStep?.("verifying");
    const localization = await localize(image, references, "panorama-localization:v1");
    const overview = await shot(image, ids, localization);
    // Crops inherit verified geometry; no more paid calls can invalidate this scene.
    const crops = localization.anchors.length === overview.visibleParticipantIds.length
      ? await cropVisualScene(image, localization.anchors) : [];
    const groups = await Promise.all(crops.map(crop => {
      const visible = crop.anchors.map(a => a.playerId);
      return shot(crop.image, visible, { count: visible.length, anchors: crop.anchors, verifiedParticipantIds: visible });
    }));
    const shots: VisualShotPresentation<StoredVisualShot> = { mode: groups.length > 1 ? "groups" : "scene", overview, groups };
    return { imageArtifactId, localization, shots };
}
