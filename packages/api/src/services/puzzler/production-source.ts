import { and, desc, eq } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import {
  assembleProductionCatalog,
  type ProductionCatalog,
  type ProductionMoment,
  type ProductionSource,
} from "@influence/engine/production-moments";
import { schema, type DrizzleDB } from "../../db/index.js";
import { readJson } from "../payload-storage.js";
import { sha256StableJson } from "../stable-hash.js";
import type { VisualTransaction } from "../visual-execution-boundary.js";
import type { PuzzlerAudience } from "./journal.js";
import { latestPublication } from "./presentation-index.js";
import { readPuzzlerMedia } from "./presentation-assets.js";
import { readPuzzlerSceneSource, type PuzzlerSceneSource } from "./scene-source.js";

export type PuzzlerProductionAudience = "public" | "omniscient";

export class PuzzlerProductionSourceError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export interface PuzzlerProductionSnapshot {
  projectionVersion: 1;
  gameId: string;
  gameKind: "puzzler";
  audience: PuzzlerProductionAudience;
  thinking: boolean;
  throughEventSequence: number;
  versionDigest: string;
  sourceDigest: string;
  publicationCutoff: string;
  sourceHash: string;
}

export interface PuzzlerProductionSourceOptions {
  audience: PuzzlerProductionAudience;
  thinking: boolean;
  snapshot?: PuzzlerProductionSnapshot;
  allowMaterialize?: boolean;
}

export interface PuzzlerProductionSourceSnapshot {
  snapshot: PuzzlerProductionSnapshot;
  status: string;
  title: string;
  description: string | null;
  puzzlerSource: PuzzlerSceneSource;
  catalog: ProductionCatalog;
}

export function toPuzzlerSceneAudience(audience: PuzzlerProductionAudience): PuzzlerAudience {
  return audience === "public" ? { kind: "public" } : { kind: "combined" };
}

