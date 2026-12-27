import { eq, or } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { isValidPublicAgentId } from "../../public-agent-profile.js";
import { isImportedSyntheticPlayer } from "../../public-player-identity.js";
import { PROFILE_PROJECTION_KEYS } from "../keys.js";
import { withProfileProjectionLock, type ProjectionReadDB } from "../locks.js";
import { type PublicProjectionStore, waitForProjectionWrites } from "../store/contract.js";
import { storeGetJsonStrict } from "../store/json.js";
import {
  buildPublicAgentProfileSnapshotInternal,
  buildPublicAgentArtworkSourceWithPointers,
  warmPublicAgentImagePointers,
  buildPublicPlayerProfileSnapshotInternal,
} from "./builders.js";
import { deleteHandlePointerIfOwned } from "./cleanup.js";
import type { ProfileRefreshMutationCounts, PublicPlayerHandlePointerSnapshot } from "./contracts.js";
import { buildPublicPlayerHistorySnapshotInternal } from "./history.js";
import { normalizePublicPlayerHandleKey, normalizePublicPlayerUuid } from "./identity.js";
import { isPublicAgentArtworkSourceSnapshot, assertPublicPlayerHandlePointer } from "./validation.js";

export async function refreshAgentProfileProjection(
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentId: string,
  now: Date,
  options: { purgeFirst?: boolean } = {},
): Promise<ProfileRefreshMutationCounts> {
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  if (!isValidPublicAgentId(agentId) || store.backend === "disabled") {
    return { updatedKeys, deletedKeys };
  }

  const agentKey = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const artKey = PROFILE_PROJECTION_KEYS.agentArtworkById(agentId);
  const purgeDerivatives = () => store.deletePrefix?.(PROFILE_PROJECTION_KEYS.agentArtworkCachePrefix(agentId));
  const purgeProfile = async () => {
    await waitForProjectionWrites([store.delete(agentKey), store.delete(artKey)]);
    deletedKeys.push(agentKey, artKey);
    await purgeDerivatives();
  };

  await withProfileProjectionLock(db, "agent", agentId, async (tx) => {
    if (options.purgeFirst) await purgeProfile();

    const [snapshot, artworkBuilt] = await Promise.all([
      buildPublicAgentProfileSnapshotInternal(tx, agentId, now, true),
      buildPublicAgentArtworkSourceWithPointers(tx, agentId, now),
    ]);
    if (!snapshot) {
      if (!options.purgeFirst) await purgeProfile();
      return;
    }
    if (artworkBuilt) {
      const { snapshot: artwork, publicImagePointers } = artworkBuilt;
      if (!options.purgeFirst) {
        const previous = await storeGetJsonStrict(store, artKey, isPublicAgentArtworkSourceSnapshot);
        // Failed refreshes invalidate the source. A missing source can still have old derivatives.
        if (!previous
          || previous.contentRevisionId !== artwork.contentRevisionId
          || previous.portraitUrl !== artwork.portraitUrl
          || previous.bodyUrl !== artwork.bodyUrl
          || previous.fullBodyUrl !== artwork.fullBodyUrl
        ) await purgeDerivatives();
      }
      // Publish dependencies first so a failed image upload cannot expose a broken source.
      await warmPublicAgentImagePointers(store, publicImagePointers, now, { strictWrite: true });
      await store.put(artKey, JSON.stringify(artwork));
      updatedKeys.push(artKey);
    } else if (!options.purgeFirst) {
      await store.delete(artKey);
      deletedKeys.push(artKey);
      await purgeDerivatives();
    }
    await store.put(agentKey, JSON.stringify(snapshot));
    updatedKeys.push(agentKey);
  });

  return { updatedKeys, deletedKeys };
}

export async function refreshPlayerProfileProjection(
  db: DrizzleDB,
  store: PublicProjectionStore,
  target: {
    userId?: string | null;
    userPublicId?: string | null;
    previousHandle?: string | null;
  },
  now: Date,
  options: { purgeFirst?: boolean } = {},
): Promise<
  ProfileRefreshMutationCounts & {
    resolvedUserId: string | null;
    resolvedPublicId: string | null;
    isPubliclyVisible: boolean;
  }
