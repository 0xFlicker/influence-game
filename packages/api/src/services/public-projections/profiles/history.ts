import type { ParticipationFilter, HouseParticipation } from "@influence/engine/house-participation";
import { eq } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { isUuidShapedPublicIdentity } from "../../../lib/public-player-identity.js";
import {
  readPublicHouseParticipationAllWithCursorsInTransaction,
  readPublicHouseParticipationAllWithCursors,
  slicePublicHouseParticipationEntries,
  type HistoryCursor,
} from "../../house-participation.js";
import {
  resolvePublicPlayer,
  type PublicPlayerIdentityRef,
  parsePublicPlayerIdentifier,
} from "../../public-player-identity.js";
import type { ProjectionStoreReadOptions } from "../contracts.js";
import { PROFILE_PROJECTION_KEYS } from "../keys.js";
import {
  type ProjectionReadDB,
  type ProjectionTx,
  withProfileProjectionLock,
} from "../locks.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import { deleteStoreKeyBestEffort, deleteHandlePointerIfOwned } from "./cleanup.js";
import type {
  PublicPlayerHistoryPageData,
  PublicPlayerHistorySnapshot,
  PublicPlayerHandlePointerSnapshot,
} from "./contracts.js";
import { normalizePublicPlayerHandleKey } from "./identity.js";
import { isPublicPlayerHandlePointer, assertPublicPlayerHandlePointer } from "./validation.js";

function isPublicPlayerHistoryPageData(value: unknown): value is PublicPlayerHistoryPageData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  if (keys.length !== 2 || !keys.includes("items") || !keys.includes("nextCursor")) return false;
  return (
    Array.isArray(r.items)
    && (r.nextCursor === null || typeof r.nextCursor === "string")
  );
}

function isPublicPlayerHistorySnapshot(value: unknown): value is PublicPlayerHistorySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    r.schemaVersion !== 1
    || typeof r.generatedAt !== "string"
    || typeof r.publicId !== "string"
    || !isUuidShapedPublicIdentity(r.publicId)
    || !r.identity
    || typeof r.identity !== "object"
    || Array.isArray(r.identity)
    || !r.pagesByGameKind
    || typeof r.pagesByGameKind !== "object"
    || Array.isArray(r.pagesByGameKind)
  ) {
    return false;
  }
  const id = r.identity as Record<string, unknown>;
  const idKeys = Object.keys(id);
  if (
    idKeys.length !== 3
    || typeof id.publicId !== "string"
    || typeof id.displayName !== "string"
    || !(id.handle === null || typeof id.handle === "string")
  ) {
    return false;
  }
  const pages = r.pagesByGameKind as Record<string, unknown>;
  if (r.allEntries !== undefined && !Array.isArray(r.allEntries)) {
    return false;
  }
  return (
    isPublicPlayerHistoryPageData(pages.all)
    && isPublicPlayerHistoryPageData(pages.influence)
    && isPublicPlayerHistoryPageData(pages.werewolf)
  );
}

export async function buildPublicPlayerHistorySnapshotInternal(
  db: ProjectionReadDB,
  identifier: string,
  now: Date,
  inTransaction: boolean,
): Promise<PublicPlayerHistorySnapshot | null> {
  const player = await resolvePublicPlayer(db as DrizzleDB, identifier);
  if (!player) return null;
  const allEntries = inTransaction
    ? await readPublicHouseParticipationAllWithCursorsInTransaction(
        db as ProjectionTx,
        player.internalUserId,
      )
    : await readPublicHouseParticipationAllWithCursors(
        db as DrizzleDB,
        player.internalUserId,
      );
  const allPage = slicePublicHouseParticipationEntries(allEntries, "all", null, 20);
  const influencePage = slicePublicHouseParticipationEntries(allEntries, "influence", null, 20);
  const werewolfPage = slicePublicHouseParticipationEntries(allEntries, "werewolf", null, 20);
  const snapshot: PublicPlayerHistorySnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    publicId: player.identity.publicId.toLowerCase(),
    identity: player.identity,
    pagesByGameKind: {
      all: allPage,
      influence: influencePage,
      werewolf: werewolfPage,
    },
    allEntries,
  };
  if (!isPublicPlayerHistorySnapshot(snapshot)) {
    throw new Error("Invalid public player history snapshot");
  }
  return snapshot;
}

export async function readPublicPlayerHistoryPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  cursor: HistoryCursor | null = null,
  options: ProjectionStoreReadOptions,
): Promise<
  | {
      status: "found";
      data: { identity: PublicPlayerIdentityRef; items: HouseParticipation[]; nextCursor: string | null };
      body: string;
      source: "hit" | "miss";
      dbState: "bypassed" | "warm" | "woken";
    }
  | {
      status: "not_found";
      source: "miss";
      dbState: "bypassed" | "warm" | "woken";
    }
