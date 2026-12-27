import { isPublicPrivatePayloadPointer } from "../public-agent-artwork.js";
import { GAME_PROJECTION_KEYS } from "./keys.js";
import type { PublicProjectionStore } from "./store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

// ---------------------------------------------------------------------------
// Immutable / Public Media Source Pointers (Agent Images, Voice Samples)
// ---------------------------------------------------------------------------

export interface StoredPayloadPointerDoc {
  schemaVersion: 1;
  generatedAt: string;
  payload: {
    storage: "private-payload-v1";
    key: string;
    codec: "binary" | "json-gzip" | "text-gzip";
    sha256: string;
    byteLength: number;
    storedSha256: string;
    storedByteLength: number;
  };
}

function isStoredPayloadPointerDoc(value: unknown): value is StoredPayloadPointerDoc {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1 && isPublicPrivatePayloadPointer(r.payload);
}

const VALID_ASSET_HASH_RE = /^[a-f0-9]{64}$/i;

const VALID_VOICE_SEGMENT_RE = /^[a-z0-9._-]{1,64}$/i;

export async function readPublicAgentImagePointerFromStore(
  store: PublicProjectionStore,
  hash: string,
): Promise<StoredPayloadPointerDoc["payload"] | null> {
  if (store.backend === "disabled" || !VALID_ASSET_HASH_RE.test(hash)) return null;
  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.publicAgentImageByHash(hash),
    isStoredPayloadPointerDoc,
  );
  return cached?.payload ?? null;
}

export async function writePublicAgentImagePointerToStore(
  store: PublicProjectionStore,
  hash: string,
  payload: StoredPayloadPointerDoc["payload"],
  now = new Date(),
): Promise<void> {
  if (store.backend === "disabled" || !VALID_ASSET_HASH_RE.test(hash)) return;
  await tryStorePutJson(store, GAME_PROJECTION_KEYS.publicAgentImageByHash(hash), {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    payload,
  } satisfies StoredPayloadPointerDoc);
}

export async function deletePublicAgentImagePointerFromStore(
  store: PublicProjectionStore,
  hash: string,
): Promise<void> {
  if (store.backend === "disabled" || !VALID_ASSET_HASH_RE.test(hash)) return;
  await store.delete(GAME_PROJECTION_KEYS.publicAgentImageByHash(hash));
}

export async function readVoiceSamplePointerFromStore(
  store: PublicProjectionStore,
  version: string,
  voice: string,
): Promise<StoredPayloadPointerDoc["payload"] | null> {
  if (
    store.backend === "disabled"
    || !VALID_VOICE_SEGMENT_RE.test(version)
    || !VALID_VOICE_SEGMENT_RE.test(voice)
  ) {
    return null;
  }
  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.voiceSample(version, voice),
    isStoredPayloadPointerDoc,
  );
  return cached?.payload ?? null;
}

export async function writeVoiceSamplePointerToStore(
  store: PublicProjectionStore,
  version: string,
  voice: string,
  payload: StoredPayloadPointerDoc["payload"],
  now = new Date(),
): Promise<void> {
  if (
    store.backend === "disabled"
    || !VALID_VOICE_SEGMENT_RE.test(version)
    || !VALID_VOICE_SEGMENT_RE.test(voice)
  ) {
    return;
  }
  await tryStorePutJson(store, GAME_PROJECTION_KEYS.voiceSample(version, voice), {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    payload,
  } satisfies StoredPayloadPointerDoc);
}
