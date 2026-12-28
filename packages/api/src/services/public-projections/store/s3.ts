import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { objectStorageBucket, objectStorageClient, objectStorageProvider } from "../../../lib/object-storage-config.js";
import {
  computeProjectionEtag,
  inferBinaryContentType,
  type PublicProjectionStore,
  validateProjectionKey,
  validateProjectionPrefix,
} from "./contract.js";

export const PUBLIC_PROJECTION_PREFIX = "public-read-projections/v1/";

export interface S3ProjectionOptions {
  client?: { send(command: unknown, options?: { abortSignal: AbortSignal }): Promise<unknown> };
  bucket?: string;
  /** Per S3 command, including metadata checks and each page of a prefix purge. */
  timeoutMs?: number;
}

function isMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("name" in error && error.name === "NoSuchKey") return true;
  const metadata = "$metadata" in error && error.$metadata;
  return !!metadata && typeof metadata === "object"
    && "httpStatusCode" in metadata && metadata.httpStatusCode === 404;
}

export function createS3PublicProjectionStore(options: S3ProjectionOptions = {}): PublicProjectionStore {
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Projection S3 timeout must be a positive 32-bit integer in milliseconds");
  }
  const request = () => ({ abortSignal: AbortSignal.timeout(timeoutMs) });
  const bucket = () => options.bucket ?? objectStorageBucket("data");
  // Keep the test adapter at the boundary. Production always uses the shared data client.
  const client = (): Pick<S3Client, "send"> =>
    (options.client as Pick<S3Client, "send"> | undefined) ?? objectStorageClient("data");
  const object = (key: string) => {
    validateProjectionKey(key);
    return { Bucket: bucket(), Key: PUBLIC_PROJECTION_PREFIX + key };
  };

  async function getObject(key: string) {
    const target = object(key);
    try {
      return await client().send(new GetObjectCommand(target), request());
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async function putObject(key: string, body: Buffer, contentType: string) {
    const target = object(key);
    const s3 = client();
    const aws = objectStorageProvider() === "aws_s3";
    const checksum = createHash("sha256").update(body).digest("base64");
    await s3.send(new PutObjectCommand({
      ...target,
      Body: body,
      ContentType: contentType,
      ChecksumSHA256: checksum,
      // Other S3-compatible stores can omit native checksums on HEAD.
      ...(!aws && { Metadata: { sha256: checksum } }),
    }), request());
    // AWS verifies the supplied checksum before acknowledging the PUT.
    if (aws) return;

    const head = await s3.send(new HeadObjectCommand({
      ...target,
      ChecksumMode: "ENABLED",
    }), request());
    if (
      head.ContentLength !== body.byteLength
      || head.ContentType !== contentType
      || (head.ChecksumSHA256 ?? head.Metadata?.sha256) !== checksum
    ) {
      // Another writer can own this key by now. Never delete it unconditionally.
      throw new Error(`Public projection upload verification failed for ${key}`);
    }
  }

  async function deleteObject(key: string) {
    const target = object(key);
    try {
      await client().send(new DeleteObjectCommand(target), request());
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  return {
    backend: "s3",
    async get(key) {
      const obj = await getObject(key);
      if (!obj?.Body) return null;
      const body = await obj.Body.transformToString("utf-8");
      return { body, etag: computeProjectionEtag(body) };
    },
    async put(key, body) {
      await putObject(key, Buffer.from(body, "utf8"), "application/json");
      return { etag: computeProjectionEtag(body) };
    },
    delete: deleteObject,
    async getBinary(key) {
      const obj = await getObject(key);
      if (!obj?.Body) return null;
      return {
        bytes: await obj.Body.transformToByteArray(),
        contentType: obj.ContentType ?? inferBinaryContentType(key),
        ...(obj.ETag ? { etag: obj.ETag } : {}),
      };
    },
    async putBinary(key, bytes, contentType) {
      await putObject(key, Buffer.from(bytes), contentType);
    },
    deleteBinary: deleteObject,
    async deletePrefix(prefix) {
      validateProjectionPrefix(prefix);
      const Bucket = bucket();
      const Prefix = PUBLIC_PROJECTION_PREFIX + prefix;
      const s3 = client();
      let deleted = 0;
      const tokens = new Set<string>();
      let continuationToken: string | undefined;
      do {
        const page = await s3.send(new ListObjectsV2Command({
          Bucket,
          Prefix,
          ContinuationToken: continuationToken,
        }), request());
        const keys = (page.Contents ?? []).map(({ Key }) => Key)
          .filter((key): key is string => typeof key === "string" && key.startsWith(Prefix));
        if (keys.length) {
          const result = await s3.send(new DeleteObjectsCommand({
            Bucket,
            Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
          }), request());
          // S3 can acknowledge the batch while individual deletions failed.
          if (result.Errors?.length) {
            throw new Error(`Failed to purge ${result.Errors.length} public projection object(s) under ${prefix}`);
          }
          deleted += keys.length;
        }
        if (!page.IsTruncated) break;
        continuationToken = page.NextContinuationToken;
        if (!continuationToken || tokens.has(continuationToken)) {
          throw new Error(`Invalid S3 pagination during public projection purge under ${prefix}`);
        }
        tokens.add(continuationToken);
      } while (continuationToken);
      return deleted;
    },
  };
}
