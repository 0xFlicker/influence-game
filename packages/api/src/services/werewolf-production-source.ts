import {hasLiveAudioTrack} from "./audio-frontier.js";
import {readRetrospectivePresentation} from "./retrospective-retakes.js";
import { loadPayloads } from "./payload-storage.js";
import { and, eq, inArray, or } from "drizzle-orm";
import { replayWerewolf, werewolfExecutionFinished } from "@influence/engine/werewolf";
import type { WerewolfAudience } from "@influence/engine/werewolf/observation";
import { projectWerewolfProductionProvenance, projectWerewolfProductionWatch } from "@influence/engine/werewolf/watch";
import { assembleProductionCatalog, type ProductionCatalog } from "@influence/engine/production-moments";
import { buildWerewolfProductionSources } from "@influence/engine/production-moments/werewolf-source";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame } from "./game-visibility.js";
import { readWerewolfNarratedEvents, WerewolfGameError } from "./werewolf-games.js";
import { bindWerewolfScene, materializeWerewolfWatch, publishedWerewolfScenes, readWerewolfCharacter } from "./werewolf-presentation.js";
import { werewolfReferenceMetadata } from "./werewolf-production.js";
import { readWerewolfProductionThinking } from "./werewolf-thinking.js";
import { readWerewolfVisualPause } from "./werewolf-visual-policy.js";
import { sha256StableJson } from "./stable-hash.js";
import type { VisualTransaction } from "./visual-execution-boundary.js";
import { BoundedLruCache, type BoundedLruStats } from "./production-snapshot-cache.js";

export interface WerewolfProductionSnapshot {
  /** Explicitly versioned source contract (1: pre-chapter, 2: canonical chapters). Absent only on historical descriptors. */
  projectionVersion?: 1 | 2;
  /** Visual refresh retains the verified historical moment contract. */
  catalogVersion?: 1 | 2 | 3;
  legacyPassThoughts?: true;
  gameId: string;
  gameKind: "werewolf";
  audience: WerewolfAudience;
  thinking: boolean;
  throughEventSequence: number;
  throughCursor: number;
  publicationCutoff: string;
  availableCharacterAssets: string[];
  sourceHash: string;
}

interface CachedWerewolfSnapshot {
  value: Awaited<ReturnType<typeof buildWerewolfProductionSourceSnapshotUncached>>;
  playerIds: ReadonlySet<string>;
  transparentUrls: Readonly<Record<string, string | null>>;
  artifactContentHashes: Readonly<Record<string, string>>;
}

const werewolfSnapshotCache = new BoundedLruCache<CachedWerewolfSnapshot>(64, 5 * 60_000);

function werewolfSnapshotCacheKey(gameId: string, audience: WerewolfAudience, thinking: boolean, snapshot: WerewolfProductionSnapshot): string {
  return JSON.stringify([gameId, audience, thinking, sha256StableJson(snapshot)]);
}

export function invalidateWerewolfProductionSnapshotCache(gameId?: string): void {
  if (gameId === undefined) werewolfSnapshotCache.clear();
  else werewolfSnapshotCache.invalidateGame(gameId);
}

export function getWerewolfProductionSnapshotCacheStats(): BoundedLruStats {
  return werewolfSnapshotCache.stats();
}

export interface WerewolfProductionSourceOptions {
  audience: WerewolfAudience;
  thinking: boolean;
  snapshot?: WerewolfProductionSnapshot;
  refreshVisuals?: boolean;
}

