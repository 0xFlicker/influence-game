import {and,eq,inArray,sql} from "drizzle-orm";
import {resolveProductionMomentIds,selectProductionMoments,validateProductionTags,
  type ProductionCatalog,type ProductionSelection,type ProductionTags} from "@influence/engine/production-moments";
import {stableProductionJson} from "@influence/engine/production-moments/export";
import {
  applyBulkAnnotationPatch,
  type BulkMomentAnnotationRequest,
  type BulkMomentAnnotationResponse,
  type MomentAnnotationRecord,
} from "@influence/engine/production-studio-contracts";
import {schema,type DrizzleDB} from "../db/index.js";

export interface MomentAnnotation {momentId: string; tags: ProductionTags; revision: number}
export class AnnotationConflict extends Error {
  constructor(readonly current: MomentAnnotation) {super("Moment tags changed. Compare your draft with the saved tags before retrying.");}
}
export class BulkAnnotationConflict extends Error {
  constructor(readonly response: BulkMomentAnnotationResponse) {super("One or more moment tags changed. Refresh tags before retrying.");}
}
export class BulkAnnotationRaceError extends Error {
  constructor(readonly conflictedMomentIds: readonly string[]) {super("Concurrent bulk annotation update conflict");}
}
export function decodeAnnotationReplacement(value: unknown): {expectedRevision:number;tags:ProductionTags} {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Annotation replacement must be an object");
  const body = value as Record<string,unknown>;
  if (Object.keys(body).sort().join() !== "expectedRevision,tags" || !Number.isSafeInteger(body.expectedRevision)
    || Number(body.expectedRevision) < 0 || Number(body.expectedRevision) >= 2147483647)
    throw new Error("Annotation replacement requires a valid expectedRevision and tags");
  return {expectedRevision:Number(body.expectedRevision),tags:validateProductionTags(body.tags)};
}

/** Callers supply the current authorized catalog, never trust a decoded client key. */
export async function replaceMomentAnnotation(db: Pick<DrizzleDB,"select"|"insert"|"update">, catalog: ProductionCatalog, momentId: string,
  actorId: string, replacement: unknown): Promise<MomentAnnotation> {
  resolveProductionMomentIds(catalog,[momentId]);
  const input = decodeAnnotationReplacement(replacement);
  const table = schema.productionMomentAnnotations;
  const changes = {tags:{...input.tags},updatedById:actorId,updatedAt:new Date()};
  const [written] = input.expectedRevision === 0
    ? await db.insert(table).values({...changes,gameId:catalog.gameId,momentKey:momentId,revision:1})
      .onConflictDoNothing().returning()
    : await db.update(table).set({...changes,revision:sql`${table.revision} + 1`})
      .where(and(eq(table.gameId,catalog.gameId),eq(table.momentKey,momentId),eq(table.revision,input.expectedRevision))).returning();
  if (written) return {momentId,tags:written.tags,revision:written.revision};
  const [current] = await db.select().from(table).where(and(eq(table.gameId,catalog.gameId),eq(table.momentKey,momentId)));
  throw new AnnotationConflict({momentId,tags:current?.tags ?? {},revision:current?.revision ?? 0});
}

/** One SQL read is a consistent tag snapshot; unauthorized keys never leave it. */
export async function readMomentAnnotations(db: Pick<DrizzleDB,"select">, catalog: ProductionCatalog): Promise<MomentAnnotation[]> {
  const available = new Set(catalog.moments.map(moment => moment.id));
  if (!available.size) return [];
  const table = schema.productionMomentAnnotations;
  const rows = await db.select().from(table).where(and(eq(table.gameId,catalog.gameId),inArray(table.momentKey,[...available])))
    .limit(available.size);
  return rows.filter(row => available.has(row.momentKey)).map(row => ({momentId:row.momentKey,tags:row.tags,revision:row.revision}));
}

/**
 * Atomically patch up to BULK_ANNOTATION_MAX_MOMENTS annotations inside the
 * caller's repeatable-read transaction using a single batch SELECT, at most one
 * batch INSERT, and at most one batch UPDATE.
 */
