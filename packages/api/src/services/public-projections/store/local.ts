import { randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile, rename, unlink, rm } from "node:fs/promises";
import path from "node:path";
import {
  type PublicProjectionStore,
  validateProjectionKey,
  computeProjectionEtag,
  inferBinaryContentType,
  validateProjectionPrefix,
} from "./contract.js";

const DEFAULT_LOCAL_PROJECTION_DIR = ".local-data/public-read-projections/v1";

export function createLocalFsPublicProjectionStore(baseDir?: string): PublicProjectionStore {
  const root = path.resolve(
    process.cwd(),
    baseDir ?? process.env.INFLUENCE_LOCAL_PROJECTION_DIR ?? DEFAULT_LOCAL_PROJECTION_DIR,
  );
  const resolveFilePath = (key: string): string => {
    validateProjectionKey(key);
    const target = path.resolve(root, key);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Invalid local projection path: ${key}`);
    }
    return target;
  };

  async function writeAtomically(key: string, value: string | Uint8Array) {
    const filePath = resolveFilePath(key);
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, value);
      await rename(tmpPath, filePath);
    } catch (error) {
      await rm(tmpPath, { force: true });
      throw error;
    }
  }

  return {
    backend: "local",
    async get(key) {
      const filePath = resolveFilePath(key);
      try {
        const body = await readFile(filePath, "utf8");
        return { body, etag: computeProjectionEtag(body) };
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    },
    async put(key, body) {
      await writeAtomically(key, body);
      return { etag: computeProjectionEtag(body) };
    },
    async delete(key) {
      const filePath = resolveFilePath(key);
      try {
        await unlink(filePath);
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
    },
    async getBinary(key) {
      const filePath = resolveFilePath(key);
      try {
        const bytes = new Uint8Array(await readFile(filePath));
        return {
          bytes,
          contentType: inferBinaryContentType(key),
        };
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    },
    async putBinary(key, bytes) {
      await writeAtomically(key, bytes);
    },
    async deleteBinary(key) {
      await this.delete(key);
    },
    async deletePrefix(prefix) {
      validateProjectionPrefix(prefix);
      const dirPath = resolveFilePath(prefix.slice(0, -1));
      await rm(dirPath, { recursive: true, force: true });
      return 1;
    },
  };
}
