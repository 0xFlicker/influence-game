import { type DrizzleDB, schema } from "../../db/index.js";
import { isInviteRequired } from "../../lib/invite-codes.js";
import { type SignupBucketState, readSignupBucketState } from "../signup-admission.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "./contracts.js";
import { GAME_PROJECTION_KEYS } from "./keys.js";
import { withSnapshotProjectionLock } from "./locks.js";
import { type PublicProjectionStore } from "./store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

// ---------------------------------------------------------------------------
// Public Auth Settings Projections (`auth/signup-bucket.json`, `auth/invite-required.json`)
// ---------------------------------------------------------------------------

export interface PublicSignupBucketSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  bucket: SignupBucketState;
}

export interface PublicInviteRequiredSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  required: boolean;
}

function isPublicSignupBucketSnapshot(value: unknown): value is PublicSignupBucketSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const b = r.bucket as Record<string, unknown> | undefined;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && Boolean(b && typeof b === "object" && !Array.isArray(b))
    && typeof b!.rate === "number"
    && typeof b!.balance === "string"
    && typeof b!.updatedMs === "string"
  );
}

function isPublicInviteRequiredSnapshot(value: unknown): value is PublicInviteRequiredSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && typeof r.required === "boolean"
  );
}

export async function buildPublicSignupBucketSnapshot(
  db: Pick<DrizzleDB, "execute">,
  now = new Date(),
): Promise<PublicSignupBucketSnapshot> {
  const bucket = await readSignupBucketState(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    bucket,
  };
}

export async function buildPublicInviteRequiredSnapshot(
  db: Pick<DrizzleDB, "select">,
  now = new Date(),
): Promise<PublicInviteRequiredSnapshot> {
  const required = await isInviteRequired(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    required,
  };
}

export async function readPublicSignupBucketSnapshot(
  db: DrizzleDB,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicSignupBucketSnapshot>> {
  const { store } = options;
  if (store.backend !== "disabled") {
    const cached = await tryStoreGetJson(
      store,
      GAME_PROJECTION_KEYS.authSignupBucket,
      isPublicSignupBucketSnapshot,
    );
    if (cached) {
      return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: false });
    }
  }
  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "auth-signup-bucket", async (tx) => {
        const snapshot = await buildPublicSignupBucketSnapshot(tx, now);
        await tryStorePutJson(store, GAME_PROJECTION_KEYS.authSignupBucket, snapshot);
        return snapshot;
      })
    : await buildPublicSignupBucketSnapshot(db, now);
  return jsonProjection(built, { source: "miss", dbState, cacheablePublic: false });
}

export interface OccupiedAgentNamesSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  names: string[];
}

export function isOccupiedAgentNamesSnapshot(value: unknown): value is OccupiedAgentNamesSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.schemaVersion === 1
    && typeof candidate.generatedAt === "string"
    && Array.isArray(candidate.names)
    && candidate.names.every((item) => typeof item === "string")
  );
}

export async function buildOccupiedAgentNamesSnapshot(
  db: Pick<DrizzleDB, "select">,
  now = new Date(),
): Promise<OccupiedAgentNamesSnapshot> {
  const rows = await db.select({ name: schema.agentProfiles.name }).from(schema.agentProfiles);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    names: rows.map((row) => row.name),
  };
}

export async function refreshOccupiedAgentNamesSnapshot(
  db: DrizzleDB,
  store: PublicProjectionStore,
  now = new Date(),
): Promise<boolean> {
  if (store.backend === "disabled") return false;
  await withSnapshotProjectionLock(db, "occupied-agent-names", async (tx) => {
    const snapshot = await buildOccupiedAgentNamesSnapshot(tx, now);
    await store.put(GAME_PROJECTION_KEYS.occupiedAgentNames, JSON.stringify(snapshot));
  });
  return true;
}

export async function readOccupiedAgentNamesSnapshotZeroDb(
  store: PublicProjectionStore,
): Promise<string[] | null> {
  if (store.backend === "disabled") return null;
  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.occupiedAgentNames,
    isOccupiedAgentNamesSnapshot,
  );
  return cached ? cached.names : null;
}

export async function readPublicInviteRequiredSnapshot(
  db: DrizzleDB,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicInviteRequiredSnapshot>> {
  const { store } = options;
  if (store.backend !== "disabled") {
    const cached = await tryStoreGetJson(
      store,
      GAME_PROJECTION_KEYS.authInviteRequired,
      isPublicInviteRequiredSnapshot,
    );
    if (cached) {
      return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: false });
    }
  }
  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "auth-invite-required", async (tx) => {
        const snapshot = await buildPublicInviteRequiredSnapshot(tx, now);
        await tryStorePutJson(store, GAME_PROJECTION_KEYS.authInviteRequired, snapshot);
        return snapshot;
      })
    : await buildPublicInviteRequiredSnapshot(db, now);
  return jsonProjection(built, { source: "miss", dbState, cacheablePublic: false });
}
