import { audioReadySequence, isCompletedGameAudioSettled } from "./audio-frontier.js";
import { readRetrospectivePresentation } from "./retrospective-retakes.js";
import { assertStoredPayload, readPayload, type StoredPayload } from "./payload-storage.js";
import { werewolfVisualPause } from "./werewolf-visual-policy.js";
import { isViewerGame } from "./game-visibility.js";
import { inArray, and, desc, eq, isNotNull, isNull, lte, or } from "drizzle-orm";
import { projectWerewolfPresentation, type WerewolfPresentation } from "@influence/engine/werewolf/presentation";
import type { WerewolfPlayer } from "@influence/engine/werewolf";
import type { WerewolfAudience } from "@influence/engine/werewolf/observation";
import type { StoredVisualShot, VisualShot } from "@influence/engine/visual-mode";
import type {WerewolfWatchWindow} from "@influence/engine/werewolf/watch-contract";
import {
  buildWerewolfWatchPositionIndex,
  mapWerewolfWatchCue,
  projectWerewolfProductionWatch,
  projectWerewolfWatch,
  type WerewolfWatchPositionIndex,
  type WerewolfWatchStaging,
} from "@influence/engine/werewolf/watch";
import { schema, type DrizzleDB } from "../db/index.js";
import { resolveOptionalPublicObjectDeliveryUrl } from "../lib/storage.js";
import { readWerewolfEvents, readWerewolfNarratedEvents, WerewolfGameError } from "./werewolf-games.js";
import { werewolfReferenceMetadata, WEREWOLF_AUTO_PUBLISHER } from "./werewolf-production.js";
import { readVisualProfileImage, visualProfileImageSource } from "./visual-game-assets.js";
import { isValidLocalStorageKey, ownedPublicObjectStorageKey, resolvePublicObjectDeliveryUrl } from "../lib/storage.js";
import { draftImageHash, readAgentDraftImageReference } from "./agent-draft-images.js";
import { gamePlayerModelPreference } from "./game-player-model-preference.js";

async function findPublicStartedWerewolf(db: Pick<DrizzleDB, "select">, id: string) {
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game)) throw new WerewolfGameError("Game not found", 404);
  if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
  return game;
}

/** One audience-safe prefix, plus an exact public version; no producer DTO escapes. */
export async function readWerewolfPresentation(db: DrizzleDB, id: string, audience: WerewolfAudience, cursor?: number, publicationCutoff = new Date().toISOString()) {
  const game = await findPublicStartedWerewolf(db, id);
  const [ready, rawEvents, rows] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfNarratedEvents(db, game.id, audience),
    publishedWerewolfScenes(db, game.id, publicationCutoff, false, game.config),
  ]);
  const events = rawEvents.filter(event => ready === null || event.sequence <= ready || ready === 0 && event.type === "werewolf.started");
  const awaitingOpening = JSON.parse(game.config).houseNarrationVersion === 1 && events.length === 1 && !events[0]?.houseNarrationCallIds;
  const frame = projectWerewolfPresentation(events, audience, ready === 0 || awaitingOpening ? 1 : cursor);
  if (ready === 0 || awaitingOpening) {frame.view={...frame.view,entries:[],cursor:0};frame.latestCursor=0;}
  const references = await werewolfReferenceMetadata(db, game.id, events.find(event => event.type === "werewolf.started")?.payload.players);
  const referenceByPlayer = new Map(references.map(ref => [ref.profile.id, ref]));
  const { scene, permitted } = bindWerewolfScene(rows, game.id, audience, frame.view.cursor, publicationCutoff, frame);
  const root = `/api/werewolf/${encodeURIComponent(game.id)}`;
  const query = `audience=${audience}&cursor=${frame.view.cursor}&publishedBefore=${encodeURIComponent(publicationCutoff)}`;
  const view = { ...frame.view, players: frame.view.players.map(player => {
    const reference = referenceByPlayer.get(player.id);
    const transparentBodyUrl = reference?.kind === "full_body" ? resolveOptionalPublicObjectDeliveryUrl(reference.transparentUrl) : null;
    return { ...player, avatarUrl: `${root}/characters/${encodeURIComponent(player.id)}?${query}`,
      fullBodyReferenceUrl: reference?.kind === "full_body" ? transparentBodyUrl ?? `${root}/characters/${encodeURIComponent(player.id)}?${query}&image=body` : null,
      ...(reference?.profile.headPosition ? { headRectangle: reference.profile.headPosition.rect } : {}) };
  }) };
  const presentation: WerewolfPresentation = { slug: game.slug, status: game.status, latestCursor: frame.latestCursor, publicationCutoff,
    view, scene };
  return { presentation, permitted };
}
async function readWerewolfOpeningPlayers(db: Pick<DrizzleDB, "select">, gameId: string) {
  const [row] = await db.select({ event: schema.werewolfEvents.event }).from(schema.werewolfEvents)
    .where(and(eq(schema.werewolfEvents.gameId, gameId), eq(schema.werewolfEvents.sequence, 1)));
  if (!row) return [];
  const { event } = row;
  if (event.type !== "werewolf.started" || event.gameId !== gameId || event.sequence !== 1) {
    throw new Error("Invalid frozen Werewolf cast");
  }
  return event.payload.players;
}

export type CachedWerewolfCharacterRef = NonNullable<Awaited<ReturnType<typeof resolvePublicWerewolfCharacter>>>;

export type ParsedCachedWerewolfCharacterRef =
  | { status: "negative" }
  | { status: "valid"; ref: CachedWerewolfCharacterRef }
  | { status: "malformed" };

/**
 * Strictly validates a persisted `werewolf-characters` entry before delivery or warmer merge.
 * Reserves authoritative negative hits for explicit `null`, validates discriminated source refs,
 * and requires binary `assertStoredPayload` invariants for private payload references.
 */