export function decodeWerewolfProductionSnapshot(value: unknown): WerewolfProductionSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new WerewolfGameError("Invalid production source snapshot");
  const snapshot = value as Record<string, unknown>;
  const keys = ["gameId", "gameKind", "audience", "thinking", "throughEventSequence", "throughCursor", "publicationCutoff", "availableCharacterAssets", "sourceHash"];
  const validProjectionVersion = snapshot.projectionVersion === 1 || snapshot.projectionVersion === 2;
  if (Object.keys(snapshot).some(key => !["projectionVersion","catalogVersion","legacyPassThoughts"].includes(key) && !keys.includes(key)) || keys.some(key => !Object.hasOwn(snapshot,key))
    || Object.hasOwn(snapshot,"projectionVersion") && !validProjectionVersion
    || Object.hasOwn(snapshot,"catalogVersion") && (!validProjectionVersion || ![1,2,3].includes(Number(snapshot.catalogVersion)) || typeof snapshot.catalogVersion !== "number")
    || Object.hasOwn(snapshot,"legacyPassThoughts") && (!validProjectionVersion || snapshot.legacyPassThoughts !== true)
    || typeof snapshot.gameId !== "string" || !snapshot.gameId || snapshot.gameId.length > 200 || snapshot.gameKind !== "werewolf" || (snapshot.audience !== "mystery" && snapshot.audience !== "omniscient") || typeof snapshot.thinking !== "boolean" || (snapshot.audience === "mystery" && snapshot.thinking)
    || typeof snapshot.throughEventSequence !== "number" || !Number.isSafeInteger(snapshot.throughEventSequence) || snapshot.throughEventSequence < 1 || typeof snapshot.throughCursor !== "number" || !Number.isSafeInteger(snapshot.throughCursor) || snapshot.throughCursor < 1
    || typeof snapshot.publicationCutoff !== "string" || !Number.isFinite(Date.parse(snapshot.publicationCutoff)) || new Date(snapshot.publicationCutoff).toISOString() !== snapshot.publicationCutoff
    || Date.parse(snapshot.publicationCutoff) > Date.now() || !Array.isArray(snapshot.availableCharacterAssets) || snapshot.availableCharacterAssets.length > 64 || snapshot.availableCharacterAssets.some(hash => typeof hash !== "string" || !hash || hash.length > 128) || new Set(snapshot.availableCharacterAssets).size !== snapshot.availableCharacterAssets.length
    || typeof snapshot.sourceHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(snapshot.sourceHash)) throw new WerewolfGameError("Invalid production source snapshot");
  return { ...(validProjectionVersion && {projectionVersion:snapshot.projectionVersion as 1|2}), ...(snapshot.catalogVersion !== undefined && {catalogVersion:snapshot.catalogVersion as 1|2|3}), ...(snapshot.legacyPassThoughts === true && {legacyPassThoughts:true as const}), gameId: snapshot.gameId, gameKind: snapshot.gameKind, audience: snapshot.audience, thinking: snapshot.thinking, throughEventSequence: snapshot.throughEventSequence, throughCursor: snapshot.throughCursor, publicationCutoff: snapshot.publicationCutoff, availableCharacterAssets: snapshot.availableCharacterAssets as string[], sourceHash: snapshot.sourceHash };
}

function validateOptions(options: WerewolfProductionSourceOptions) {
  if (!options || (options.audience !== "mystery" && options.audience !== "omniscient") || typeof options.thinking !== "boolean") throw new WerewolfGameError("Invalid production audience or thinking option");
  if (options.audience === "mystery" && options.thinking) throw new WerewolfGameError("Thinking is available only in Omniscient mode", 403);
  if ((options.refreshVisuals !== undefined && typeof options.refreshVisuals !== "boolean") || (options.refreshVisuals && !options.snapshot)) throw new WerewolfGameError("Refreshing published visuals requires a fixed source snapshot");
  if (options.snapshot !== undefined) {
    const snapshot = decodeWerewolfProductionSnapshot(options.snapshot);
    if (snapshot.audience !== options.audience || snapshot.thinking !== options.thinking) throw new WerewolfGameError("Production snapshot audience or thinking option changed");
  }
}

/** Complete metadata-only source under the caller's repeatable-read transaction.
 * Routes must authorize the producer separately; a snapshot is never authority.
 * Canonical history is reduced before source paging or editorial selection. */