export function puzzlerEventSequence(momentId: string): number {
  const match = /^event-([1-9]\d{0,9})-[1-9]\d{0,4}/.exec(momentId);
  if (!match) return 1;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function ensureSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function joinNaturalList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function ordinalLabel(rank: number): string {
  const mod100 = rank % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
  const mod10 = rank % 10;
  if (mod10 === 1) return `${rank}st`;
  if (mod10 === 2) return `${rank}nd`;
  if (mod10 === 3) return `${rank}rd`;
  return `${rank}th`;
}

/** Deterministic House narrator speech for non-conversation Puzzler scenes. */
export function puzzlerNarratorText(
  moment: SceneMoment,
  seatNames: ReadonlyMap<string, string>,
): string | null {
  const { scene } = moment;
  if (scene.kind === "conversation") return null;

  if (scene.kind === "rules") {
    const parts = [scene.title, ...scene.rules]
      .map((line) => ensureSentence(line))
      .filter(Boolean);
    return parts.length ? parts.join(" ") : null;
  }

  if (scene.kind === "play") {
    const explicit = scene.text?.trim();
    if (explicit) return explicit;
    const action = scene.action.trim();
    if (!action) return null;
    const actorName = scene.actorId ? seatNames.get(scene.actorId) : undefined;
    return actorName ? `${actorName}: ${action}` : action;
  }

  // results
  const title = ensureSentence(scene.title);
  const nameOf = (playerId: string) => seatNames.get(playerId) ?? playerId;
  if (moment.result) {
    const { outcome, orderedPlayerIds } = moment.result;
    if (outcome.kind === "selection") {
      const winners = outcome.playerIds.map(nameOf);
      if (winners.length === 1) {
        return [title, `${winners[0]} wins.`].filter(Boolean).join(" ");
      }
      if (winners.length > 1) {
        return [title, `Winners: ${joinNaturalList(winners)}.`].filter(Boolean).join(" ");
      }
    }
    const ordered = outcome.kind === "ranking" ? outcome.orderedPlayerIds : orderedPlayerIds;
    if (ordered.length === 1) {
      return [title, `${nameOf(ordered[0]!)} finishes first.`].filter(Boolean).join(" ");
    }
    if (ordered.length > 1) {
      const standings = ordered
        .map((playerId, index) => `${ordinalLabel(index + 1)}, ${nameOf(playerId)}`)
        .join("; ");
      return [title, `Final standings: ${standings}.`].filter(Boolean).join(" ");
    }
  }
  return title || null;
}

export function decodePuzzlerProductionSnapshot(value: unknown): PuzzlerProductionSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new PuzzlerProductionSourceError("Invalid Puzzler production source snapshot", 400);
  }
  const snapshot = value as Record<string, unknown>;
  const requiredKeys = [
    "projectionVersion",
    "gameId",
    "gameKind",
    "audience",
    "thinking",
    "throughEventSequence",
    "versionDigest",
    "sourceDigest",
    "publicationCutoff",
    "sourceHash",
  ];
  if (
    Object.keys(snapshot).length !== requiredKeys.length ||
    requiredKeys.some((key) => !Object.hasOwn(snapshot, key)) ||
    snapshot.projectionVersion !== 1 ||
    typeof snapshot.gameId !== "string" ||
    !snapshot.gameId ||
    snapshot.gameId.length > 200 ||
    snapshot.gameKind !== "puzzler" ||
    (snapshot.audience !== "public" && snapshot.audience !== "omniscient") ||
    typeof snapshot.thinking !== "boolean" ||
    (snapshot.audience === "public" && snapshot.thinking) ||
    typeof snapshot.throughEventSequence !== "number" ||
    !Number.isSafeInteger(snapshot.throughEventSequence) ||
    snapshot.throughEventSequence < 1 ||
    typeof snapshot.versionDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(snapshot.versionDigest) ||
    typeof snapshot.sourceDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(snapshot.sourceDigest) ||
    typeof snapshot.publicationCutoff !== "string" ||
    !Number.isFinite(Date.parse(snapshot.publicationCutoff)) ||
    new Date(snapshot.publicationCutoff).toISOString() !== snapshot.publicationCutoff ||
    Date.parse(snapshot.publicationCutoff) > Date.now() ||
    typeof snapshot.sourceHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(snapshot.sourceHash)
  ) {
    throw new PuzzlerProductionSourceError("Invalid Puzzler production source snapshot", 400);
  }
  return {
    projectionVersion: 1,
    gameId: snapshot.gameId,
    gameKind: "puzzler",
    audience: snapshot.audience,
    thinking: snapshot.thinking,
    throughEventSequence: snapshot.throughEventSequence,
    versionDigest: snapshot.versionDigest,
    sourceDigest: snapshot.sourceDigest,
    publicationCutoff: snapshot.publicationCutoff,
    sourceHash: snapshot.sourceHash,
  };
}

function validateOptions(options: PuzzlerProductionSourceOptions) {
  if (
    !options ||
    (options.audience !== "public" && options.audience !== "omniscient") ||
    typeof options.thinking !== "boolean"
  ) {
    throw new PuzzlerProductionSourceError("Invalid Puzzler production audience or thinking option", 400);
  }
  if (options.audience === "public" && options.thinking) {
    throw new PuzzlerProductionSourceError("Thinking is available only in Omniscient mode", 403);
  }
  if (options.snapshot !== undefined) {
    const decoded = decodePuzzlerProductionSnapshot(options.snapshot);
    if (decoded.audience !== options.audience || decoded.thinking !== options.thinking) {
      throw new PuzzlerProductionSourceError("Production snapshot audience or thinking option changed", 400);
    }
  }
}