export function parseCachedWerewolfCharacterRef(raw: unknown): ParsedCachedWerewolfCharacterRef {
  if (raw === null) return { status: "negative" };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "malformed" };
  const candidate = raw as Record<string, unknown>;
  if ("kind" in candidate) {
    if (candidate.kind === "bundled") {
      if (typeof candidate.file !== "string" || typeof candidate.contentType !== "string") {
        return { status: "malformed" };
      }
      return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
    }
    if (candidate.kind === "local") {
      if (typeof candidate.key !== "string" || !isValidLocalStorageKey(candidate.key)) return { status: "malformed" };
      return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
    }
    if (candidate.kind === "public") {
      if (typeof candidate.key !== "string" || !candidate.key || typeof candidate.url !== "string" || !candidate.url) {
        return { status: "malformed" };
      }
      try {
        const ownedKey = ownedPublicObjectStorageKey(candidate.url);
        if (!ownedKey || ownedKey !== candidate.key || resolvePublicObjectDeliveryUrl(candidate.url) !== candidate.url) {
          return { status: "malformed" };
        }
      } catch {
        return { status: "malformed" };
      }
      return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
    }
    return { status: "malformed" };
  }
  try {
    assertStoredPayload(raw);
    if (
      raw.codec !== "binary"
      || raw.byteLength !== raw.storedByteLength
      || raw.sha256 !== raw.storedSha256
    ) {
      return { status: "malformed" };
    }
    return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
  } catch {
    return { status: "malformed" };
  }
}

export async function resolvePublicWerewolfCharacter(db: Pick<DrizzleDB, "select">, id: string, playerId: string, image: "portrait" | "body") {
  const game = await findPublicStartedWerewolf(db, id);
  const players = await readWerewolfOpeningPlayers(db, game.id);
  // Both audiences show the full opening cast at every cursor, including eliminated players.
  const player = players.find(player => player.id === playerId);
  if (!player) throw new WerewolfGameError("Character not found", 404);
  const asset = await resolveFrozenWerewolfCharacter(db, game.id, [player], playerId, image);
  if (!asset || "key" in asset) return asset;
  const draft = draftImageHash(asset.url);
  return draft ? readAgentDraftImageReference(db, draft) : visualProfileImageSource(asset.url, asset.profile);
}

export async function readWerewolfCharacter(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  playerId: string,
  image: "portrait" | "body" = "portrait",
  availableHashes?: readonly string[],
  options?: { signal?: AbortSignal },
) {
  const players = await readWerewolfOpeningPlayers(db, gameId);
  const player = players.find(player => player.id === playerId);
  if (!player) return null;
  // Studio's frozen allowlist covers the entire cast and must be validated as a set.
  const asset = await resolveFrozenWerewolfCharacter(db, gameId, availableHashes ? players : [player], playerId, image, availableHashes, options);
  if (!asset) return null;
  return "key" in asset
    ? readPayload(asset, options)
    : readVisualProfileImage(asset.url, asset.profile, { signal: options?.signal });
}

type CharacterSource = { url: string | null; profile: Parameters<typeof readVisualProfileImage>[1] };

async function resolveFrozenWerewolfCharacter(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  players: readonly WerewolfPlayer[],
  playerId: string,
  image: "portrait" | "body",
  availableHashes?: readonly string[],
  options?: { signal?: AbortSignal },
): Promise<CharacterSource | StoredPayload<Buffer> | null> {
  const ref = (await werewolfReferenceMetadata(db, gameId, players, { availableHashes, signal: options?.signal })).find(ref => ref.profile.id === playerId);
  if (!ref) return null;
  const hash = image === "body" ? (ref.kind === "full_body" ? ref.bodyHash : null) : ref.portraitHash;
  const deliverableDerivativeUrl = (url: string | null): string | null => {
    const resolved = resolveOptionalPublicObjectDeliveryUrl(url);
    if (!resolved) return null;
    if (draftImageHash(resolved)) return resolved;
    try {
      visualProfileImageSource(resolved, ref.profile);
      return resolved;
    } catch {
      return null;
    }
  };
  if (image === "body" && ref.kind === "full_body") {
    const transparent = deliverableDerivativeUrl(ref.transparentUrl);
    if (transparent) return { url: transparent, profile: ref.profile };
  }
  if (image === "portrait") {
    const portraitTransparent = deliverableDerivativeUrl(ref.portraitTransparentUrl);
    if (portraitTransparent) return { url: portraitTransparent, profile: ref.profile };
  }
  const prepared = image === "body" ? ref.bodyPayload : ref.portraitPayload;
  if (prepared) return prepared;
  if (image === "body" && ref.bundled && ref.kind === "full_body") return { url: ref.profile.fullBodyReferenceUrl, profile: ref.profile };
  if (hash) {
    const [asset] = await db.select({ bytes: schema.agentContentAssets.bytes }).from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, hash));
    return asset?.bytes ?? null;
  }
  return image === "portrait" && ref.bundled ? { url: null, profile: ref.profile } : null;
}