export async function bulkPatchMomentAnnotations(
  db: Pick<DrizzleDB, "select" | "insert" | "update" | "execute">,
  catalog: ProductionCatalog,
  actorId: string,
  request: Pick<BulkMomentAnnotationRequest, "momentIds" | "addTags" | "removeTagKeys" | "expectedRevisions">,
): Promise<BulkMomentAnnotationResponse> {
  resolveProductionMomentIds(catalog, request.momentIds);
  const table = schema.productionMomentAnnotations;
  const existingRows = await db
    .select()
    .from(table)
    .where(and(eq(table.gameId, catalog.gameId), inArray(table.momentKey, [...request.momentIds])));
  const existingById = new Map(existingRows.map(row => [row.momentKey, row]));

  const conflicts: MomentAnnotationRecord[] = [];
  if (request.expectedRevisions) {
    for (const momentId of request.momentIds) {
      if (!Object.hasOwn(request.expectedRevisions, momentId)) continue;
      const existing = existingById.get(momentId);
      const currentRevision = existing?.revision ?? 0;
      if (currentRevision !== request.expectedRevisions[momentId]) {
        conflicts.push({ momentId, tags: existing?.tags ?? {}, revision: currentRevision });
      }
    }
  }
  if (conflicts.length > 0) {
    const annotations: MomentAnnotationRecord[] = request.momentIds.map(momentId => {
      const existing = existingById.get(momentId);
      return { momentId, tags: existing?.tags ?? {}, revision: existing?.revision ?? 0 };
    });
    throw new BulkAnnotationConflict({ annotations, updatedCount: 0, conflicts });
  }

  const toInsert: Array<{ momentId: string; tags: Record<string, string> }> = [];
  const toUpdate: Array<{ momentId: string; tags: Record<string, string>; expectedRevision: number }> = [];
  const resultById = new Map<string, MomentAnnotationRecord>();

  for (const momentId of request.momentIds) {
    const existing = existingById.get(momentId);
    const currentTags: ProductionTags = existing?.tags ?? {};
    const currentRevision = existing?.revision ?? 0;
    const nextTags = applyBulkAnnotationPatch(currentTags, {
      addTags: request.addTags,
      removeTagKeys: request.removeTagKeys,
    });
    if (stableProductionJson(nextTags) === stableProductionJson(currentTags)) {
      resultById.set(momentId, { momentId, tags: currentTags, revision: currentRevision });
      continue;
    }
    const plainNextTags: Record<string, string> = { ...nextTags };
    if (!existing) {
      toInsert.push({ momentId, tags: plainNextTags });
    } else {
      toUpdate.push({ momentId, tags: plainNextTags, expectedRevision: currentRevision });
    }
  }

  const now = new Date();
  if (toInsert.length > 0) {
    const inserted = await db
      .insert(table)
      .values(toInsert.map(item => ({
        gameId: catalog.gameId,
        momentKey: item.momentId,
        tags: item.tags,
        revision: 1,
        updatedById: actorId,
        updatedAt: now,
      })))
      .onConflictDoNothing()
      .returning();
    const insertedSet = new Set(inserted.map(row => row.momentKey));
    if (inserted.length !== toInsert.length) {
      const missed = toInsert.filter(item => !insertedSet.has(item.momentId)).map(item => item.momentId);
      throw new BulkAnnotationRaceError(missed);
    }
    for (const row of inserted) {
      resultById.set(row.momentKey, { momentId: row.momentKey, tags: row.tags, revision: row.revision });
    }
  }

  if (toUpdate.length > 0) {
    const valuesSql = sql.join(
      toUpdate.map(item => sql`(${item.momentId}::text, ${JSON.stringify(item.tags)}::jsonb, ${item.expectedRevision}::integer)`),
      sql`, `,
    );
    const updatedRows = await db.execute<{ momentKey: string; tags: Record<string, string>; revision: number }>(sql`
      UPDATE ${table} AS t
      SET tags = v.tags,
          revision = t.revision + 1,
          updated_by_id = ${actorId},
          updated_at = ${now.toISOString()}::timestamptz
      FROM (VALUES ${valuesSql}) AS v(moment_key, tags, expected_revision)
      WHERE t.game_id = ${catalog.gameId}
        AND t.moment_key = v.moment_key
        AND t.revision = v.expected_revision
      RETURNING t.moment_key AS "momentKey", t.tags AS "tags", t.revision AS "revision"
    `);
    const updatedSet = new Set(updatedRows.map(row => row.momentKey));
    if (updatedRows.length !== toUpdate.length) {
      const missed = toUpdate.filter(item => !updatedSet.has(item.momentId)).map(item => item.momentId);
      throw new BulkAnnotationRaceError(missed);
    }
    for (const row of updatedRows) {
      resultById.set(row.momentKey, { momentId: row.momentKey, tags: row.tags, revision: Number(row.revision) });
    }
  }

  return {
    annotations: request.momentIds.map(momentId => resultById.get(momentId)!),
    updatedCount: toInsert.length + toUpdate.length,
  };
}

/** The resolved snapshot records exact IDs. Later predicate edits cannot change it. */
export async function resolveAnnotatedSelection(db: Pick<DrizzleDB,"select">, catalog: ProductionCatalog,
  selection: ProductionSelection) {
  const annotations = await readMomentAnnotations(db,catalog);
  const tags = Object.fromEntries(annotations.map(row => [row.momentId,row.tags]));
  const moments = selectProductionMoments(catalog,selection,tags);
  const byId = new Map(annotations.map(row => [row.momentId,row]));
  return {momentIds:moments.map(moment => moment.id),
    annotations:moments.map(moment => byId.get(moment.id) ?? {momentId:moment.id,tags:{},revision:0})};
}