async function readCachedSceneSource(
  tx: Pick<DrizzleDB, "select">,
  match: typeof schema.puzzlerMatches.$inferSelect,
  audience: PuzzlerAudience,
): Promise<PuzzlerSceneSource | null> {
  const { revision } = await latestPublication(tx, match.versionDigest);
  const audienceKey = canonicalDigest(audience);
  const table = revision === null ? schema.puzzlerPresentationSources : schema.puzzlerPresenterSources;
  const [cache] = await tx
    .select({
      body: table.body,
      sourceDigest: table.sourceDigest,
      sourceHead: table.sourceHead,
      sourceHeadHash: table.sourceHeadHash,
    })
    .from(table)
    .where(
      and(
        eq(table.gameId, match.gameId),
        eq(table.versionDigest, match.versionDigest),
        eq(table.audienceKey, audienceKey),
        revision === null ? undefined : eq(schema.puzzlerPresenterSources.revision, revision),
        eq(table.sourceHead, match.head),
      ),
    )
    .orderBy(desc(table.sourceHead))
    .limit(1);
  if (!cache) return null;
  if (cache.sourceHeadHash !== match.headHash) {
    throw new PuzzlerProductionSourceError("Puzzler replay source head hash mismatch", 409);
  }
  const stored = (await readJson(cache.body)) as PuzzlerSceneSource & { viewObservation?: unknown };
  const { status: _status, sourceDigest, viewObservation: _viewObs, ...identity } = stored;
  if (
    identity.gameId !== match.gameId ||
    identity.versionDigest !== match.versionDigest ||
    canonicalDigest(identity.audience) !== audienceKey ||
    sourceDigest !== canonicalDigest(identity) ||
    (cache.sourceDigest && cache.sourceDigest !== sourceDigest)
  ) {
    throw new PuzzlerProductionSourceError("Retained Puzzler replay identity mismatch", 409);
  }
  const source: PuzzlerSceneSource = { ...identity, sourceDigest, status: match.status };
  if (match.status === "completed" && !source.moments.at(-1)?.result) {
    throw new PuzzlerProductionSourceError("Completed Puzzler replay lacks an accepted result", 409);
  }
  return source;
}

export async function loadPuzzlerSceneSourceForProduction(
  db: DrizzleDB | VisualTransaction,
  gameId: string,
  audience: PuzzlerProductionAudience,
  allowMaterialize = false,
): Promise<PuzzlerSceneSource> {
  const [match] = await db
    .select()
    .from(schema.puzzlerMatches)
    .where(eq(schema.puzzlerMatches.gameId, gameId));
  if (!match) {
    throw new PuzzlerProductionSourceError("Puzzler match not found", 404);
  }
  if (match.head < 1) {
    throw new PuzzlerProductionSourceError("Puzzler match has no accepted events yet", 409);
  }
  const puzzlerAudience = toPuzzlerSceneAudience(audience);
  const cached = await readCachedSceneSource(db, match, puzzlerAudience);
  if (cached) return cached;
  if (allowMaterialize) {
    return readPuzzlerSceneSource(db as DrizzleDB, gameId, puzzlerAudience);
  }
  throw new PuzzlerProductionSourceError(
    "Puzzler replay source is not materialized yet. Open or materialize the match first.",
    409,
  );
}

export function buildPuzzlerProductionCatalog(
  gameId: string,
  audience: PuzzlerProductionAudience,
  thinking: boolean,
  puzzlerSource: PuzzlerSceneSource,
): ProductionCatalog {
  const sources: ProductionSource[] = puzzlerSource.moments.map((moment) => {
    const eventSequence = puzzlerEventSequence(moment.id);
    const actorId =
      moment.scene.kind === "conversation"
        ? moment.speech?.speakerId
        : moment.scene.kind === "play"
          ? moment.scene.actorId
          : undefined;
    const momentThinking =
      audience === "omniscient" && thinking && moment.thinking?.text.trim()
        ? moment.thinking.text
        : null;
    return {
      kind: "puzzler-moment",
      momentId: moment.id,
      eventSequence,
      momentKind: moment.scene.kind,
      order: { anchor: eventSequence, offset: moment.ordinal },
      ...(actorId !== undefined ? { actorId } : {}),
      ...(momentThinking !== null ? { thinking: momentThinking, defaultThinking: true } : {}),
    };
  });

  return assembleProductionCatalog({
    gameId,
    gameKind: "puzzler",
    audience,
    sources,
  });
}