export async function publishedWerewolfScenes(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  publicationCutoff: string,
  strictCutoff = false,
  gameConfig?: string,
) {
  const configText = gameConfig !== undefined
    ? gameConfig
    : (await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId)))[0]?.config;
  const recoveryIds: string[] = configText ? JSON.parse(configText).visualRecoveryPublications ?? [] : [];
  const before = lte(schema.visualMediaPublications.createdAt, publicationCutoff);

  const rows = await db.select({ scene: schema.visualScenes, publication: schema.visualMediaPublications, version: schema.visualMediaVersions })
    .from(schema.visualScenes)
    .innerJoin(schema.visualMediaPublications, and(eq(schema.visualMediaPublications.sceneId, schema.visualScenes.id), eq(schema.visualMediaPublications.audience, "public"), strictCutoff ? before : or(inArray(schema.visualMediaPublications.id,recoveryIds), before, and(eq(schema.visualMediaPublications.operatorId, WEREWOLF_AUTO_PUBLISHER), eq(schema.visualMediaPublications.revision, 1)))))
    .innerJoin(schema.visualMediaVersions, eq(schema.visualMediaVersions.id, schema.visualMediaPublications.versionId))
    .where(and(eq(schema.visualScenes.gameId, gameId)))
    .orderBy(desc(schema.visualScenes.boundarySequence), desc(schema.visualMediaPublications.revision));
  const formIds = [...new Set(rows.flatMap(row => row.version.plan.cast.filter(member => member.variant?.kind === "werewolf" && member.variant.resolved).map(member => member.referenceArtifactId)))];
  const cutouts = formIds.length ? await db.select().from(schema.visualCharacterCutouts).where(and(
    inArray(schema.visualCharacterCutouts.sourceArtifactId, formIds), strictCutoff ? lte(schema.visualCharacterCutouts.createdAt, new Date(publicationCutoff)) : undefined,
  )) : [];
  const bySource = new Map(cutouts.map(cutout => [cutout.sourceArtifactId, cutout.artifactId]));
  // Derive presentation only; preserve generation inputs and published plans.
  // Both watch and Studio/export bind these same audience-checked artifact IDs.
  return rows.map(row => ({ ...row, version: { ...row.version, plan: { ...row.version.plan,
    cast: row.version.plan.cast.map(member => member.variant?.kind === "werewolf" && member.variant.resolved && bySource.has(member.referenceArtifactId)
      ? { ...member, referenceArtifactId: bySource.get(member.referenceArtifactId)! } : member),
  } } }));
}
export function bindWerewolfScene(rows: Awaited<ReturnType<typeof publishedWerewolfScenes>>, gameId: string, audience: WerewolfAudience, cursor: number, publicationCutoff: string, frame: WerewolfWatchStaging, productionSnapshot?: object) {
  // Introductions use frozen individual art, including games with old lobby renders.
  if (frame.roomId === null && frame.purpose !== "hunt" || audience === "mystery" && frame.purpose !== "village") return { scene: null, permitted: new Set<string>(), wolfForms: {} as Record<string, string> };
  const root = productionSnapshot ? `/api/admin/production/games/${encodeURIComponent(gameId)}/source` : `/api/werewolf/${encodeURIComponent(gameId)}`;
  const query = productionSnapshot ? `snapshot=${encodeURIComponent(JSON.stringify(productionSnapshot))}` : `audience=${audience}&cursor=${cursor}&publishedBefore=${encodeURIComponent(publicationCutoff)}`;
  const mediaUrl = (asset: string) => `${root}/media/${encodeURIComponent(asset)}?${query}`;
  const participantSet = new Set(frame.participantIds);
  // Membership must match exactly: never substitute a future or pre-death cast.
  const latest: typeof rows = [];
  const seenLatest = new Set<string>();
  for (const row of rows) {
    if (seenLatest.has(row.scene.id)) continue;
    if (row.scene.roomId !== frame.roomId || row.scene.boundarySequence > frame.boundary) continue;
    if (frame.purpose === "hunt"
      ? !(row.version.plan.direction?.purpose === "werewolf-hunt" && (row.version.plan.direction.doctorSaved === true) === ("doctorSaved" in frame && frame.doctorSaved === true))
      : !(!row.version.plan.direction || row.version.plan.direction.purpose === `werewolf-${frame.purpose}`)) continue;
    seenLatest.add(row.scene.id);
    latest.push(row);
  }
  const selected = latest.find(row => row.version.plan.cast.length === frame.participantIds.length && row.version.plan.cast.every(p => participantSet.has(p.id)));
  const permitted = new Set<string>();
  const wolfForms: Record<string, string> = {};
  if (audience === "omniscient" && (frame.purpose === "pack" || frame.purpose === "hunt")) {
    // A missing hunt composite can still reuse forms from an earlier published pack.
    // Prefer the selected composition's forms, then the latest permitted version per scene.
    const published: typeof rows = [];
    const seenPublished = new Set<string>();
    for (const row of rows) {
      if (row.scene.boundarySequence > frame.boundary || seenPublished.has(row.scene.id)) continue;
      seenPublished.add(row.scene.id);
      published.push(row);
    }
    for (const row of [...(selected ? [selected] : []), ...published]) {
      if (!["werewolf-pack", "werewolf-hunt"].includes(row.version.plan.direction?.purpose ?? "")) continue;
      for (const member of row.version.plan.cast) if (participantSet.has(member.id) && !wolfForms[member.id] && member.variant?.kind === "werewolf" && member.variant.resolved) {
        permitted.add(member.referenceArtifactId);
        wolfForms[member.id] = mediaUrl(member.referenceArtifactId);
      }
    }
  }
  const convert = (shot: StoredVisualShot): VisualShot => {
    permitted.add(shot.imageArtifactId);
    return { imageUrl: mediaUrl(shot.imageArtifactId), annotatedImageUrl: "", participantIds: shot.participantIds, visibleParticipantIds: shot.visibleParticipantIds, anchors: shot.anchors, pointers: shot.pointers };
  };
  let scene: WerewolfPresentation["scene"] = null;
  if (selected && frame.roomId) {
    const { version } = selected;
    permitted.add(version.imageArtifactId);
    scene = { id: selected.scene.id, roomId: frame.roomId, version: version.version,
      imageUrl: mediaUrl(version.imageArtifactId), annotatedImageUrl: "", participantIds: frame.participantIds,
      anchors: version.localization.anchors,
      ...(version.shots ? { shots: { mode: version.shots.mode, groups: version.shots.groups.map(convert), overview: version.shots.overview ? convert(version.shots.overview) : null } } : {}) };
  }
  return { scene, permitted, wolfForms };
}

