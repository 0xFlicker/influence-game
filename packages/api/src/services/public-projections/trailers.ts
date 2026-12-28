import type { DrizzleDB } from "../../db/index.js";
import { listPublicPostgameTrailers } from "../postgame-media.js";
import { jsonProjection, type ReadProjectionOptions, type ProjectionReadResult } from "./contracts.js";
import { PROJECTION_KEYS } from "./keys.js";
import { withSnapshotProjectionLock } from "./locks.js";
import type { PublicPostgameTrailersIndexSnapshot } from "./snapshots.js";
import { activePublicProjectionStore } from "./store/active.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

function isPostgameTrailersIndexSnapshot(
  value: unknown,
): value is PublicPostgameTrailersIndexSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === 1
    && Array.isArray(record.trailers)
    && record.trailers.every((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const item = entry as Record<string, unknown>;
      const media = item.media as Record<string, unknown> | undefined;
      return (
        typeof item.slug === "string"
        && (item.gameKind === "influence" || item.gameKind === "werewolf")
        && typeof item.gameTitle === "string"
        && Boolean(media && typeof media === "object" && media.status === "ready" && typeof media.publishedAt === "string")
      );
    })
  );
}

export async function buildPublicPostgameTrailersSnapshot(
  db: Pick<DrizzleDB, "select">,
  now = new Date(),
): Promise<PublicPostgameTrailersIndexSnapshot> {
  const index = await listPublicPostgameTrailers(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    trailers: index.trailers,
  };
}

export async function readPublicPostgameTrailersSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicPostgameTrailersIndexSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.postgameTrailersIndex,
    isPostgameTrailersIndexSnapshot,
  );
  if (cached) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const buildAndPersist = async (readDb: Pick<DrizzleDB, "select">) => {
    const snapshot = await buildPublicPostgameTrailersSnapshot(readDb, now);
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.postgameTrailersIndex,
      snapshot,
    );
    return { snapshot, body, etag };
  };
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "postgame-trailers-index", (tx) =>
        buildAndPersist(tx),
      )
    : await buildAndPersist(db);

  return {
    data: built.snapshot,
    body: built.body,
    etag: built.etag,
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}
