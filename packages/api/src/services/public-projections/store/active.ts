import { localObjectStorageEnabled } from "../../../lib/object-storage-config.js";
import { type PublicProjectionStore, computeProjectionEtag } from "./contract.js";
import { createLocalFsPublicProjectionStore } from "./local.js";
import { createS3PublicProjectionStore } from "./s3.js";

function isS3DataStorageConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.HOUSE_OBJECT_STORAGE_PROVIDER === "aws") {
    return Boolean(
      env.HOUSE_DATA_BUCKET?.trim()
      && env.HOUSE_PUBLIC_BUCKET?.trim()
      && env.HOUSE_EVIDENCE_BUCKET?.trim()
      && env.HOUSE_OBJECT_STORAGE_REGION?.trim(),
    );
  }
  try {
    if (localObjectStorageEnabled()) return true;
  } catch {
    return false;
  }
  return Boolean(
    env.LINODE_PRIVATE_CONTENT_BUCKET?.trim()
    && env.LINODE_PRIVATE_CONTENT_ENDPOINT?.trim()
    && env.LINODE_PRIVATE_CONTENT_ACCESS_KEY?.trim()
    && env.LINODE_PRIVATE_CONTENT_SECRET_KEY?.trim(),
  );
}

const DISABLED_PROJECTION_STORE: PublicProjectionStore = {
  backend: "disabled",
  async get() {
    return null;
  },
  async put(_key, body) {
    return { etag: computeProjectionEtag(body) };
  },
  async delete() {},
  async getBinary() {
    return null;
  },
  async putBinary() {},
  async deleteBinary() {},
  async deletePrefix() {
    return 0;
  },
};

let customStoreForTests: PublicProjectionStore | null = null;

export function setPublicProjectionStoreForTests(store: PublicProjectionStore | null): void {
  customStoreForTests = store;
}

export function activePublicProjectionStore(
  env: NodeJS.ProcessEnv = process.env,
): PublicProjectionStore {
  if (customStoreForTests) return customStoreForTests;
  if (env.HOUSE_PUBLIC_PROJECTIONS_DISABLED === "1") return DISABLED_PROJECTION_STORE;
  if (isS3DataStorageConfigured(env)) return createS3PublicProjectionStore();
  if (env.NODE_ENV === "test") return DISABLED_PROJECTION_STORE;
  if (env.NODE_ENV === "production") return DISABLED_PROJECTION_STORE;
  return createLocalFsPublicProjectionStore();
}