/** Bounded browser projection. No history prefixes, raw journals or private staging coordinates escape. */
export async function readWerewolfWatch(db: DrizzleDB, id: string, audience: WerewolfAudience, fromCursor: number, limit: number, publicationCutoff = new Date().toISOString()): Promise<WerewolfWatchWindow> {
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game)) throw new WerewolfGameError("Game not found", 404);
  if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
  const [ready, rawEvents, rows, seats] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfNarratedEvents(db, game.id, audience),
    publishedWerewolfScenes(db, game.id, publicationCutoff, false, game.config),
    db.select({ id: schema.werewolfLobbySeats.id, modelPreference: schema.werewolfLobbySeats.modelPreference })
      .from(schema.werewolfLobbySeats).where(eq(schema.werewolfLobbySeats.gameId, game.id)),
  ]);
  const events = rawEvents.filter(event => ready === null || event.sequence <= ready || ready === 0 && event.type === "werewolf.started");
  const openingPlayers = events.find(event => event.type === "werewolf.started")?.payload.players;
  const [retakes, references] = await Promise.all([
    readRetrospectivePresentation(db, game.id, events, publicationCutoff),
    werewolfReferenceMetadata(db, game.id, openingPlayers),
  ]);
  const projection = projectWerewolfWatch(events, audience, fromCursor, limit, (staging, cursor, ids) => {
    const {wolfForms} = bindWerewolfScene(rows, game.id, audience, cursor, publicationCutoff, staging);
    return ids.some(id => Boolean(wolfForms[id]));
  }, retakes);
  const config = JSON.parse(game.config);
  const preferences = new Map(seats.map(seat => [seat.id, seat.modelPreference]));
  const watch = materializeWerewolfWatch(projection, { id: game.id, slug: game.slug, status: game.status, visualPaused: game.status === "suspended" && Boolean(werewolfVisualPause(config)) }, audience, publicationCutoff, rows, references);
  const awaitingOpening = config.houseNarrationVersion === 1 && events.length === 1 && !events[0]?.houseNarrationCallIds;
  return { ...watch, ...((ready === 0 || awaitingOpening) && {moments:[],navigation:[],playback:[],media:{},latestCursor:0,fromCursor:1,throughCursor:0}), players: watch.players.map(player => ({ ...player, ...gamePlayerModelPreference(config, player.id, preferences.get(player.id)) })) };
}

/** Resolve a position against the same authorized, audio-ready prefix as watch. */
export async function readWerewolfWatchPosition(db: DrizzleDB, id: string, from: WerewolfAudience, to: WerewolfAudience, cursor: number, key: string) {
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game)) throw new WerewolfGameError("Game not found", 404);
  if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
  const [ready, rawEvents] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfNarratedEvents(db, game.id),
  ]);
  const events = rawEvents.filter(event => ready === null || event.sequence <= ready || ready === 0 && event.type === "werewolf.started");
  if (ready === 0) throw new WerewolfGameError("This replay moment is not available.", 400);
  try { return mapWerewolfWatchCue(events, from, to, cursor, key); }
  catch (error) {
    if (error instanceof Error && ["Invalid watch position", "Unavailable watch cue", "Unavailable watch position", "Invalid watch cue"].includes(error.message)) throw new WerewolfGameError(error.message, 400);
    throw error;
  }
}

/** Same media binding for live watch and fixed production prefixes. Staging and
 * reference instructions stay server-side; only accepted imagery is returned. */
export function materializeWerewolfWatch(projection: ReturnType<typeof projectWerewolfWatch>, game: { id: string; slug: string; status: string; visualPaused: boolean }, audience: WerewolfAudience, publicationCutoff: string, rows: Awaited<ReturnType<typeof publishedWerewolfScenes>>, references: Awaited<ReturnType<typeof werewolfReferenceMetadata>>, productionSnapshot?: object): WerewolfWatchWindow {
  const media: WerewolfWatchWindow["media"] = {};
  const bindings = new Map<string, {mediaKey: string | null; wolfForms: Record<string, string>}>();
  const referenceByPlayer = new Map(references.map(reference => [reference.profile.id, reference]));
  const character = (playerId: string) => productionSnapshot
    ? `/api/admin/production/games/${encodeURIComponent(game.id)}/source/characters/${encodeURIComponent(playerId)}?snapshot=${encodeURIComponent(JSON.stringify(productionSnapshot))}`
    : `/api/werewolf/${encodeURIComponent(game.id)}/characters/${encodeURIComponent(playerId)}?audience=${audience}&cursor=1&publishedBefore=${encodeURIComponent(publicationCutoff)}`;
  // Studio/export prepare every advertised URL before rendering. A reference
  // absent from the pin must use the shared stage's existing fallback instead
  // of advertising a 404 or reading today's mutable Agent Profile.
  const portrait = (id: string) => productionSnapshot && !referenceByPlayer.get(id)?.bundled && !referenceByPlayer.get(id)?.portraitHash
    ? null : character(id);
  const body = (id: string) => {
    const reference = referenceByPlayer.get(id);
    if (reference?.kind !== "full_body") return null;
    return reference.transparentUrl ?? `${character(id)}&image=body`;
  };
  const identity = <T extends { id: string }>(player: T) => {
    const head = referenceByPlayer.get(player.id)?.profile.headPosition;
    return { ...player, avatarUrl: portrait(player.id), fullBodyReferenceUrl: body(player.id),
      ...(head ? { headRectangle: head.rect } : {}) };
  };
  const moments = projection.moments.map(({staging, ...moment}) => {
    const binding = JSON.stringify(staging);
    let bound = bindings.get(binding);
    if (!bound) {
      const {scene, wolfForms} = bindWerewolfScene(rows, game.id, audience, moment.cursor, publicationCutoff, staging, productionSnapshot);
      const mediaKey = scene ? `${scene.id}:${scene.version}` : null;
      if (scene && mediaKey && !media[mediaKey]) media[mediaKey] = scene;
      bound = {mediaKey, wolfForms};
      bindings.set(binding, bound);
    }
    const {mediaKey, wolfForms} = bound;
    return { ...moment, ...(Object.keys(wolfForms).length ? {wolfForms} : {}), ...(moment.night ? { night: { ...moment.night, before: { ...moment.night.before, players: moment.night.before.players.map(identity) } } } : {}), mediaKey, snapshot: { ...moment.snapshot, players: moment.snapshot.players.map(identity) } };
  });
  return { ...projection, slug: game.slug, status: game.status, visualPaused: game.visualPaused, audience, publicationCutoff, moments, media,
    players: projection.players.map(identity) };
}