export function puzzlerMomentContent(
  source: PuzzlerProductionSourceSnapshot,
  moment: ProductionMoment,
): { text: string | null; actorName: string | null; speakerId: string | null } {
  if (moment.source.kind !== "puzzler-moment") {
    return { text: null, actorName: null, speakerId: null };
  }
  const sourceMomentId = moment.source.momentId;
  const sceneMoment = source.puzzlerSource.moments.find((m) => m.id === sourceMomentId);
  if (!sceneMoment) {
    return { text: null, actorName: null, speakerId: null };
  }
  const seatNames = new Map(source.puzzlerSource.seats.map((seat) => [seat.id, seat.name]));

  if (moment.kind === "thinking") {
    if (source.snapshot.audience !== "omniscient") {
      return { text: null, actorName: null, speakerId: null };
    }
    const text = sceneMoment.thinking?.text.trim() || null;
    const speakerId = sceneMoment.thinking?.actorId ?? moment.actorId ?? null;
    return {
      text,
      speakerId,
      actorName: speakerId ? (seatNames.get(speakerId) ?? null) : null,
    };
  }

  if (moment.kind === "speech") {
    const text = sceneMoment.speech?.text.trim() || null;
    const speakerId = sceneMoment.speech?.speakerId ?? moment.actorId ?? null;
    return {
      text,
      speakerId,
      actorName: speakerId ? (seatNames.get(speakerId) ?? null) : null,
    };
  }

  const text = puzzlerNarratorText(sceneMoment, seatNames);
  const actorId = moment.actorId ?? (sceneMoment.scene.kind === "play" ? sceneMoment.scene.actorId : undefined);
  return {
    text,
    speakerId: null,
    actorName: actorId ? (seatNames.get(actorId) ?? null) : null,
  };
}

/**
 * Builds the complete metadata-only Production Studio source snapshot for a Puzzler
 * match inside the caller's transaction. Route/MCP callers must authorize operator
 * or producer access separately.
 */
export async function buildPuzzlerProductionSourceSnapshot(
  tx: DrizzleDB | VisualTransaction,
  id: string,
  options: PuzzlerProductionSourceOptions,
  acceptedLivePrefix = false,
): Promise<PuzzlerProductionSourceSnapshot> {
  validateOptions(options);
  const [game] = await tx
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "puzzler"), eq(schema.games.id, id)));
  const resolvedGame =
    game ??
    (
      await tx
        .select()
        .from(schema.games)
        .where(and(eq(schema.games.gameKind, "puzzler"), eq(schema.games.slug, id)))
    )[0];
  if (!resolvedGame) {
    throw new PuzzlerProductionSourceError("Production game not found", 404);
  }
  if (!acceptedLivePrefix && resolvedGame.status !== "completed") {
    throw new PuzzlerProductionSourceError("Production preview requires a completed Puzzler match", 409);
  }
  if (options.snapshot && options.snapshot.gameId !== resolvedGame.id) {
    throw new PuzzlerProductionSourceError("Production snapshot belongs to another game", 400);
  }

  const [match] = await tx
    .select()
    .from(schema.puzzlerMatches)
    .where(eq(schema.puzzlerMatches.gameId, resolvedGame.id));
  if (!match) {
    throw new PuzzlerProductionSourceError("Puzzler match record not found", 404);
  }
  if (match.head < 1) {
    throw new PuzzlerProductionSourceError("Puzzler match has no accepted events", 409);
  }
  if (options.snapshot && options.snapshot.throughEventSequence !== match.head) {
    throw new PuzzlerProductionSourceError("Production source prefix changed", 409);
  }
  if (options.snapshot && options.snapshot.versionDigest !== match.versionDigest) {
    throw new PuzzlerProductionSourceError("Production source version changed", 409);
  }

  const rawSceneSource = await loadPuzzlerSceneSourceForProduction(
    tx,
    resolvedGame.id,
    options.audience,
    options.allowMaterialize === true,
  );
  if (options.snapshot && options.snapshot.sourceDigest !== rawSceneSource.sourceDigest) {
    throw new PuzzlerProductionSourceError("Production source snapshot changed", 409);
  }

  // Strip thinking defensively when public or thinking=false.
  const includeThinking = options.audience === "omniscient" && options.thinking;
  const normalizedMoments: SceneMoment[] = rawSceneSource.moments.map((moment) => {
    if (includeThinking) return moment;
    const { thinking: _omitted, ...rest } = moment;
    return rest;
  });

  const puzzlerSource: PuzzlerSceneSource = {
    ...rawSceneSource,
    moments: normalizedMoments,
  };

  const catalog = buildPuzzlerProductionCatalog(
    resolvedGame.id,
    options.audience,
    includeThinking,
    puzzlerSource,
  );
  const publicationCutoff = options.snapshot?.publicationCutoff ?? new Date().toISOString();
  const sourceHash = sha256StableJson({
    projectionVersion: 1,
    gameId: resolvedGame.id,
    gameKind: "puzzler",
    audience: options.audience,
    thinking: includeThinking,
    throughEventSequence: match.head,
    versionDigest: match.versionDigest,
    sourceDigest: rawSceneSource.sourceDigest,
    catalog,
  });

  if (options.snapshot && options.snapshot.sourceHash !== sourceHash) {
    throw new PuzzlerProductionSourceError("Production source snapshot changed", 409);
  }

  const snapshot: PuzzlerProductionSnapshot = {
    projectionVersion: 1,
    gameId: resolvedGame.id,
    gameKind: "puzzler",
    audience: options.audience,
    thinking: includeThinking,
    throughEventSequence: match.head,
    versionDigest: match.versionDigest,
    sourceDigest: rawSceneSource.sourceDigest,
    publicationCutoff,
    sourceHash,
  };

  const snapshotParam = encodeURIComponent(JSON.stringify(snapshot));
  const productionAssets = puzzlerSource.assets.map((asset) => ({
    ...asset,
    url: `/api/admin/production/games/${encodeURIComponent(resolvedGame.id)}/source/media/${encodeURIComponent(asset.id)}?snapshot=${snapshotParam}`,
  }));

  const [competitionRow] = await tx
    .select({ title: schema.competitions.title })
    .from(schema.competitionVersions)
    .innerJoin(schema.competitions, eq(schema.competitions.id, schema.competitionVersions.competitionId))
    .where(eq(schema.competitionVersions.digest, match.versionDigest))
    .limit(1);

  return {
    snapshot,
    status: resolvedGame.status,
    title: competitionRow?.title ?? resolvedGame.slug,
    description: null,
    puzzlerSource: {
      ...puzzlerSource,
      assets: productionAssets,
    },
    catalog,
  };
}

