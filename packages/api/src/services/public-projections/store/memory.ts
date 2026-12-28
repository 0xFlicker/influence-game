import {
  type PublicProjectionStore,
  type StoredPublicProjection,
  type StoredPublicBinary,
  validateProjectionKey,
  computeProjectionEtag,
  validateProjectionPrefix,
} from "./contract.js";

export interface MemoryPublicProjectionStore extends PublicProjectionStore {
  readonly backend: "memory";
  keys(): string[];
  binaryKeys(): string[];
  clear(): void;
  size(): number;
}

export function createMemoryPublicProjectionStore(): MemoryPublicProjectionStore {
  const map = new Map<string, StoredPublicProjection>();
  const binaryMap = new Map<string, StoredPublicBinary>();
  return {
    backend: "memory",
    async get(key) {
      validateProjectionKey(key);
      return map.get(key) ?? null;
    },
    async put(key, body) {
      validateProjectionKey(key);
      const etag = computeProjectionEtag(body);
      map.set(key, { body, etag });
      return { etag };
    },
    async delete(key) {
      validateProjectionKey(key);
      map.delete(key);
    },
    async getBinary(key) {
      validateProjectionKey(key);
      const entry = binaryMap.get(key);
      return entry ? { ...entry, bytes: new Uint8Array(entry.bytes) } : null;
    },
    async putBinary(key, bytes, contentType) {
      validateProjectionKey(key);
      binaryMap.set(key, { bytes: new Uint8Array(bytes), contentType });
    },
    async deleteBinary(key) {
      validateProjectionKey(key);
      binaryMap.delete(key);
    },
    async deletePrefix(prefix) {
      validateProjectionPrefix(prefix);
      let deleted = 0;
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) {
          map.delete(key);
          deleted++;
        }
      }
      for (const key of [...binaryMap.keys()]) {
        if (key.startsWith(prefix)) {
          binaryMap.delete(key);
          deleted++;
        }
      }
      return deleted;
    },
    keys() {
      return [...map.keys()].sort();
    },
    binaryKeys() {
      return [...binaryMap.keys()].sort();
    },
    clear() {
      map.clear();
      binaryMap.clear();
    },
    size() {
      return map.size;
    },
  };
}