export async function buildWerewolfProductionSourceSnapshot(tx: DrizzleDB | VisualTransaction, id: string, options: WerewolfProductionSourceOptions, acceptedLivePrefix = false) {
  validateOptions(options);
  const supplied = options.snapshot ? decodeWerewolfProductionSnapshot(options.snapshot) : undefined;
  if (options.refreshVisuals && supplied) {
    werewolfSnapshotCache.invalidateGame(supplied.gameId);
  }
  if (supplied && !options.refreshVisuals && !acceptedLivePrefix) {
    const [game] = await tx.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
    if (!game || !isViewerGame({ ...game, hiddenAt: null })) throw new WerewolfGameError("Game not found", 404);
    if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
    if (supplied.gameId !== game.id) throw new WerewolfGameError("Production snapshot belongs to another game");
    if (game.status === "completed") {
      const cacheKey = werewolfSnapshotCacheKey(game.id, options.audience, options.thinking, supplied);
      const cached = werewolfSnapshotCache.get(cacheKey);
      if (cached) {
        const artifactIds = Object.keys(cached.artifactContentHashes);
        const [episodeRows, assetRows, artifactRows] = await Promise.all([
          tx.select({ title: schema.gameEpisodePresentations.title, description: schema.gameEpisodePresentations.description })
            .from(schema.gameEpisodePresentations).where(eq(schema.gameEpisodePresentations.gameId, game.id)),
          supplied.availableCharacterAssets.length
            ? tx.select({ hash: schema.agentContentAssets.hash, transparentUrl: schema.agentContentAssets.transparentUrl })
                .from(schema.agentContentAssets).where(inArray(schema.agentContentAssets.hash, supplied.availableCharacterAssets))
            : Promise.resolve([]),
          artifactIds.length
            ? tx.select({ id: schema.visualArtifacts.id, contentHash: schema.visualArtifacts.contentHash })
                .from(schema.visualArtifacts).where(and(eq(schema.visualArtifacts.gameId, game.id), inArray(schema.visualArtifacts.id, artifactIds)))
            : Promise.resolve([]),
        ]);
        const currentTransparent = new Map(assetRows.map(row => [row.hash, row.transparentUrl ?? null]));
        const currentArtifacts = new Map(artifactRows.map(row => [row.id, row.contentHash]));
        const transparentUnchanged = supplied.availableCharacterAssets.every(
          hash => (currentTransparent.get(hash) ?? null) === (cached.transparentUrls[hash] ?? null),
        );
        const artifactsUnchanged = artifactRows.length === artifactIds.length
          && artifactIds.every(artifactId => currentArtifacts.get(artifactId) === cached.artifactContentHashes[artifactId]);
        if (transparentUnchanged && artifactsUnchanged) {
          const episode = episodeRows[0];
          return {
            ...cached.value,
            title: episode?.title ?? "Werewolf",
            description: episode?.description ?? null,
          };
        }
        werewolfSnapshotCache.delete(cacheKey);
      }
    }
  }
  return buildWerewolfProductionSourceSnapshotUncached(tx, id, options, acceptedLivePrefix);
}