export interface CompletedWerewolfWatchProjection {
  /** Latest createdAt/publishedAt ISO timestamp across included public scenes and retakes, or null if none. */
  latestPublicationAt: string | null;
  /** Unpaginated completed watch payload (`fromCursor = 1`, all moments/media). */
  fullWindow: WerewolfWatchWindow;
}

export function canServeCompletedWerewolfWatchProjection(
  projection: CompletedWerewolfWatchProjection,
  requestedCutoff?: string,
): boolean {
  if (requestedCutoff === undefined || projection.latestPublicationAt === null) {
    return true;
  }
  const requestedMs = Date.parse(requestedCutoff);
  const latestMs = Date.parse(projection.latestPublicationAt);
  if (!Number.isFinite(requestedMs) || !Number.isFinite(latestMs)) {
    return false;
  }
  return requestedMs >= latestMs;
}

function replacePublishedBeforeParam(url: string, oldEncoded: string, newEncoded: string): string {
  return url.includes(`publishedBefore=${oldEncoded}`)
    ? url.replaceAll(`publishedBefore=${oldEncoded}`, `publishedBefore=${newEncoded}`)
    : url;
}

function rewriteVisualShotCutoff(shot: VisualShot, oldEncoded: string, newEncoded: string): VisualShot {
  return {
    ...shot,
    imageUrl: replacePublishedBeforeParam(shot.imageUrl, oldEncoded, newEncoded),
  };
}

/**
 * Slices a cached unpaginated completed Werewolf watch projection to the exact
 * `(fromCursor, limit, requestedCutoff)` window returned by `readWerewolfWatch`.
 */
export function sliceCompletedWerewolfWatchProjection(
  projection: CompletedWerewolfWatchProjection,
  fromCursor: number,
  limit: number,
  requestedCutoff?: string,
): WerewolfWatchWindow {
  const { fullWindow } = projection;
  const effectiveCutoff = requestedCutoff ?? fullWindow.publicationCutoff;
  const rewriteUrl = effectiveCutoff !== fullWindow.publicationCutoff;
  const oldEncoded = rewriteUrl ? encodeURIComponent(fullWindow.publicationCutoff) : "";
  const newEncoded = rewriteUrl ? encodeURIComponent(effectiveCutoff) : "";
  const mapUrl = (value: string | null): string | null =>
    value && rewriteUrl ? replacePublishedBeforeParam(value, oldEncoded, newEncoded) : value;
  const mapPlayerUrls = <T extends { avatarUrl: string | null; fullBodyReferenceUrl?: string | null }>(player: T): T => {
    if (!rewriteUrl) return player;
    return {
      ...player,
      avatarUrl: mapUrl(player.avatarUrl),
      ...(player.fullBodyReferenceUrl !== undefined
        ? { fullBodyReferenceUrl: mapUrl(player.fullBodyReferenceUrl) }
        : {}),
    };
  };

  const slicedMoments = fullWindow.moments
    .filter((moment) => moment.cursor >= fromCursor && moment.cursor < fromCursor + limit)
    .map((moment) => {
      if (!rewriteUrl) return moment;
      return {
        ...moment,
        ...(moment.wolfForms
          ? {
              wolfForms: Object.fromEntries(
                Object.entries(moment.wolfForms).map(([playerId, url]) => [
                  playerId,
                  replacePublishedBeforeParam(url, oldEncoded, newEncoded),
                ]),
              ),
            }
          : {}),
        ...(moment.night
          ? {
              night: {
                ...moment.night,
                before: {
                  ...moment.night.before,
                  players: moment.night.before.players.map(mapPlayerUrls),
                },
              },
            }
          : {}),
        snapshot: {
          ...moment.snapshot,
          players: moment.snapshot.players.map(mapPlayerUrls),
        },
      };
    });

  const media: WerewolfWatchWindow["media"] = {};
  for (const moment of slicedMoments) {
    if (!moment.mediaKey || media[moment.mediaKey]) continue;
    const scene = fullWindow.media[moment.mediaKey];
    if (!scene) continue;
    media[moment.mediaKey] = rewriteUrl
      ? {
          ...scene,
          imageUrl: replacePublishedBeforeParam(scene.imageUrl, oldEncoded, newEncoded),
          ...(scene.shots
            ? {
                shots: {
                  mode: scene.shots.mode,
                  groups: scene.shots.groups.map((shot) => rewriteVisualShotCutoff(shot, oldEncoded, newEncoded)),
                  overview: scene.shots.overview
                    ? rewriteVisualShotCutoff(scene.shots.overview, oldEncoded, newEncoded)
                    : null,
                },
              }
            : {}),
        }
      : scene;
  }

  return {
    ...fullWindow,
    fromCursor,
    throughCursor: slicedMoments.at(-1)?.cursor ?? Math.min(fullWindow.latestCursor, fromCursor - 1),
    publicationCutoff: effectiveCutoff,
    players: rewriteUrl ? fullWindow.players.map(mapPlayerUrls) : fullWindow.players,
    moments: slicedMoments,
    media,
  };
}

