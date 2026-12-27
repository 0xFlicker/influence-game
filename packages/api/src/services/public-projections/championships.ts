import { eq } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../db/index.js";
import { readChampionship } from "../championships.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "./contracts.js";
import { GAME_PROJECTION_KEYS } from "./keys.js";
import { withChampionshipProjectionLock } from "./locks.js";
import type { PublicChampionshipSnapshot } from "./snapshots.js";
import {
  isValidProjectionSlug,
  type PublicProjectionStore,
} from "./store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

// ---------------------------------------------------------------------------
// Public Championship Projections (`championships/by-slug/<slug>.json`)
// ---------------------------------------------------------------------------

export interface PublicChampionshipDocumentSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  slug: string;
  event: PublicChampionshipSnapshot;
}

function isChampionshipDocumentSnapshot(value: unknown): value is PublicChampionshipDocumentSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.slug === "string"
    && Boolean(r.event && typeof r.event === "object" && !Array.isArray(r.event))
  );
}

export async function readPublicChampionshipSnapshot(
  db: DrizzleDB,
  slugOrId: string,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicChampionshipSnapshot> | null> {
  const { store } = options;
  const trimmed = slugOrId.trim();
  if (isValidProjectionSlug(trimmed)) {
    const cached = await tryStoreGetJson(
      store,
      GAME_PROJECTION_KEYS.championshipBySlug(trimmed),
      isChampionshipDocumentSnapshot,
    );
    if (cached) {
      return jsonProjection(cached.event, { source: "hit", dbState: "bypassed", cacheablePublic: true });
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  let event = await readChampionship(db, trimmed);
  if (!event) return null;

  if (store.backend !== "disabled" && isValidProjectionSlug(event.slug)) {
    const lockedEvent = await withChampionshipProjectionLock(db, event.id, async (tx) => {
      const [fresh] = await tx
        .select({ slug: schema.championshipEvents.slug, published: schema.championshipEvents.published })
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.id, event!.id))
        .limit(1);
      if (!fresh?.published || !isValidProjectionSlug(fresh.slug)) return null;
      const freshEvent = await readChampionship(tx as unknown as DrizzleDB, fresh.slug);
      if (!freshEvent) return null;
      const doc: PublicChampionshipDocumentSnapshot = {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        slug: fresh.slug,
        event: freshEvent,
      };
      await tryStorePutJson(store, GAME_PROJECTION_KEYS.championshipBySlug(fresh.slug), doc);
      return freshEvent;
    });
    if (lockedEvent) event = lockedEvent;
  }
  return jsonProjection(event, { source: "miss", dbState, cacheablePublic: true });
}

export async function refreshPublicChampionshipSnapshots(
  db: DrizzleDB,
  store: PublicProjectionStore,
  options: { now?: Date; eventId?: string | null } = {},
): Promise<{ updatedKeys: string[]; deletedKeys: string[] }> {
  if (store.backend === "disabled") return { updatedKeys: [], deletedKeys: [] };
  const now = options.now ?? new Date();
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];

  const allEvents = await db
    .select({
      id: schema.championshipEvents.id,
      slug: schema.championshipEvents.slug,
      published: schema.championshipEvents.published,
    })
    .from(schema.championshipEvents);

  for (const row of allEvents) {
    if (!isValidProjectionSlug(row.slug)) continue;
    const key = GAME_PROJECTION_KEYS.championshipBySlug(row.slug);
    await withChampionshipProjectionLock(db, row.id, async (tx) => {
      const [fresh] = await tx
        .select({ slug: schema.championshipEvents.slug, published: schema.championshipEvents.published })
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.id, row.id))
        .limit(1);
      if (!fresh?.published) {
        await store.delete(key);
        deletedKeys.push(key);
        return;
      }
      const event = await readChampionship(tx as unknown as DrizzleDB, fresh.slug);
      if (event) {
        const doc: PublicChampionshipDocumentSnapshot = {
          schemaVersion: 1,
          generatedAt: now.toISOString(),
          slug: fresh.slug,
          event,
        };
        await store.put(GAME_PROJECTION_KEYS.championshipBySlug(fresh.slug), JSON.stringify(doc));
        updatedKeys.push(GAME_PROJECTION_KEYS.championshipBySlug(fresh.slug));
      } else {
        await store.delete(key);
        deletedKeys.push(key);
      }
    });
  }
  return { updatedKeys, deletedKeys };
}
