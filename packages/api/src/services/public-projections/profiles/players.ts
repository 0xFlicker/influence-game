import type { ParticipationFilter } from "@influence/engine/house-participation";
import { eq } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { parsePublicPlayerIdentifier } from "../../public-player-identity.js";
import { type PublicPlayerProfileEnvelope, PUBLIC_PLAYER_NOT_FOUND } from "../../public-player-profile.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "../contracts.js";
import { PROFILE_PROJECTION_KEYS, PROJECTION_KEYS } from "../keys.js";
import { withProfileProjectionLock } from "../locks.js";
import { isSeasonsIndexSnapshot } from "../seasons/index-snapshot.js";
import type { PublicSeasonBundleSnapshot, PublicSeasonsIndexSnapshot } from "../snapshots.js";
import { type PublicProjectionStore } from "../store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import { buildPublicPlayerProfileSnapshotInternal } from "./builders.js";
import { deleteStoreKeyBestEffort, deleteHandlePointerIfOwned } from "./cleanup.js";
import type { PublicPlayerProfileSnapshot, PublicPlayerHandlePointerSnapshot } from "./contracts.js";
import { normalizePublicPlayerHandleKey } from "./identity.js";
import { isSeasonDefaultBundleSnapshot, resolvePlayerSnapshotWithSeasonFreshness } from "./season.js";
import {
  isPublicPlayerProfileSnapshot,
  isPublicPlayerHandlePointer,
  assertPublicPlayerHandlePointer,
} from "./validation.js";

function projectPlayerEnvelope(
  snapshot: PublicPlayerProfileSnapshot,
  gameKind: ParticipationFilter,
): PublicPlayerProfileEnvelope {
  return {
    schemaVersion: 1,
    status: "found",
    profile: {
      ...snapshot.profile,
      recentResults: snapshot.recentResultsByGameKind[gameKind],
    },
  };
}

export async function tryReadPublicPlayerProfileFromStore(
  store: PublicProjectionStore,
  identifier: string,
  gameKind: ParticipationFilter = "all",
): Promise<
  | { status: "hit"; envelope: PublicPlayerProfileEnvelope }
  | { status: "invalid_identifier"; envelope: typeof PUBLIC_PLAYER_NOT_FOUND }
  | { status: "miss" }
> {
  const parsed = parsePublicPlayerIdentifier(identifier);
  if (!parsed) {
    return { status: "invalid_identifier", envelope: PUBLIC_PLAYER_NOT_FOUND };
  }
  if (store.backend === "disabled") {
    return { status: "miss" };
  }

  let cached: PublicPlayerProfileSnapshot | null = null;
  let defaultSeasonBundle: PublicSeasonBundleSnapshot | null = null;
  let seasonsIndex: PublicSeasonsIndexSnapshot | null = null;

  if (parsed.kind === "public_id") {
    const publicId = parsed.value.toLowerCase();
    [cached, defaultSeasonBundle] = await Promise.all([
      tryStoreGetJson(
        store,
        PROFILE_PROJECTION_KEYS.playerProfileByPublicId(publicId),
        isPublicPlayerProfileSnapshot,
      ),
      tryStoreGetJson(store, PROJECTION_KEYS.seasonsDefaultBundle, isSeasonDefaultBundleSnapshot),
    ]);
    if (cached && !defaultSeasonBundle) {
      seasonsIndex = await tryStoreGetJson(store, PROJECTION_KEYS.seasonsIndex, isSeasonsIndexSnapshot);
    }
  } else {
    const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value);
    const pointer = await tryStoreGetJson(store, handleKey, isPublicPlayerHandlePointer);
    if (pointer && pointer.handle === parsed.value) {
      const [candidate, bundle] = await Promise.all([
        tryStoreGetJson(
          store,
          PROFILE_PROJECTION_KEYS.playerProfileByPublicId(pointer.publicId),
          isPublicPlayerProfileSnapshot,
        ),
        tryStoreGetJson(store, PROJECTION_KEYS.seasonsDefaultBundle, isSeasonDefaultBundleSnapshot),
      ]);
      if (candidate && candidate.profile.identity.handle === parsed.value) {
        cached = candidate;
        defaultSeasonBundle = bundle;
        if (!defaultSeasonBundle) {
          seasonsIndex = await tryStoreGetJson(store, PROJECTION_KEYS.seasonsIndex, isSeasonsIndexSnapshot);
        }
      } else {
        // Stale pointer (user renamed or became hidden); purge pointer and fall back to DB.
        await deleteStoreKeyBestEffort(store, handleKey);
      }
    }
  }

  if (!cached) {
    return { status: "miss" };
  }

  const resolved = resolvePlayerSnapshotWithSeasonFreshness(
    cached,
    defaultSeasonBundle,
    seasonsIndex,
  );
  if (resolved.status !== "hit") {
    return { status: "miss" };
  }

  return {
    status: "hit",
    envelope: projectPlayerEnvelope(resolved.snapshot, gameKind),
  };
}

