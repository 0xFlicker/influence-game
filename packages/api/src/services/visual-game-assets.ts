import { draftImageHash, readAgentDraftImage } from "./agent-draft-images.js";
import { createDB } from "../db/index.js";
import { loadPayloads, storeFields } from "./payload-storage.js";
import { createHash } from "node:crypto";
import { validHeadRectangle } from "@influence/engine/character-portrait";
import type { VisualBoundaryGuard, VisualTransaction } from "./visual-execution-boundary.js";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, realpath } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import { resolveVisualFallbackConfig, resolveVisualRoomBackground, VISUAL_HOUSE_STYLE, VISUAL_ROOMS, visualRoomBackgroundKey, visualRoomDefinition, type FrozenVisualProfile, type VisualImageModelId } from "@influence/engine/visual-mode";
import { readGameVisualImageConfig } from "./visual-policy.js";
import { savedVisualImageModel } from "./visual-image-provider.js";
import { schema, type DrizzleDB } from "../db/index.js";
import { getHousePortraitKey, HOUSE_PORTRAIT_KEYS } from "@influence/engine";
import { HOUSE_BODY_ART, bundledHouseBody } from "@influence/engine/house-character-art";
import { isValidLocalStorageKey, readLocalUpload, ownedPublicObjectStorageKey, resolvePublicObjectDeliveryUrl } from "../lib/storage.js";
import { renderVisualAssetBestEffort } from "./visual-render-journal.js";
import { readVisualArtifact, storeVisualArtifact } from "./visual-scene-store.js";
import { CUTOUT_RECIPE, cutoutMode } from "./character-cutouts.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import sharp from "sharp";

export class VisualRecoveryRequired extends Error {
  constructor(message: string) { super(message); this.name = "VisualRecoveryRequired"; }
}

type VisualProfile = Pick<FrozenVisualProfile, "name" | "personaKey">;

/** Only application-owned uploads or bundled persona art enter provider requests. */
export async function readVisualProfileImage(
  url: string | null,
  profile: VisualProfile,
  access?: { db?: Pick<DrizzleDB, "select">; userId?: string; signal?: AbortSignal },
): Promise<Buffer> {
  const privateHash = draftImageHash(url);
  if (privateHash) {
    return readAgentDraftImage(access?.db ?? createDB(), privateHash, access?.userId, {
      signal: access?.signal,
    });
  }
  const source = visualProfileImageSource(url, profile);
  if (source.kind === "bundled") {
    const bytes = await readFile(source.file);
    if (source.sha256 && createHash("sha256").update(bytes).digest("hex") !== source.sha256) throw new Error("Bundled House full-body integrity mismatch");
    return bytes;
  }
  if (source.kind === "local") {
    const image = await readLocalUpload(source.key);
    if (!image) throw new Error("Visual upload is unavailable");
    return image.body;
  }
  const maxBytes = /^characters\/[a-f0-9]{64}\.png$/.test(source.key) ? 32 * 1024 * 1024 : 16_000_000;
  const controller = new AbortController();
  const externalSignal = access?.signal;
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, 30_000);
  timer.unref?.();
  try {
    const response = await fetch(source.url, { redirect: "error", signal: controller.signal });
    if (!response.ok || Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new Error("Visual reference download failed");
    const image = Buffer.from(await response.arrayBuffer());
    if (image.length > maxBytes) throw new Error("Visual reference exceeds the image upload limit");
    return image;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export function bundledPersonaAssetRoot(): string {
  const directory = process.env.INFLUENCE_PERSONA_ASSET_DIR;
  return directory
    ? resolve(directory)
    : fileURLToPath(new URL("../../../web/public/avatars/personas", import.meta.url));
}

export type TrustedBundledPersonaAssetResult =
  | { status: "ready"; path: string; canonicalPath: string; contentType: "image/png" | "image/webp"; sha256?: string }
  | { status: "missing_canonical"; path: string; contentType: "image/png" | "image/webp"; sha256?: string }
  | { status: "untrusted" };

/**
 * Validates a cached or resolved bundled persona path against the exact allowlist
 * under the current trusted persona root and enforces symlink confinement.
 */
export async function resolveTrustedBundledPersonaFile(
  rawFile: unknown,
  imageKind: "portrait" | "body",
): Promise<TrustedBundledPersonaAssetResult> {
  if (typeof rawFile !== "string" || !rawFile) return { status: "untrusted" };
  let decodedPath = rawFile;
  if (rawFile.startsWith("file://")) {
    try {
      decodedPath = fileURLToPath(rawFile);
    } catch {
      return { status: "untrusted" };
    }
  }
  const root = bundledPersonaAssetRoot();
  const normalizedCandidate = resolve(decodedPath);
  const allowed =
    imageKind === "body"
      ? Object.values(HOUSE_BODY_ART).map((art) => ({
          canonicalPath: resolve(root, art.url.slice("/avatars/personas/".length)),
          contentType: "image/webp" as const,
          sha256: art.sha256,
        }))
      : HOUSE_PORTRAIT_KEYS.map((key) => ({
          canonicalPath: resolve(root, `${key}.png`),
          contentType: "image/png" as const,
          sha256: undefined,
        }));
  const matched = allowed.find((entry) => entry.canonicalPath === normalizedCandidate);
  if (!matched) return { status: "untrusted" };

  let resolvedRoot: string;
  try {
    resolvedRoot = await realpath(root);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing_canonical", path: matched.canonicalPath, contentType: matched.contentType, sha256: matched.sha256 };
    }
    return { status: "untrusted" };
  }

  let resolvedFile: string;
  try {
    resolvedFile = await realpath(matched.canonicalPath);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing_canonical", path: matched.canonicalPath, contentType: matched.contentType, sha256: matched.sha256 };
    }
    return { status: "untrusted" };
  }

  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  if (resolvedFile !== resolvedRoot && !resolvedFile.startsWith(rootPrefix)) {
    return { status: "untrusted" };
  }
  return {
    status: "ready",
    path: resolvedFile,
    canonicalPath: matched.canonicalPath,
    contentType: matched.contentType,
    sha256: matched.sha256,
  };
}