async function buildWerewolfProductionSourceSnapshotUncached(tx: DrizzleDB | VisualTransaction, id: string, options: WerewolfProductionSourceOptions, acceptedLivePrefix = false) {
  // Validate the old pin before requesting newer published visuals. Narrative
  // source history remains exactly the old accepted boundary.
  const original: { catalog: ProductionCatalog } | null = options.refreshVisuals
    ? await buildWerewolfProductionSourceSnapshotUncached(tx, id, { ...options, refreshVisuals: false })
    : null;
  const [game] = await tx.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame({ ...game, hiddenAt: null })) throw new WerewolfGameError("Game not found", 404);
  if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
  if (options.refreshVisuals) werewolfSnapshotCache.invalidateGame(game.id);
  const pause = game.status === "suspended" ? await readWerewolfVisualPause(tx, game.id) : null;
  if (!acceptedLivePrefix && game.status !== "completed" && !pause && !(game.status === "suspended" && await hasLiveAudioTrack(tx,game.id))) throw new WerewolfGameError("Production preview requires a completed game or a validated visual pause");
  const allEvents = await readWerewolfNarratedEvents(tx, game.id, options.audience);
  if (JSON.parse(game.config).houseNarrationVersion === 1 && allEvents.length === 1 && !allEvents[0]?.houseNarrationCallIds) throw new WerewolfGameError("The House is preparing the opening narration", 409);
  const accepted = replayWerewolf(allEvents);
  if (game.status === "completed" && !werewolfExecutionFinished(accepted)) throw new WerewolfGameError("Completed game has no retrospective completion proof");
  if (options.snapshot && options.snapshot.gameId !== game.id) throw new WerewolfGameError("Production snapshot belongs to another game");
  const throughEventSequence = options.snapshot?.throughEventSequence ?? accepted.sequence;
  if (!allEvents.some(event => event.sequence === throughEventSequence)) throw new WerewolfGameError("Production source prefix is unavailable");
  const events = allEvents.filter(event => event.sequence <= throughEventSequence);
  const publicationCutoff = options.refreshVisuals ? new Date().toISOString() : options.snapshot?.publicationCutoff ?? new Date().toISOString();
  const [retakes, publishedRows] = await Promise.all([
    readRetrospectivePresentation(tx, game.id, events, publicationCutoff),
    publishedWerewolfScenes(tx, game.id, publicationCutoff, true, game.config),
  ]);
  const rows = publishedRows.filter(row => row.scene.boundarySequence <= throughEventSequence);
  rows.sort((a, b) => b.scene.boundarySequence - a.scene.boundarySequence || b.publication.revision - a.publication.revision || a.scene.id.localeCompare(b.scene.id) || a.publication.id.localeCompare(b.publication.id));
  const projection = projectWerewolfProductionWatch(events, options.audience, (staging, cursor, ids) => {
    const {wolfForms} = bindWerewolfScene(rows, game.id, options.audience, cursor, publicationCutoff, staging);
    return ids.some(id => Boolean(wolfForms[id]));
  }, retakes);
  if (options.snapshot && options.snapshot.throughCursor !== projection.latestCursor) throw new WerewolfGameError("Production source cursor changed", 409);
  const [references, thinkingResult] = await Promise.all([
    werewolfReferenceMetadata(tx, game.id, events.find(event => event.type === "werewolf.started")?.payload.players,
      { availableHashes: options.refreshVisuals ? undefined : options.snapshot?.availableCharacterAssets }),
    options.thinking
      ? readWerewolfProductionThinking(tx, game.id, options.audience, projection.latestCursor, {
          throughEventSequence,
          includeHidden: true,
          preloadedGame: game,
          preloadedEvents: allEvents,
        })
      : Promise.resolve(null),
  ]);
  const availableCharacterAssets = [...new Set(references.flatMap(ref => [ref.bodyHash, ref.portraitHash].filter((hash): hash is string => hash !== null)))].sort();
  const projectionVersion: 1 | 2 | undefined = !options.snapshot || options.refreshVisuals ? 2 : options.snapshot.projectionVersion;
  const includeChapters = projectionVersion === 2;
  const provenance = projectWerewolfProductionProvenance(events, options.audience);
  const thoughts = thinkingResult?.entries ?? [];
  const sourceInput = { gameId: game.id, audience: options.audience, moments: projection.moments, provenance, thoughts, opening: true, includeChapters };
  const sources = buildWerewolfProductionSources(sourceInput);
  const assemble = (werewolfCatalogVersion: 1 | 2 | 3, legacyPassThoughts = false) => assembleProductionCatalog({gameId:game.id, gameKind:"werewolf", audience:options.audience,
    sources:legacyPassThoughts ? buildWerewolfProductionSources({...sourceInput,legacyPassThoughts:true}) : sources, werewolfCatalogVersion});
  let catalogVersion: 1 | 2 | 3 = original?.catalog.werewolfCatalogVersion ?? options.snapshot?.catalogVersion ?? 3;
  let legacyPassThoughts = original?.catalog.werewolfLegacyPassThoughts ?? options.snapshot?.legacyPassThoughts ?? false;
  let catalog = assemble(catalogVersion,legacyPassThoughts);
  const artifactIds = [...new Set(rows.flatMap(({ version }) => [version.imageArtifactId, version.annotatedArtifactId, ...version.plan.cast.map(member => member.referenceArtifactId),
    ...(version.shots ? [...version.shots.groups, ...(version.shots.overview ? [version.shots.overview] : [])].flatMap(shot => [shot.imageArtifactId, shot.annotatedArtifactId]) : [])]))];
  const artifacts = artifactIds.length ? await tx.select({ id: schema.visualArtifacts.id, contentHash: schema.visualArtifacts.contentHash }).from(schema.visualArtifacts)
    .where(and(eq(schema.visualArtifacts.gameId, game.id), inArray(schema.visualArtifacts.id, artifactIds))) : [];
  artifacts.sort((a, b) => a.id.localeCompare(b.id));
  if (artifacts.length !== artifactIds.length) throw new WerewolfGameError("Published production imagery is unavailable", 409);
  const contract = {...(projectionVersion && {projectionVersion}),
    ...(projectionVersion && (catalogVersion !== 3 || options.snapshot?.catalogVersion !== undefined) && {catalogVersion}),
    ...(projectionVersion && legacyPassThoughts && {legacyPassThoughts:true as const})};
  const hashProjection = (candidateCatalog: typeof catalog, candidateReferences: typeof references) => sha256StableJson({
    ...contract, gameId: game.id, audience: options.audience, thinking: options.thinking, throughEventSequence, publicationCutoff,
    ...(retakes.size ? {retakes: [...retakes]} : {}),
    events, thoughts, catalog:candidateCatalog,
    // Frozen revision facts remain verified; publishing their derivative changes no facts.
    references:candidateReferences.map(({ transparentUrl: _transparent, portraitTransparentUrl: _portraitTransparent, bodyPayload: _bodyPayload, portraitPayload: _portraitPayload, ...reference }) => reference), publications: rows.map(({ scene, publication, version }) => ({ scene: { id: scene.id, roomId: scene.roomId, boundarySequence: scene.boundarySequence }, publication, version })), artifacts });
  const sourceHash = hashProjection(catalog,references);
  if (options.snapshot && !options.refreshVisuals && options.snapshot.sourceHash !== sourceHash) throw new WerewolfGameError("Production source snapshot changed or uses obsolete artwork-bound hashing; open this game in Studio to create a fresh descriptor", 409);
  const snapshot: WerewolfProductionSnapshot = { ...contract, gameId: game.id, gameKind: "werewolf", audience: options.audience, thinking: options.thinking, throughEventSequence, throughCursor: projection.latestCursor, publicationCutoff, availableCharacterAssets, sourceHash };
  // Transport the verified catalog contract; it was not a field in old hashes.
  catalog = {...catalog,werewolfCatalogVersion:catalogVersion,...(legacyPassThoughts && {werewolfLegacyPassThoughts:true as const})};
  const window = materializeWerewolfWatch(projection, { id: game.id, slug: game.slug, status: game.status, visualPaused: Boolean(pause) }, options.audience, publicationCutoff, rows, references, snapshot);
  const permittedMedia = new Set<string>();
  for (const moment of projection.moments) for (const assetId of bindWerewolfScene(rows, game.id, options.audience, moment.cursor, publicationCutoff, moment.staging).permitted) permittedMedia.add(assetId);
  const [episode] = await tx.select({ title: schema.gameEpisodePresentations.title, description: schema.gameEpisodePresentations.description }).from(schema.gameEpisodePresentations).where(eq(schema.gameEpisodePresentations.gameId, game.id));
  const built = { snapshot, status: game.status, title: episode?.title ?? "Werewolf", description: episode?.description ?? null, window, provenance, thoughts, catalog, permittedMedia };
  if (game.status === "completed" && !acceptedLivePrefix) {
    const transparentByHash: Record<string, string | null> = {};
    for (const hash of availableCharacterAssets) transparentByHash[hash] = null;
    for (const ref of references) {
      if (ref.bodyHash && ref.transparentUrl) transparentByHash[ref.bodyHash] = ref.transparentUrl;
    }
    const artifactContentHashes = Object.fromEntries(artifacts.map(artifact => [artifact.id, artifact.contentHash]));
    werewolfSnapshotCache.set(
      werewolfSnapshotCacheKey(game.id, options.audience, options.thinking, snapshot),
      {
        value: built,
        playerIds: new Set(window.players.map(player => player.id)),
        transparentUrls: transparentByHash,
        artifactContentHashes,
      },
      game.id,
    );
  }
  return built;
}