export async function readPuzzlerProductionSource(
  db: DrizzleDB,
  id: string,
  options: PuzzlerProductionSourceOptions & { offset?: number; limit?: number },
) {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 64;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new PuzzlerProductionSourceError("Invalid Puzzler production source window", 400);
  }
  validateOptions(options);
  // Pre-materialize outside the read-only transaction only for completed, unpinned reads.
  if (options.snapshot === undefined) {
    const [game] = await db
      .select({ id: schema.games.id, status: schema.games.status })
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "puzzler"), eq(schema.games.id, id)));
    const resolved =
      game ??
      (
        await db
          .select({ id: schema.games.id, status: schema.games.status })
          .from(schema.games)
          .where(and(eq(schema.games.gameKind, "puzzler"), eq(schema.games.slug, id)))
      )[0];
    if (resolved?.status === "completed") {
      await loadPuzzlerSceneSourceForProduction(db, resolved.id, options.audience, true);
    }
  }

  return db.transaction(
    async (tx) => {
      const source = await buildPuzzlerProductionSourceSnapshot(tx, id, options);
      const totalMoments = source.catalog.moments.length;
      if (offset > totalMoments) {
        throw new PuzzlerProductionSourceError("Production source window is unavailable", 400);
      }
      const catalogSlice = source.catalog.moments.slice(offset, offset + limit);
      const nextOffset = offset + catalogSlice.length < totalMoments ? offset + catalogSlice.length : null;
      return {
        snapshot: source.snapshot,
        status: source.status,
        title: source.title,
        description: source.description,
        puzzlerSource: source.puzzlerSource,
        catalog: { ...source.catalog, moments: catalogSlice },
        totalMoments,
        nextOffset,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Exact pinned Puzzler room plate bytes for Production Studio and Cloud Batch render workers. */
export async function readPuzzlerProductionMedia(
  db: DrizzleDB,
  id: string,
  assetId: string,
  options: { snapshot: PuzzlerProductionSnapshot },
) {
  return db.transaction(
    async (tx) => {
      const snapshot = decodePuzzlerProductionSnapshot(options.snapshot);
      const source = await buildPuzzlerProductionSourceSnapshot(tx, id, {
        audience: snapshot.audience,
        thinking: snapshot.thinking,
        snapshot,
      });
      if (!source.puzzlerSource.assets.some((asset) => asset.id === assetId)) {
        throw new PuzzlerProductionSourceError("Image is not available in this Puzzler production source", 404);
      }
      const media = await readPuzzlerMedia(tx, source.snapshot.gameId, assetId);
      return { bytes: new Uint8Array(media.bytes), contentType: media.mimeType };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