export function visualProfileImageSource(url: string | null, profile: VisualProfile) {
  const root = bundledPersonaAssetRoot();
  const bundled = bundledHouseBody(url);
  if (bundled) {
    const relative = bundled.url.slice("/avatars/personas/".length);
    const file = join(root, relative);
    return { kind: "bundled", file, contentType: "image/webp", sha256: bundled.sha256 } as const;
  }
  // Match the exact bundled allowlist for explicit URLs.
  const portraitKey = HOUSE_PORTRAIT_KEYS.find(key => url === `/avatars/personas/${key}.png`);
  if (!url || portraitKey) {
    const key = portraitKey ?? getHousePortraitKey(profile.name, profile.personaKey);
    const file = join(root, `${key}.png`);
    return { kind: "bundled", file, contentType: "image/png", sha256: undefined } as const;
  }
  const parsed = new URL(url, "http://visual.invalid");
  if (parsed.pathname === "/api/uploads/local") {
    const key = parsed.searchParams.get("key");
    if (!key || !isValidLocalStorageKey(key)) throw new Error("Visual upload is missing its storage key");
    return { kind: "local", key } as const;
  }
  const key = ownedPublicObjectStorageKey(url);
  if (!key) throw new Error("Visual reference must use application image storage");
  return { kind: "public", key, url: resolvePublicObjectDeliveryUrl(url) } as const;
}

export interface ActiveVisualRoomRequirement {
  roomId: import("@influence/engine/visual-mode").VisualRoomId;
  version: number;
  /** True when resuming a frozen boundary admitted with an intentionally absent backdrop (best effort). */
  allowMissingBackground?: boolean;
}

/**
 * Determine which room-background version a game boundary requires:
 * - An explicit active room boundary (such as resuming a persisted v1 Tribunal scene) pins its exact version.
 * - Already-ready historical games keep their frozen v1 room backgrounds for inactive rooms instead of
 *   eagerly triggering paid v2 room generation before a new boundary actually needs the upgrade.
 * - Brand-new games and rooms with no saved background yet require the current room definition version.
 */
export function requiredVisualRoomVersion(
  assets: { status: string; backgrounds: Partial<Record<import("@influence/engine/visual-mode").VisualRoomBackgroundKey, string>> },
  roomId: import("@influence/engine/visual-mode").VisualRoomId,
  activeRoom?: ActiveVisualRoomRequirement,
): number {
  if (activeRoom?.roomId === roomId) return activeRoom.version;
  const currentVersion = VISUAL_ROOMS[roomId].version;
  if (
    assets.status === "ready"
    && currentVersion > 1
    && !resolveVisualRoomBackground(assets.backgrounds, roomId, currentVersion)
    && resolveVisualRoomBackground(assets.backgrounds, roomId, 1)
  ) {
    return 1;
  }
  return currentVersion;
}