> {
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  const deletedSet = new Set<string>();
  const delOnce = async (key: string) => {
    if (deletedSet.has(key)) return;
    await store.delete(key);
    deletedSet.add(key);
    deletedKeys.push(key);
  };

  const prevHandle = normalizePublicPlayerHandleKey(target.previousHandle);
  const knownPublicId = normalizePublicPlayerUuid(target.userPublicId);

  if (store.backend === "disabled") {
    return {
      updatedKeys,
      deletedKeys,
      resolvedUserId: target.userId ?? null,
      resolvedPublicId: knownPublicId,
      isPubliclyVisible: false,
    };
  }

  let lockPublicId = knownPublicId;
  if (!lockPublicId && target.userId) {
    const [lookup] = await db
      .select({ publicId: schema.users.publicId })
      .from(schema.users)
      .where(eq(schema.users.id, target.userId))
      .limit(1);
    lockPublicId = lookup ? lookup.publicId.toLowerCase() : null;
  }

  const executeLocked = async (tx: ProjectionReadDB, inTransaction: boolean) => {
    const resolvedPublicId = lockPublicId;
    if (options.purgeFirst) {
      if (resolvedPublicId) {
        await delOnce(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(resolvedPublicId));
        await delOnce(PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(resolvedPublicId));
      }
      if (prevHandle) {
        await deleteHandlePointerIfOwned(store, prevHandle, resolvedPublicId, delOnce);
      }
    }

    let user: {
      id: string;
      publicId: string;
      handle: string | null;
      deletedAt: string | null;
      bannedAt: string | null;
      walletAddress: string | null;
    } | undefined;

    if (target.userId || resolvedPublicId) {
      const predicate = target.userId && resolvedPublicId
        ? or(eq(schema.users.id, target.userId), eq(schema.users.publicId, resolvedPublicId))
        : target.userId
          ? eq(schema.users.id, target.userId)
          : eq(schema.users.publicId, resolvedPublicId!);
      [user] = await tx
        .select({
          id: schema.users.id,
          publicId: schema.users.publicId,
          handle: schema.users.handle,
          deletedAt: schema.users.deletedAt,
          bannedAt: schema.users.bannedAt,
          walletAddress: schema.users.walletAddress,
        })
        .from(schema.users)
        .where(predicate)
        .limit(1);
    }

    const finalPublicId = user ? user.publicId.toLowerCase() : resolvedPublicId;
    const isVisible = Boolean(
      user && !user.deletedAt && !user.bannedAt && !isImportedSyntheticPlayer(user.walletAddress),
    );
    const currentHandle = isVisible ? normalizePublicPlayerHandleKey(user?.handle) : null;

    if (prevHandle && prevHandle !== currentHandle) {
      await deleteHandlePointerIfOwned(store, prevHandle, finalPublicId, delOnce);
    }

    if (isVisible && finalPublicId) {
      const snapshot = await buildPublicPlayerProfileSnapshotInternal(
        tx,
        finalPublicId,
        now,
        inTransaction,
      );
      if (snapshot) {
        const profileKey = PROFILE_PROJECTION_KEYS.playerProfileByPublicId(finalPublicId);
        const historySnapshot = await buildPublicPlayerHistorySnapshotInternal(
          tx,
          finalPublicId,
          now,
          inTransaction,
        );
        await store.put(profileKey, JSON.stringify(snapshot));
        updatedKeys.push(profileKey);
        if (historySnapshot) {
          const historyKey = PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(finalPublicId);
          await store.put(historyKey, JSON.stringify(historySnapshot));
          updatedKeys.push(historyKey);
        }
        if (currentHandle) {
          const pointer: PublicPlayerHandlePointerSnapshot = {
            schemaVersion: 1,
            generatedAt: snapshot.generatedAt,
            handle: currentHandle,
            publicId: finalPublicId,
          };
          assertPublicPlayerHandlePointer(pointer);
          const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(currentHandle);
          await store.put(handleKey, JSON.stringify(pointer));
          updatedKeys.push(handleKey);
        }
        return {
          updatedKeys,
          deletedKeys,
          resolvedUserId: user!.id,
          resolvedPublicId: finalPublicId,
          isPubliclyVisible: true,
        };
      }
    }

    if (finalPublicId) {
      await delOnce(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(finalPublicId));
      await delOnce(PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(finalPublicId));
    }
    const dbHandle = normalizePublicPlayerHandleKey(user?.handle);
    if (dbHandle) {
      await deleteHandlePointerIfOwned(store, dbHandle, finalPublicId, delOnce);
    }

    return {
      updatedKeys,
      deletedKeys,
      resolvedUserId: user?.id ?? target.userId ?? null,
      resolvedPublicId: finalPublicId,
      isPubliclyVisible: false,
    };
  };

  if (lockPublicId) {
    return withProfileProjectionLock(db, "player", lockPublicId, (tx) => executeLocked(tx, true));
  }
  return executeLocked(db, false);
}
