import { objectSchema } from "@influence/engine/competitions/schemas";
import { maxPackageBytes } from "../competitions/portable-package";
import { S3GameAssetStorage } from "../game-asset-storage";
import { payloadHash, S3PayloadObjectStore } from "../payload-storage";
import { PuzzlerError } from "./journal";
import { decodePuzzlerRequest } from "./operations";

const uploadSchema = objectSchema({
  byteLength: { type: "integer", minimum: 22, maximum: maxPackageBytes },
  sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
});

/** Reuse the private staging prefix and its lifecycle rule. Bind uploads to the
 * current operator without accepting a bucket or object key from a client. */
function uploadTarget(actorId: string, value: unknown) {
  const { byteLength, sha256 } = decodePuzzlerRequest<{ byteLength: number; sha256: string }>(uploadSchema, value, "ZIP upload");
  const identity = payloadHash(Buffer.from(JSON.stringify([actorId, byteLength, sha256])));
  return { key: `game-assets-staging/puzzler/v1/${identity}`, byteLength, sha256 };
}

export async function preparePackageUpload(actorId: string, value: unknown) {
  const { key, byteLength, sha256 } = uploadTarget(actorId, value);
  try {
    return await new S3GameAssetStorage().presignStageUpload(key, "application/zip", byteLength, sha256);
  } catch {
    throw new PuzzlerError("Private storage could not prepare the ZIP upload", 503);
  }
}

/** Only verified bytes enter the usual locked ZIP parser and immutable store.
 * Leave staging intact for idempotent retries until bucket lifecycle expiry. */
export async function readPackageUpload(actorId: string, value: unknown) {
  const { key, byteLength, sha256 } = uploadTarget(actorId, value);
  const storage = new S3PayloadObjectStore();
  try {
    const head = await storage.head(key);
    if (head.byteLength !== byteLength || head.sha256 && head.sha256 !== sha256) {
      throw new PuzzlerError("The uploaded ZIP does not match its expected size or checksum", 409);
    }
    const bytes = await storage.get(key);
    if (bytes.byteLength !== byteLength || payloadHash(bytes) !== sha256) {
      throw new PuzzlerError("The uploaded ZIP does not match its expected size or checksum", 409);
    }
    return bytes;
  } catch (error) {
    if (error instanceof PuzzlerError) throw error;
    throw new PuzzlerError("The private ZIP upload could not be verified. Upload the file again.", 503);
  }
}