export async function prepareVisualGameAssets(
  db: DrizzleDB,
  gameId: string,
  assertBoundary: VisualBoundaryGuard,
  options: { activeRoom?: ActiveVisualRoomRequirement } = {},
) {
  const write = async (mutation: (tx: VisualTransaction) => Promise<unknown>) => db.transaction(async (tx) => { await assertBoundary(tx); await mutation(tx); });
  await assertBoundary();
  let [assets] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, gameId));
  if (!assets) {
    const players = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
    const profiles: FrozenVisualProfile[] = players.map((player) => {
      const persona = JSON.parse(player.persona) as Record<string, unknown>;
      const string = (key: string) => typeof persona[key] === "string" ? persona[key] : null;
      return { id: player.id, name: string("name") ?? player.id, personaKey: string("personaKey") ?? "",
        headPosition: persona.headPosition as FrozenVisualProfile["headPosition"], avatarUrl: string("avatarUrl"), fullBodyReferenceUrl: string("fullBodyReferenceUrl"), performanceInstructions: string("performanceInstructions") ?? "" };
    });
    await write(async (tx) => tx.insert(schema.visualGameAssets).values({ gameId, profiles }).onConflictDoNothing());
    [assets] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, gameId));
  }
  if (!assets) throw new Error("Visual profiles were not frozen");
  
  const isRoomSatisfied = (room: (typeof VISUAL_ROOMS)[keyof typeof VISUAL_ROOMS]) => {
    if (options.activeRoom?.roomId === room.id && options.activeRoom.allowMissingBackground) {
      return true;
    }
    return Boolean(
      resolveVisualRoomBackground(
        assets!.backgrounds,
        room.id,
        requiredVisualRoomVersion(assets!, room.id, options.activeRoom),
      ),
    );
  };
  const allRoomsReady = Object.values(VISUAL_ROOMS).every(isRoomSatisfied);
  if (assets.status === "ready" && allRoomsReady) return assets;
  const { imageModel: gameImageModel, fallback: gameFallback } = await readGameVisualImageConfig(db, gameId);
  const existingOperationModels = new Map<string, VisualImageModelId>();
  const existingOperations = await loadPayloads(
    db
      .select({
        operationKey: schema.visualRenderOperations.operationKey,
        request: schema.visualRenderOperations.request,
      })
      .from(schema.visualRenderOperations)
      .where(eq(schema.visualRenderOperations.gameId, gameId)),
  );
  for (const operation of existingOperations) {
    const model = savedVisualImageModel(operation.request);
    if (model) existingOperationModels.set(operation.operationKey, model);
  }
  const operationConfig = (operationKey: string) => {
    const imageModel = existingOperationModels.get(operationKey) ?? gameImageModel;
    return {
      imageModel,
      fallback: resolveVisualFallbackConfig({
        visualImageModel: imageModel,
        visualFallbackImageModel: gameFallback.model,
        visualFallbackTrigger: gameFallback.trigger,
      }),
    };
  };
  const save = async () => {
    await assertBoundary();
    await write((tx) => tx.update(schema.visualGameAssets).set({ cast: assets!.cast, portraits: assets!.portraits, backgrounds: assets!.backgrounds }).where(eq(schema.visualGameAssets.gameId, gameId)));
  };
  try {
    for (const profile of assets.profiles) {
      if (assets.cast.some((member) => member.id === profile.id)) continue;
      const portraitId = assets.portraits[profile.id] ?? await storeVisualArtifact(db, gameId, await readVisualProfileImage(profile.avatarUrl, profile));
      assets.portraits[profile.id] = portraitId;
      await save();
      const profileOpKey = `profile:${profile.id}:full-body:v1`;
      const profileConfig = operationConfig(profileOpKey);
      const preparedReference = profile.fullBodyReferenceUrl
        ? await readVisualProfileImage(profile.fullBodyReferenceUrl, profile)
        : (await renderVisualAssetBestEffort(db, { gameId, operationKey: profileOpKey, beforeDispatch: assertBoundary, fallback: profileConfig.fallback,
            request: { operation: "edit", background: "transparent", width: 1024, height: 1536, references: [await readVisualArtifact(db, gameId, portraitId)], imageModel: profileConfig.imageModel,
              prompt: `Create a photorealistic full-body character reference of this exact contestant, ${profile.name}. Preserve their face, hair and distinguishing features. Neutral standing pose, entire body and shoes visible, simple contemporary clothing with a distinct reproducible silhouette and color palette, transparent background with real alpha, no scenery or floor. No labels or text. Performance direction: ${profile.performanceInstructions}` } }))?.image;
      const reference = preparedReference ?? await readVisualArtifact(db, gameId, portraitId);
      const head = profile.headPosition;
      const headRectangle = preparedReference && head?.confirmation && head.sourceUrl === profile.fullBodyReferenceUrl
        && createHash("sha256").update(preparedReference).digest("hex") === head.sourceHash && validHeadRectangle(head.rect) ? head.rect : undefined;
      assets.cast.push({ headRectangle, id: profile.id, name: profile.name, referenceArtifactId: await storeVisualArtifact(db, gameId, reference), portraitFallback: !preparedReference, performanceInstructions: profile.performanceInstructions });
      await save();
      if (preparedReference && (await sharp(preparedReference).stats()).isOpaque) {
        const member = assets.cast.at(-1)!;
        const demandId = crypto.randomUUID();
        await write(tx => tx.insert(schema.characterCutoutDemands).values({ id: demandId, gameId, playerId: profile.id,
          sourceKey: `/api/games/${gameId}/visual/artifacts/${member.referenceArtifactId}`, recipe: CUTOUT_RECIPE }).onConflictDoNothing());
        if (cutoutMode() !== "disabled") {
          fireAndForgetAsyncJob("character_cutout_dispatch", demandId);
        }
      }
    }
    for (const room of Object.values(VISUAL_ROOMS)) {
      if (options.activeRoom?.roomId === room.id && options.activeRoom.allowMissingBackground) continue;
      const targetVersion = requiredVisualRoomVersion(assets, room.id, options.activeRoom);
      const roomDef = visualRoomDefinition(room.id, targetVersion);
      const backgroundKey = visualRoomBackgroundKey(room.id, targetVersion);
      if (resolveVisualRoomBackground(assets.backgrounds, room.id, targetVersion)) continue;
      const [saved] = await loadPayloads(db.select().from(schema.visualRoomLibrary).where(and(eq(schema.visualRoomLibrary.roomId, room.id), eq(schema.visualRoomLibrary.version, targetVersion))));
      const roomOpKey = `background:${room.id}:v${targetVersion}`;
      const roomConfig = operationConfig(roomOpKey);
      const roomPrompt = room.id === "diary"
        ? `${VISUAL_HOUSE_STYLE}. Empty setting: ${roomDef.name}. ${roomDef.direction}. Close, personal, quiet eye-level confessional camera view with zero people and no text. Center one inviting empty high-backed confessional armchair facing the camera with deep purple velvet curtains framing the left and right sides and generous headroom above the chair. No microphones, cameras, or clutter.`
        : room.id === "tribunal" && targetVersion >= 2
          ? `${VISUAL_HOUSE_STYLE}. Empty setting: ${roomDef.name}. ${roomDef.direction}. Wide room view, zero people, no text. Show three matching dark wood and charcoal upholstered armchairs arranged in one open semicircular arc against a calm neutral matte charcoal plaster wall with subtle dark wood trim, generous headroom, unobstructed floor space in front of the chairs, and explicitly no coffee table, center table, podium, windows, or busy doorways behind the seats.`
          : `${VISUAL_HOUSE_STYLE}. Empty setting: ${roomDef.name}. ${roomDef.direction}. Wide room view, no people, no text. Preserve uncluttered conversational furniture sections with generous headroom: ${JSON.stringify(roomDef.sections)}. This is a lived-in social strategy game house, not a clinical studio.`;
      const image = saved?.image ?? (await renderVisualAssetBestEffort(db, { gameId, operationKey: roomOpKey, beforeDispatch: assertBoundary, fallback: roomConfig.fallback,
        request: { operation: "create", background: "opaque", width: 1536, height: 864, references: [], imageModel: roomConfig.imageModel, prompt: roomPrompt } }))?.image;
      if (!image) continue;
      await assertBoundary();
      await write(async (tx) => tx.insert(schema.visualRoomLibrary).values(await storeFields({ roomId: room.id, version: targetVersion, image: Buffer.from(image) }, {"image":"image"})).onConflictDoNothing());
      const [accepted] = await loadPayloads(db.select().from(schema.visualRoomLibrary).where(and(eq(schema.visualRoomLibrary.roomId, room.id), eq(schema.visualRoomLibrary.version, targetVersion))));
      assets.backgrounds[backgroundKey] = await storeVisualArtifact(db, gameId, accepted!.image);
      await save();
    }
    await assertBoundary();
    await write((tx) => tx.update(schema.visualGameAssets).set({ status: "ready", failure: null }).where(eq(schema.visualGameAssets.gameId, gameId)));
    return { ...assets, status: "ready" as const };
  } catch (error) {
    await assertBoundary();
    const message = error instanceof Error ? error.message : "Visual asset preparation failed";
    await write((tx) => tx.update(schema.visualGameAssets).set({ status: "failed", failure: message }).where(eq(schema.visualGameAssets.gameId, gameId)));
    throw new VisualRecoveryRequired(message);
  }
}