/**
 * Builds the full unpaginated completed public Werewolf watch projection for S3
 * caching when the game is completed and its audio frontier is settled.
 */
export async function buildCompletedWerewolfWatchProjection(
  db: DrizzleDB,
  id: string,
  audience: WerewolfAudience,
  publicationCutoff = new Date().toISOString(),
): Promise<{ payload: CompletedWerewolfWatchProjection | null; shouldCache: boolean }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game) || game.status !== "completed" || !game.startedAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }
  const [ready, rawEvents, rows, seats, retakeTimestamps] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfNarratedEvents(db, game.id, audience),
    publishedWerewolfScenes(db, game.id, publicationCutoff, false, game.config),
    db
      .select({ id: schema.werewolfLobbySeats.id, modelPreference: schema.werewolfLobbySeats.modelPreference })
      .from(schema.werewolfLobbySeats)
      .where(eq(schema.werewolfLobbySeats.gameId, game.id)),
    db
      .select({ publishedAt: schema.productionRetrospectiveRetakes.publishedAt })
      .from(schema.productionRetrospectiveRetakes)
      .where(and(eq(schema.productionRetrospectiveRetakes.gameId, game.id), isNotNull(schema.productionRetrospectiveRetakes.publishedAt))),
  ]);
  const events = rawEvents.filter((event) => ready === null || event.sequence <= ready || (ready === 0 && event.type === "werewolf.started"));
  const config = JSON.parse(game.config);
  const awaitingOpening = config.houseNarrationVersion === 1 && events.length === 1 && !events[0]?.houseNarrationCallIds;
  if (ready === 0 || awaitingOpening || events.length === 0) {
    return { payload: null, shouldCache: false };
  }
  const openingPlayers = events.find((event) => event.type === "werewolf.started")?.payload.players;
  const [retakes, references] = await Promise.all([
    readRetrospectivePresentation(db, game.id, events, publicationCutoff),
    werewolfReferenceMetadata(db, game.id, openingPlayers),
  ]);
  const projection = projectWerewolfProductionWatch(
    events,
    audience,
    (staging, cursor, ids) => {
      const { wolfForms } = bindWerewolfScene(rows, game.id, audience, cursor, publicationCutoff, staging);
      return ids.some((playerId) => Boolean(wolfForms[playerId]));
    },
    retakes,
  );
  const preferences = new Map(seats.map((seat) => [seat.id, seat.modelPreference]));
  const watch = materializeWerewolfWatch(
    projection,
    { id: game.id, slug: game.slug, status: game.status, visualPaused: false },
    audience,
    publicationCutoff,
    rows,
    references,
  );
  const fullWindow: WerewolfWatchWindow = {
    ...watch,
    players: watch.players.map((player) => ({
      ...player,
      ...gamePlayerModelPreference(config, player.id, preferences.get(player.id)),
    })),
  };

  let latestPublicationMs = -1;
  const recordTimestamp = (value: string | Date | null | undefined) => {
    if (!value) return;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    if (Number.isFinite(ms) && ms > latestPublicationMs) {
      latestPublicationMs = ms;
    }
  };
  for (const row of rows) {
    recordTimestamp(row.publication.createdAt);
  }
  for (const row of retakeTimestamps) {
    recordTimestamp(row.publishedAt);
  }
  const latestPublicationAt = latestPublicationMs >= 0 ? new Date(latestPublicationMs).toISOString() : null;

  return {
    payload: { latestPublicationAt, fullWindow },
    shouldCache: true,
  };
}

export interface CompletedWerewolfMediaProjection {
  /** Latest createdAt ISO timestamp across included public scene publications, or null if none. */
  latestPublicationAt: string | null;
  latestCursor: { mystery: number; omniscient: number };
  /** Sparse cursor -> permitted visual artifact IDs map per audience. */
  permitted: {
    mystery: Record<string, string[]>;
    omniscient: Record<string, string[]>;
  };
  /** Private S3 payload pointers for every permitted visual artifact in this completed game. */
  assets: Record<string, StoredPayload<Buffer>>;
}

export function canServeCompletedWerewolfMediaProjection(
  projection: Pick<CompletedWerewolfMediaProjection, "latestPublicationAt">,
  requestedCutoff?: string,
): boolean {
  if (requestedCutoff === undefined || projection.latestPublicationAt === null) {
    return true;
  }
  const requestedMs = Date.parse(requestedCutoff);
  const latestMs = Date.parse(projection.latestPublicationAt);
  if (!Number.isFinite(requestedMs) || !Number.isFinite(latestMs)) {
    return false;
  }
  return requestedMs >= latestMs;
}

export function resolveCompletedWerewolfMediaAsset(
  projection: CompletedWerewolfMediaProjection,
  audience: WerewolfAudience,
  cursor: number | undefined,
  assetId: string,
): { permitted: false } | { permitted: true; payload: StoredPayload<Buffer> | null } {
  const maxCursor = projection.latestCursor[audience];
  const effectiveCursor = cursor === undefined ? maxCursor : Math.min(cursor, maxCursor);
  const allowed = projection.permitted[audience][String(effectiveCursor)];
  if (!allowed || !allowed.includes(assetId)) {
    return { permitted: false };
  }
  const payload = projection.assets[assetId];
  return {
    permitted: true,
    payload: payload && payload.storage === "private-payload-v1" ? payload : null,
  };
}

/**
 * Builds the completed public Werewolf media permission + S3 asset pointer
 * projection so `GET /api/werewolf/:id/media/:asset` can serve scene and
 * wolf-form PNGs directly from S3 with exact audience & cursor isolation.
 */