> {
  const { store } = options;
  const parsed = parsePublicPlayerIdentifier(identifier);
  if (!parsed) {
    return { status: "not_found", source: "miss", dbState: "bypassed" };
  }

  let cached: PublicPlayerHistorySnapshot | null = null;
  if (store.backend !== "disabled") {
    if (parsed.kind === "public_id") {
      cached = await tryStoreGetJson(
        store,
        PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(parsed.value.toLowerCase()),
        isPublicPlayerHistorySnapshot,
      );
    } else {
      const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value);
      const pointer = await tryStoreGetJson(store, handleKey, isPublicPlayerHandlePointer);
      if (pointer && pointer.handle === parsed.value) {
        const candidate = await tryStoreGetJson(
          store,
          PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(pointer.publicId),
          isPublicPlayerHistorySnapshot,
        );
        if (candidate && candidate.identity.handle === parsed.value) {
          cached = candidate;
        } else if (candidate) {
          await deleteStoreKeyBestEffort(store, handleKey);
        }
      }
    }
  }

  if (cached) {
    if (cursor === null) {
      const data = { identity: cached.identity, ...cached.pagesByGameKind[gameKind] };
      return {
        status: "found",
        data,
        body: JSON.stringify(data),
        source: "hit",
        dbState: "bypassed",
      };
    }
    if (Array.isArray(cached.allEntries)) {
      const page = slicePublicHouseParticipationEntries(cached.allEntries, gameKind, cursor, 20);
      const data = { identity: cached.identity, ...page };
      return {
        status: "found",
        data,
        body: JSON.stringify(data),
        source: "hit",
        dbState: "bypassed",
      };
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();

  const extractPage = (snapshot: PublicPlayerHistorySnapshot) =>
    cursor === null
      ? snapshot.pagesByGameKind[gameKind]
      : slicePublicHouseParticipationEntries(snapshot.allEntries ?? [], gameKind, cursor, 20);

  if (store.backend === "disabled") {
    const built = await buildPublicPlayerHistorySnapshotInternal(db, identifier, now, false);
    if (!built) return { status: "not_found", source: "miss", dbState };
    const data = { identity: built.identity, ...extractPage(built) };
    return {
      status: "found",
      data,
      body: JSON.stringify(data),
      source: "miss",
      dbState,
    };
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
        await deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value));
      }
      return { status: "not_found", source: "miss", dbState };
    }

    const lockedOutcome = await withProfileProjectionLock(
      db,
      "player",
      targetPublicId,
      async (tx) => {
        const built = await buildPublicPlayerHistorySnapshotInternal(tx, targetPublicId, now, true);
        if (!built) {
          await deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(targetPublicId));
          if (parsed.kind === "handle") {
            await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
              deleteStoreKeyBestEffort(store, key),
            );
          }
          return { kind: "not_found" as const };
        }
        const currentHandle = normalizePublicPlayerHandleKey(built.identity.handle);
        if (parsed.kind === "handle" && currentHandle !== parsed.value) {
          await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
            deleteStoreKeyBestEffort(store, key),
          );
          return { kind: "handle_moved" as const };
        }
        const writes: Array<Promise<unknown>> = [
          tryStorePutJson(store, PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(built.publicId), built),
        ];
        if (currentHandle) {
          const pointer: PublicPlayerHandlePointerSnapshot = {
            schemaVersion: 1,
            generatedAt: built.generatedAt,
            handle: currentHandle,
            publicId: built.publicId,
          };
          assertPublicPlayerHandlePointer(pointer);
          writes.push(tryStorePutJson(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(currentHandle), pointer));
        }
        await Promise.all(writes);
        return { kind: "found" as const, snapshot: built };
      },
    );

    if (lockedOutcome.kind === "handle_moved") continue;
    if (lockedOutcome.kind === "not_found") return { status: "not_found", source: "miss", dbState };
    const data = { identity: lockedOutcome.snapshot.identity, ...extractPage(lockedOutcome.snapshot) };
    return {
      status: "found",
      data,
      body: JSON.stringify(data),
      source: "miss",
      dbState,
    };
  }

  return { status: "not_found", source: "miss", dbState };
}

export async function readPublicPlayerHistoryFirstPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ProjectionStoreReadOptions,
) {
  return readPublicPlayerHistoryPageSnapshot(db, identifier, gameKind, null, options);
}
