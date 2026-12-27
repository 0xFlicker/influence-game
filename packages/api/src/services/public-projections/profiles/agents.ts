import type { ParticipationFilter } from "@influence/engine/house-participation";
import type { DrizzleDB } from "../../../db/index.js";
import { publicAgentAwards } from "../../awards.js";
import {
  type PublicAgentProfileEnvelope,
  isValidPublicAgentId,
  PUBLIC_AGENT_NOT_FOUND,
  readPublicAgentIdentity,
} from "../../public-agent-profile.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "../contracts.js";
import { PROFILE_PROJECTION_KEYS } from "../keys.js";
import { withProfileProjectionLock } from "../locks.js";
import { computeProjectionEtag, type PublicProjectionStore } from "../store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import {
  buildPublicAgentProfileSnapshotInternal,
  buildPublicAgentArtworkSourceWithPointers,
  warmPublicAgentImagePointers,
  buildPublicAgentArtworkSourceSnapshot,
} from "./builders.js";
import { deleteStoreKeyBestEffort, purgeArtworkCacheBestEffort } from "./cleanup.js";
import type {
  PublicAgentProfileSnapshot,
  PublicAgentCardEnvelope,
  PublicAgentArtworkSourceSnapshot,
} from "./contracts.js";
import { isPublicAgentProfileSnapshot, isPublicAgentArtworkSourceSnapshot } from "./validation.js";

// ---------------------------------------------------------------------------
// Read-through helpers (0 DB queries on hit; deferred wake + backfill on miss)
// ---------------------------------------------------------------------------

function projectAgentEnvelope(
  snapshot: PublicAgentProfileSnapshot,
  gameKind: ParticipationFilter,
): PublicAgentProfileEnvelope {
  return {
    schemaVersion: 1,
    status: "found",
    profile: {
      ...snapshot.profile,
      recentResults: snapshot.recentResultsByGameKind[gameKind],
    },
  };
}

export async function readPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  gameKind: ParticipationFilter = "all",
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicAgentProfileEnvelope>> {
  const { store } = options;
  if (!isValidPublicAgentId(agentId)) {
    return jsonProjection(PUBLIC_AGENT_NOT_FOUND, { source: "miss", dbState: "bypassed", cacheablePublic: false });
  }

  const key = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const cached = await tryStoreGetJson(store, key, isPublicAgentProfileSnapshot);
  if (cached) {
    const envelope = projectAgentEnvelope(cached, gameKind);
    return jsonProjection(envelope, { source: "hit", dbState: "bypassed", cacheablePublic: false });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = store.backend === "disabled"
    ? await buildPublicAgentProfileSnapshotInternal(db, agentId, now, false)
    : await withProfileProjectionLock(db, "agent", agentId, async (tx) => {
        const snapshot = await buildPublicAgentProfileSnapshotInternal(tx, agentId, now, true);
        if (!snapshot) {
          await Promise.all([
            deleteStoreKeyBestEffort(store, key),
            deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId)),
          ]);
          await purgeArtworkCacheBestEffort(store, agentId);
          return null;
        }
        const artworkBuilt = await buildPublicAgentArtworkSourceWithPointers(tx, agentId, now);
        const artwork = artworkBuilt?.snapshot ?? null;
        await Promise.all([
          tryStorePutJson(store, key, snapshot),
          artwork
            ? tryStorePutJson(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId), artwork)
            : deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId)),
          artworkBuilt
            ? warmPublicAgentImagePointers(store, artworkBuilt.publicImagePointers, now)
            : Promise.resolve(),
        ]);
        if (!artwork) await purgeArtworkCacheBestEffort(store, agentId);
        return snapshot;
      });

  if (!built) {
    return jsonProjection(PUBLIC_AGENT_NOT_FOUND, { source: "miss", dbState, cacheablePublic: false });
  }

  const envelope = projectAgentEnvelope(built, gameKind);
  return jsonProjection(envelope, { source: "miss", dbState, cacheablePublic: false });
}

export async function readPublicAgentCardSnapshot(
  db: DrizzleDB,
  agentId: string,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicAgentCardEnvelope | null>> {
  const { store } = options;
  if (!isValidPublicAgentId(agentId)) {
    return {
      data: null,
      body: "",
      etag: computeProjectionEtag(""),
      source: "miss",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const key = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const cached = await tryStoreGetJson(store, key, isPublicAgentProfileSnapshot);
  if (cached) {
    const card: PublicAgentCardEnvelope = {
      schemaVersion: 1,
      status: "found",
      profile: {
        name: cached.profile.name,
        avatarUrl: cached.profile.avatarUrl,
        profileHref: cached.profile.profileHref,
        awards: cached.profile.awards,
      },
    };
    return jsonProjection(card, { source: "hit", dbState: "bypassed", cacheablePublic: false });
  }

  if (store.backend !== "disabled") {
    const full = await readPublicAgentProfileSnapshot(db, agentId, "all", options);
    if (full.data.status !== "found") {
      return {
        data: null,
        body: "",
        etag: computeProjectionEtag(""),
        source: full.source,
        dbState: full.dbState,
        cacheablePublic: false,
      };
    }
    const card: PublicAgentCardEnvelope = {
      schemaVersion: 1,
      status: "found",
      profile: {
        name: full.data.profile.name,
        avatarUrl: full.data.profile.avatarUrl,
        profileHref: full.data.profile.profileHref,
        awards: full.data.profile.awards,
      },
    };
    return jsonProjection(card, { source: full.source, dbState: full.dbState, cacheablePublic: false });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const row = await readPublicAgentIdentity(db, agentId);
  if (!row) {
    return {
      data: null,
      body: "",
      etag: computeProjectionEtag(""),
      source: "miss",
      dbState,
      cacheablePublic: false,
    };
  }
  const card: PublicAgentCardEnvelope = {
    schemaVersion: 1,
    status: "found",
    profile: {
      name: row.name,
      avatarUrl: row.avatarUrl,
      profileHref: `/agents/${encodeURIComponent(agentId)}`,
      awards: await publicAgentAwards(db, agentId),
    },
  };
  return jsonProjection(card, { source: "miss", dbState, cacheablePublic: false });
}

export async function tryReadPublicAgentArtworkSource(
  agentId: string,
  store: PublicProjectionStore,
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  return tryStoreGetJson(
    store,
    PROFILE_PROJECTION_KEYS.agentArtworkById(agentId),
    isPublicAgentArtworkSourceSnapshot,
  );
}

export async function backfillPublicAgentArtworkSource(
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  if (store.backend === "disabled") {
    return buildPublicAgentArtworkSourceSnapshot(db, agentId, now);
  }
  const artKey = PROFILE_PROJECTION_KEYS.agentArtworkById(agentId);
  return withProfileProjectionLock(db, "agent", agentId, async (tx) => {
    const artworkBuilt = await buildPublicAgentArtworkSourceWithPointers(tx, agentId, now);
    if (!artworkBuilt) {
      await deleteStoreKeyBestEffort(store, artKey);
      await purgeArtworkCacheBestEffort(store, agentId);
      return null;
    }
    await Promise.all([
      tryStorePutJson(store, artKey, artworkBuilt.snapshot),
      warmPublicAgentImagePointers(store, artworkBuilt.publicImagePointers, now),
    ]);
    return artworkBuilt.snapshot;
  });
}