export async function buildCompletedWerewolfMediaProjection(
  db: Pick<DrizzleDB, "select">,
  id: string,
  publicationCutoff = new Date().toISOString(),
): Promise<{ payload: CompletedWerewolfMediaProjection | null; shouldCache: boolean }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game) || game.status !== "completed" || !game.startedAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }
  const [ready, rawEvents, rows] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfEvents(db, game.id),
    publishedWerewolfScenes(db, game.id, publicationCutoff, false, game.config),
  ]);
  const events = rawEvents.filter((event) => ready === null || event.sequence <= ready || (ready === 0 && event.type === "werewolf.started"));
  const config = JSON.parse(game.config);
  const awaitingOpening = config.houseNarrationVersion === 1 && events.length === 1 && !events[0]?.houseNarrationCallIds;
  if (ready === 0 || awaitingOpening || events.length === 0) {
    return { payload: null, shouldCache: false };
  }

  const permitted: CompletedWerewolfMediaProjection["permitted"] = {
    mystery: {},
    omniscient: {},
  };
  const latestCursor = { mystery: 0, omniscient: 0 };
  const allAssetIds = new Set<string>();

  for (const audience of ["mystery", "omniscient"] as const) {
    const watch = projectWerewolfProductionWatch(events, audience);
    latestCursor[audience] = watch.latestCursor;
    const stagingCache = new Map<string, string[]>();
    for (const moment of watch.moments) {
      const stagingKey = JSON.stringify(moment.staging);
      let allowed = stagingCache.get(stagingKey);
      if (allowed === undefined) {
        const bound = bindWerewolfScene(rows, game.id, audience, moment.cursor, publicationCutoff, moment.staging);
        allowed = [...bound.permitted].sort();
        stagingCache.set(stagingKey, allowed);
      }
      if (allowed.length > 0) {
        permitted[audience][String(moment.cursor)] = allowed;
        for (const assetId of allowed) allAssetIds.add(assetId);
      }
    }
  }

  const assets: Record<string, StoredPayload<Buffer>> = {};
  if (allAssetIds.size > 0) {
    const artifactRows = await db
      .select({ id: schema.visualArtifacts.id, image: schema.visualArtifacts.image })
      .from(schema.visualArtifacts)
      .where(and(eq(schema.visualArtifacts.gameId, game.id), inArray(schema.visualArtifacts.id, [...allAssetIds])));
    for (const row of artifactRows) {
      if (row.image && typeof row.image === "object" && "storage" in row.image && row.image.storage === "private-payload-v1") {
        assets[row.id] = row.image as StoredPayload<Buffer>;
      }
    }
  }

  let latestPublicationMs = -1;
  for (const row of rows) {
    const ms = Date.parse(row.publication.createdAt);
    if (Number.isFinite(ms) && ms > latestPublicationMs) {
      latestPublicationMs = ms;
    }
  }
  const latestPublicationAt = latestPublicationMs >= 0 ? new Date(latestPublicationMs).toISOString() : null;

  return {
    payload: {
      latestPublicationAt,
      latestCursor,
      permitted,
      assets,
    },
    shouldCache: true,
  };
}

/**
 * Builds the completed public Werewolf cue-position mapping index so Mystery ↔
 * Omniscient audience switches resolve directly from S3 with zero DB queries.
 */
export async function buildCompletedWerewolfWatchPositionsProjection(
  db: Pick<DrizzleDB, "select">,
  id: string,
): Promise<{ payload: WerewolfWatchPositionIndex | null; shouldCache: boolean }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game) || game.status !== "completed" || !game.startedAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }
  const [ready, rawEvents] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfEvents(db, game.id),
  ]);
  const events = rawEvents.filter((event) => ready === null || event.sequence <= ready || (ready === 0 && event.type === "werewolf.started"));
  if (ready === 0 || events.length === 0) {
    return { payload: null, shouldCache: false };
  }
  return {
    payload: buildWerewolfWatchPositionIndex(events),
    shouldCache: true,
  };
}

export interface CompletedWerewolfPresentationProjection {
  latestPublicationAt: string | null;
  slug: string;
  status: string;
  latestCursor: number;
  publicationCutoff: string;
  allEntries: WerewolfPresentation["view"]["entries"];
  scenes: Record<string, NonNullable<WerewolfPresentation["scene"]>>;
  frames: Record<
    string,
    {
      view: Omit<WerewolfPresentation["view"], "entries">;
      entryCount: number;
      sceneKey: string | null;
      lastEntryHouseSpeech?: string;
    }
  >;
}