/** Source pages carry no thought copy or scene imagery outside their window. */
export async function readWerewolfProductionSource(db: DrizzleDB, id: string, options: WerewolfProductionSourceOptions & { fromCursor?: number; limit?: number }) {
  const fromCursor = options.fromCursor ?? 1, limit = options.limit ?? 64;
  if (!Number.isSafeInteger(fromCursor) || fromCursor < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new WerewolfGameError("Invalid production source window");
  return db.transaction(async tx => {
    const source = await buildWerewolfProductionSourceSnapshot(tx, id, options);
    if (fromCursor > source.snapshot.throughCursor + 1) throw new WerewolfGameError("Production source window is unavailable");
    const moments = source.window.moments.filter(moment => moment.cursor >= fromCursor && moment.cursor < fromCursor + limit);
    // Skipped/pass-only coordinates can leave an entire requested window empty.
    // Advance over the requested range, not merely its last visible moment.
    const throughCursor = Math.min(source.snapshot.throughCursor, fromCursor + limit - 1);
    const inPage = (cursor: number) => cursor >= fromCursor && cursor <= throughCursor;
    const mediaKeys = new Set(moments.flatMap(moment => moment.mediaKey ? [moment.mediaKey] : []));
    const media = Object.fromEntries(Object.entries(source.window.media).filter(([key]) => mediaKeys.has(key)));
    return { snapshot: source.snapshot, status: source.status, title: source.title, description: source.description,
      window: { ...source.window, fromCursor, throughCursor, moments, media }, provenance: source.provenance.filter(row => inPage(row.cursor)), thoughts: source.thoughts.filter(thought => inPage(thought.cursor)),
      catalog: { ...source.catalog, moments: source.catalog.moments.filter(moment => moment.source.kind === "opening" ? fromCursor === 1 : inPage(moment.order.anchor)) },
      nextCursor: throughCursor < source.snapshot.throughCursor ? throughCursor + 1 : null };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Internal complete metadata catalog for annotation CAS and frozen selection. */
export async function readWerewolfProductionCatalog(tx: DrizzleDB | VisualTransaction, id: string, options: WerewolfProductionSourceOptions) {
  const source = await buildWerewolfProductionSourceSnapshot(tx, id, options);
  return { snapshot: source.snapshot, catalog: source.catalog };
}

async function lookupCachedCompletedWerewolfSnapshot(
  db: Pick<DrizzleDB, "select">,
  id: string,
  snapshot: WerewolfProductionSnapshot,
): Promise<CachedWerewolfSnapshot | null> {
  const [game] = await db.select({
    id: schema.games.id,
    gameKind: schema.games.gameKind,
    status: schema.games.status,
    startedAt: schema.games.startedAt,
    config: schema.games.config,
  }).from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), or(eq(schema.games.id, id), eq(schema.games.slug, id)))).limit(1);
  if (!game || !isViewerGame({ ...game, hiddenAt: null })) throw new WerewolfGameError("Game not found", 404);
  if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
  if (snapshot.gameId !== game.id) throw new WerewolfGameError("Production snapshot belongs to another game");
  if (game.status !== "completed") return null;
  const cached = werewolfSnapshotCache.get(werewolfSnapshotCacheKey(game.id, snapshot.audience, snapshot.thinking, snapshot));
  return cached ?? null;
}

/** Exact pinned published imagery. Producer authorization remains route-owned. */
export async function readWerewolfProductionMedia(db: DrizzleDB, id: string, assetId: string, options: { snapshot: WerewolfProductionSnapshot }) {
  const snapshot = decodeWerewolfProductionSnapshot(options.snapshot);
  const cached = await lookupCachedCompletedWerewolfSnapshot(db, id, snapshot);
  if (cached) {
    if (!cached.value.permittedMedia.has(assetId)) throw new WerewolfGameError("Image is not available in this production source", 404);
    const [image] = await loadPayloads(db.select({ bytes: schema.visualArtifacts.image }).from(schema.visualArtifacts)
      .where(and(eq(schema.visualArtifacts.id, assetId), eq(schema.visualArtifacts.gameId, cached.value.snapshot.gameId))));
    if (!image) throw new WerewolfGameError("Image not found", 404);
    return { bytes: new Uint8Array(image.bytes), contentType: "image/png" };
  }
  return db.transaction(async tx => {
    const source = await buildWerewolfProductionSourceSnapshot(tx, id, { audience: snapshot.audience, thinking: snapshot.thinking, snapshot });
    if (!source.permittedMedia.has(assetId)) throw new WerewolfGameError("Image is not available in this production source", 404);
    const [image] = await loadPayloads(tx.select({ bytes: schema.visualArtifacts.image }).from(schema.visualArtifacts).where(and(eq(schema.visualArtifacts.id, assetId), eq(schema.visualArtifacts.gameId, source.snapshot.gameId))));
    if (!image) throw new WerewolfGameError("Image not found", 404);
    return { bytes: new Uint8Array(image.bytes), contentType: "image/png" };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Verify pinned gameplay and producer access; body bytes use the frozen revision’s transparent derivative. */
export async function readWerewolfProductionCharacter(db: DrizzleDB, id: string, playerId: string, options: { snapshot: WerewolfProductionSnapshot; image?: "portrait" | "body" }) {
  const snapshot = decodeWerewolfProductionSnapshot(options.snapshot);
  const cached = await lookupCachedCompletedWerewolfSnapshot(db, id, snapshot);
  if (cached) {
    if (!cached.playerIds.has(playerId)) throw new WerewolfGameError("Character is not available in this production source", 404);
    const bytes = await readWerewolfCharacter(db, cached.value.snapshot.gameId, playerId, options.image, cached.value.snapshot.availableCharacterAssets);
    if (!bytes) throw new WerewolfGameError("Frozen character reference unavailable", 404);
    const contentType = bytes[0] === 0xff ? "image/jpeg" : bytes.toString("ascii", 0, 4) === "RIFF" ? "image/webp" : "image/png";
    return { bytes: new Uint8Array(bytes), contentType };
  }
  return db.transaction(async tx => {
    const source = await buildWerewolfProductionSourceSnapshot(tx, id, { audience: snapshot.audience, thinking: snapshot.thinking, snapshot });
    if (!source.window.players.some(player => player.id === playerId)) throw new WerewolfGameError("Character is not available in this production source", 404);
    const bytes = await readWerewolfCharacter(tx, source.snapshot.gameId, playerId, options.image, source.snapshot.availableCharacterAssets);
    if (!bytes) throw new WerewolfGameError("Frozen character reference unavailable", 404);
    const contentType = bytes[0] === 0xff ? "image/jpeg" : bytes.toString("ascii", 0, 4) === "RIFF" ? "image/webp" : "image/png";
    return { bytes: new Uint8Array(bytes), contentType };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
