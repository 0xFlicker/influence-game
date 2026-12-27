import type { DrizzleDB } from "../../db/index.js";
import {
  type PublicAgentArtworkKind,
  type PublicAgentArtworkWidth,
  agentArtworkCacheKey,
} from "../public-agent-artwork.js";
import {
  readPublicAgentImagePointerFromStore,
  type StoredPayloadPointerDoc,
  writePublicAgentImagePointerToStore,
  deletePublicAgentImagePointerFromStore,
  readVoiceSamplePointerFromStore,
  writeVoiceSamplePointerToStore,
} from "./asset-pointers.js";
import type { ReadProjectionOptions } from "./contracts.js";
import { tryReadPublicAgentArtworkSource, backfillPublicAgentArtworkSource } from "./profiles/agents.js";
import { purgeArtworkCacheBestEffort } from "./profiles/cleanup.js";
import type { PublicAgentArtworkSourceSnapshot } from "./profiles/contracts.js";
import { activePublicProjectionStore } from "./store/active.js";
import type { StoredPublicBinary } from "./store/contract.js";

export async function readPublicAgentImagePointer(
  hash: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicAgentImagePointerFromStore(store, hash);
}

export async function writePublicAgentImagePointer(
  hash: string,
  payload: StoredPayloadPointerDoc["payload"],
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return writePublicAgentImagePointerToStore(store, hash, payload, options.now?.() ?? new Date());
}

export async function deletePublicAgentImagePointer(
  hash: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return deletePublicAgentImagePointerFromStore(store, hash);
}

export async function readVoiceSamplePointer(
  version: string,
  voice: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readVoiceSamplePointerFromStore(store, version, voice);
}

export async function writeVoiceSamplePointer(
  version: string,
  voice: string,
  payload: StoredPayloadPointerDoc["payload"],
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return writeVoiceSamplePointerToStore(store, version, voice, payload, options.now?.() ?? new Date());
}

export async function readPublicAgentArtworkSourceFromStore(
  agentId: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return tryReadPublicAgentArtworkSource(agentId, store);
}

export async function backfillPublicAgentArtworkSourceInStore(
  db: DrizzleDB,
  agentId: string,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return backfillPublicAgentArtworkSource(db, store, agentId, options.now?.() ?? new Date());
}

export async function readPublicAgentArtworkDerivativeFromStore(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<StoredPublicBinary | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !store.getBinary) return null;
  const key = agentArtworkCacheKey(agentId, version, kind, width);
  try {
    return await store.getBinary(key);
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache read failed; falling back to render", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * True means a write was attempted, including an ambiguous failure after upload.
 * The caller must recheck visibility and remove the derivative if its source changed.
 */
export async function writePublicAgentArtworkDerivativeInStore(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
  bytes: Uint8Array,
  contentType: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !store.putBinary) return false;
  const key = agentArtworkCacheKey(agentId, version, kind, width);
  try {
    await store.putBinary(key, bytes, contentType);
    return true;
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache write failed; continuing with response", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function deletePublicAgentArtworkDerivativeInStore(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return;
  const key = agentArtworkCacheKey(agentId, version, kind, width);
  try {
    if (store.deleteBinary) {
      await store.deleteBinary(key);
    } else {
      await store.delete(key);
    }
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache cleanup failed", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function purgePublicAgentArtworkCacheInStore(
  agentId: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<number> {
  const store = options.store ?? activePublicProjectionStore();
  return purgeArtworkCacheBestEffort(store, agentId);
}