export async function buildCompletedWerewolfPresentationProjection(
  db: Pick<DrizzleDB, "select">,
  id: string,
  audience: WerewolfAudience,
  publicationCutoff = new Date().toISOString(),
): Promise<{ payload: CompletedWerewolfPresentationProjection | null; shouldCache: boolean }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game) || game.status !== "completed" || !game.startedAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }
  const [ready, rawEvents, rows] = await Promise.all([
    audioReadySequence(db, game.id, game.config),
    readWerewolfNarratedEvents(db, game.id, audience),
    publishedWerewolfScenes(db, game.id, publicationCutoff, false, game.config),
  ]);
  const events = rawEvents.filter((event) => ready === null || event.sequence <= ready || (ready === 0 && event.type === "werewolf.started"));
  const awaitingOpening = JSON.parse(game.config).houseNarrationVersion === 1 && events.length === 1 && !events[0]?.houseNarrationCallIds;
  if (ready === 0 || awaitingOpening || events.length === 0) {
    return { payload: null, shouldCache: false };
  }
  const references = await werewolfReferenceMetadata(
    db,
    game.id,
    events.find((event) => event.type === "werewolf.started")?.payload.players,
  );
  const referenceByPlayer = new Map(references.map((ref) => [ref.profile.id, ref]));
  const root = `/api/werewolf/${encodeURIComponent(game.id)}`;

  const finalFrame = projectWerewolfPresentation(events, audience);
  const latestCursor = finalFrame.latestCursor;
  // Store base entries without active-cursor houseSpeech so each cursor frame can
  // reattach its own narration on its final entry without losing earlier captions.
  const allEntries: WerewolfPresentation["view"]["entries"] = finalFrame.view.entries.map((entry) => {
    if (entry.houseSpeech === undefined) return entry;
    const { houseSpeech: _houseSpeech, ...base } = entry;
    return base;
  });
  const scenes: CompletedWerewolfPresentationProjection["scenes"] = {};
  const frames: CompletedWerewolfPresentationProjection["frames"] = {};

  for (let cursor = 1; cursor <= Math.max(1, latestCursor); cursor += 1) {
    const frame = cursor === latestCursor
      ? finalFrame
      : projectWerewolfPresentation(events, audience, cursor);
    const { scene } = bindWerewolfScene(rows, game.id, audience, frame.view.cursor, publicationCutoff, frame);
    let sceneKey: string | null = null;
    if (scene) {
      sceneKey = `${scene.id}:${scene.version}:${frame.view.cursor}`;
      scenes[sceneKey] = scene;
    }
    const query = `audience=${audience}&cursor=${frame.view.cursor}&publishedBefore=${encodeURIComponent(publicationCutoff)}`;
    const { entries, ...restView } = frame.view;
    const lastEntryHouseSpeech = entries[entries.length - 1]?.houseSpeech;
    const players = restView.players.map((player) => {
      const reference = referenceByPlayer.get(player.id);
      return {
        ...player,
        avatarUrl: `${root}/characters/${encodeURIComponent(player.id)}?${query}`,
        fullBodyReferenceUrl: reference?.kind === "full_body"
          ? reference.transparentUrl ?? `${root}/characters/${encodeURIComponent(player.id)}?${query}&image=body`
          : null,
        ...(reference?.profile.headPosition ? { headRectangle: reference.profile.headPosition.rect } : {}),
      };
    });
    frames[String(frame.view.cursor)] = {
      view: { ...restView, players },
      entryCount: entries.length,
      sceneKey,
      ...(lastEntryHouseSpeech !== undefined ? { lastEntryHouseSpeech } : {}),
    };
  }

  let latestPublicationMs = -1;
  for (const row of rows) {
    const ms = Date.parse(row.publication.createdAt);
    if (Number.isFinite(ms) && ms > latestPublicationMs) {
      latestPublicationMs = ms;
    }
  }
  const latestPublicationAt = latestPublicationMs >= 0 ? new Date(latestPublicationMs).toISOString() : null;

  return {
    payload: {
      latestPublicationAt,
      slug: game.slug,
      status: game.status,
      latestCursor,
      publicationCutoff,
      allEntries,
      scenes,
      frames,
    },
    shouldCache: true,
  };
}

export function resolveCompletedWerewolfPresentation(
  projection: CompletedWerewolfPresentationProjection,
  cursor?: number,
  requestedCutoff?: string,
): WerewolfPresentation {
  const effectiveCursor = cursor === undefined
    ? projection.latestCursor
    : Math.min(Math.max(1, cursor), Math.max(1, projection.latestCursor));
  const frame = projection.frames[String(effectiveCursor)]
    ?? projection.frames[String(projection.latestCursor)]!;
  const effectiveCutoff = requestedCutoff ?? projection.publicationCutoff;
  const oldEncoded = encodeURIComponent(projection.publicationCutoff);
  const newEncoded = encodeURIComponent(effectiveCutoff);
  const needsRewrite = oldEncoded !== newEncoded;

  const rewritePlayer = <T extends { avatarUrl?: string | null; fullBodyReferenceUrl?: string | null }>(player: T): T => {
    if (!needsRewrite) return player;
    return {
      ...player,
      ...(typeof player.avatarUrl === "string"
        ? { avatarUrl: replacePublishedBeforeParam(player.avatarUrl, oldEncoded, newEncoded) }
        : {}),
      ...(typeof player.fullBodyReferenceUrl === "string"
        ? { fullBodyReferenceUrl: replacePublishedBeforeParam(player.fullBodyReferenceUrl, oldEncoded, newEncoded) }
        : {}),
    };
  };

  const rawScene = frame.sceneKey ? projection.scenes[frame.sceneKey] ?? null : null;
  const rewriteShot = <T extends { imageUrl: string }>(shot: T): T =>
    needsRewrite ? { ...shot, imageUrl: replacePublishedBeforeParam(shot.imageUrl, oldEncoded, newEncoded) } : shot;
  const scene: WerewolfPresentation["scene"] = rawScene && needsRewrite
    ? {
        ...rawScene,
        imageUrl: replacePublishedBeforeParam(rawScene.imageUrl, oldEncoded, newEncoded),
        ...(rawScene.shots
          ? {
              shots: {
                ...rawScene.shots,
                groups: rawScene.shots.groups.map(rewriteShot),
                overview: rawScene.shots.overview ? rewriteShot(rawScene.shots.overview) : null,
              },
            }
          : {}),
      }
    : rawScene;

  const entries = projection.allEntries.slice(0, frame.entryCount);
  if (frame.lastEntryHouseSpeech !== undefined && entries.length > 0) {
    entries[entries.length - 1] = {
      ...entries[entries.length - 1]!,
      houseSpeech: frame.lastEntryHouseSpeech,
    };
  }

  return {
    slug: projection.slug,
    status: projection.status,
    latestCursor: projection.latestCursor,
    publicationCutoff: effectiveCutoff,
    view: {
      ...frame.view,
      players: frame.view.players.map(rewritePlayer),
      entries,
    },
    scene,
  };
}