export async function readPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicPlayerProfileEnvelope>> {
  const { store } = options;
  const parsed = parsePublicPlayerIdentifier(identifier);
  const storeRead = await tryReadPublicPlayerProfileFromStore(store, identifier, gameKind);
  if (storeRead.status === "invalid_identifier" || !parsed) {
    return jsonProjection(PUBLIC_PLAYER_NOT_FOUND, { source: "miss", dbState: "bypassed", cacheablePublic: false });
  }
  if (storeRead.status === "hit") {
    return jsonProjection(storeRead.envelope, { source: "hit", dbState: "bypassed", cacheablePublic: false });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();

  if (store.backend === "disabled") {
    const built = await buildPublicPlayerProfileSnapshotInternal({ db }, identifier, now);
    if (!built) {
      return jsonProjection(PUBLIC_PLAYER_NOT_FOUND, { source: "miss", dbState, cacheablePublic: false });
    }
    const envelope = projectPlayerEnvelope(built, gameKind);
    return jsonProjection(envelope, { source: "miss", dbState, cacheablePublic: false });
  }

  const resolveTargetPublicId = async (): Promise<string | null> => {
    if (parsed.kind === "public_id") return parsed.value.toLowerCase();
    const [row] = await db
      .select({ publicId: schema.users.publicId })
      .from(schema.users)
      .where(eq(schema.users.handle, parsed.value))
      .limit(1);
    return row ? row.publicId.toLowerCase() : null;
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const targetPublicId = await resolveTargetPublicId();
    if (!targetPublicId) {
      if (parsed.kind === "handle") {
        await deleteStoreKeyBestEffort(
          store,
          PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value),
        );
      }
      return jsonProjection(PUBLIC_PLAYER_NOT_FOUND, { source: "miss", dbState, cacheablePublic: false });
    }

    const lockedOutcome = await withProfileProjectionLock(
      db,
      "player",
      targetPublicId,
      async (tx) => {
        const built = await buildPublicPlayerProfileSnapshotInternal({ db: tx, inTransaction: true }, targetPublicId, now);
        if (!built) {
          await deleteStoreKeyBestEffort(
            store,
            PROFILE_PROJECTION_KEYS.playerProfileByPublicId(targetPublicId),
          );
          if (parsed.kind === "handle") {
            await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
              deleteStoreKeyBestEffort(store, key),
            );
          }
          return { kind: "not_found" as const };
        }

        const currentHandle = normalizePublicPlayerHandleKey(built.profile.identity.handle);
        if (parsed.kind === "handle" && currentHandle !== parsed.value) {
          await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
            deleteStoreKeyBestEffort(store, key),
          );
          return { kind: "handle_moved" as const };
        }

        const writes: Array<Promise<unknown>> = [
          tryStorePutJson(
            store,
            PROFILE_PROJECTION_KEYS.playerProfileByPublicId(built.publicId),
            built,
          ),
        ];
        if (currentHandle) {
          const pointer: PublicPlayerHandlePointerSnapshot = {
            schemaVersion: 1,
            generatedAt: built.generatedAt,
            handle: currentHandle,
            publicId: built.publicId,
          };
          assertPublicPlayerHandlePointer(pointer);
          writes.push(
            tryStorePutJson(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(currentHandle), pointer),
          );
        }
        await Promise.all(writes);
        return { kind: "found" as const, snapshot: built };
      },
    );

    if (lockedOutcome.kind === "handle_moved") {
      continue;
    }
    if (lockedOutcome.kind === "not_found") {
      return jsonProjection(PUBLIC_PLAYER_NOT_FOUND, { source: "miss", dbState, cacheablePublic: false });
    }

    const envelope = projectPlayerEnvelope(lockedOutcome.snapshot, gameKind);
    return jsonProjection(envelope, { source: "miss", dbState, cacheablePublic: false });
  }

  return jsonProjection(PUBLIC_PLAYER_NOT_FOUND, { source: "miss", dbState, cacheablePublic: false });
}
