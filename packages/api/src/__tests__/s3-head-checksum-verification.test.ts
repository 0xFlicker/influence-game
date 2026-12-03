import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { objectStorageClient } from "../lib/object-storage-config.js";
import {
  S3PayloadObjectStore,
  setPayloadObjectStoreForTests,
  storePayload,
} from "../services/payload-storage.js";
import { testPayloadStore } from "./payload-test-store.js";
import {
  RenderObjectIntegrityError,
  setRenderObjectStorageForTests,
  verifyRenderObject,
} from "../services/render-object-storage.js";

const envKeys = [
  "HOUSE_OBJECT_STORAGE_PROVIDER",
  "HOUSE_OBJECT_STORAGE_REGION",
  "HOUSE_PUBLIC_BUCKET",
  "HOUSE_DATA_BUCKET",
  "HOUSE_EVIDENCE_BUCKET",
  "HOUSE_PUBLIC_BASE_URL",
  "HOUSE_OBJECT_STORAGE_ACCESS_KEY",
  "HOUSE_OBJECT_STORAGE_SECRET_KEY",
  "INFLUENCE_STORAGE_BACKEND",
  "LINODE_OBJ_BUCKET",
  "LINODE_OBJ_ENDPOINT",
];

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, {
    HOUSE_OBJECT_STORAGE_PROVIDER: "aws",
    HOUSE_OBJECT_STORAGE_REGION: "us-west-1",
    HOUSE_PUBLIC_BUCKET: "house-test-public",
    HOUSE_DATA_BUCKET: "house-test-data",
    HOUSE_EVIDENCE_BUCKET: "house-test-evidence",
    HOUSE_PUBLIC_BASE_URL: "https://assets.thehouse.game",
    HOUSE_OBJECT_STORAGE_ACCESS_KEY: "synthetic-access",
    HOUSE_OBJECT_STORAGE_SECRET_KEY: "synthetic-secret",
  });
  setRenderObjectStorageForTests(undefined);
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  setRenderObjectStorageForTests(undefined);
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("Zero-body S3 HEAD checksum verification", () => {
  test("verifyRenderObject validates length and ChecksumSHA256 via HeadObject without downloading object bytes", async () => {
    const body = Buffer.from("rendered-mp4-fixture");
    const sha256Hex = createHash("sha256").update(body).digest("hex");
    const sha256Base64 = Buffer.from(sha256Hex, "hex").toString("base64");
    const client = objectStorageClient("data");
    const send = spyOn(
      client as unknown as { send: (cmd: unknown) => Promise<unknown> },
      "send",
    ).mockImplementation(async (cmd) => {
      if (cmd instanceof GetObjectCommand) {
        throw new Error("GetObjectCommand must not be invoked during AWS HEAD verification");
      }
      expect(cmd).toBeInstanceOf(HeadObjectCommand);
      const input = (cmd as HeadObjectCommand).input;
      expect(input).toMatchObject({
        Bucket: "house-test-data",
        Key: "renders/v1/job-1/video.mp4",
        ChecksumMode: "ENABLED",
      });
      return {
        ContentLength: body.byteLength,
        ChecksumSHA256: sha256Base64,
      };
    });

    try {
      await verifyRenderObject("renders/v1/job-1/video.mp4", {
        byteLength: body.byteLength,
        sha256: sha256Hex,
      });
      expect(send).toHaveBeenCalledTimes(1);

      await expect(
        verifyRenderObject("renders/v1/job-1/video.mp4", {
          byteLength: body.byteLength,
          sha256: "0".repeat(64),
        }),
      ).rejects.toThrow(RenderObjectIntegrityError);
    } finally {
      send.mockRestore();
    }
  });

  test("verifyRenderObject fails closed on AWS if ChecksumSHA256 is absent rather than streaming GetObject", async () => {
    const client = objectStorageClient("data");
    const send = spyOn(
      client as unknown as { send: (cmd: unknown) => Promise<unknown> },
      "send",
    ).mockResolvedValue({ ContentLength: 10 });

    try {
      await expect(
        verifyRenderObject("renders/v1/job-2/video.mp4", {
          byteLength: 10,
          sha256: "a".repeat(64),
        }),
      ).rejects.toThrow(RenderObjectIntegrityError);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
    }
  });

  test("storePayload attaches ChecksumSHA256 on upload and resolves 412 dedup collisions via HeadObject without GetObject", async () => {
    const raw = Buffer.from(JSON.stringify({ hello: "world" }));
    const alternateCompressed = gzipSync(raw, { level: 1 });
    const altSha256Hex = createHash("sha256").update(alternateCompressed).digest("hex");
    const altSha256Base64 = Buffer.from(altSha256Hex, "hex").toString("base64");

    const s3 = new S3Client({ region: "us-west-1" });
    const commands: unknown[] = [];
    const send = spyOn(
      s3 as unknown as { send: (cmd: unknown) => Promise<unknown> },
      "send",
    ).mockImplementation(async (cmd) => {
      commands.push(cmd);
      if (cmd instanceof PutObjectCommand) {
        expect(cmd.input.ChecksumSHA256).toBeDefined();
        throw Object.assign(new Error("PreconditionFailed"), {
          $metadata: { httpStatusCode: 412 },
        });
      }
      if (cmd instanceof HeadObjectCommand) {
        expect(cmd.input.ChecksumMode).toBe("ENABLED");
        return {
          ContentLength: alternateCompressed.byteLength,
          ChecksumSHA256: altSha256Base64,
        };
      }
      throw new Error("GetObjectCommand must not be invoked when HeadObject returns ChecksumSHA256");
    });

    try {
      setPayloadObjectStoreForTests(new S3PayloadObjectStore(s3));
      const ref = await storePayload(raw, "json-gzip");
      expect(ref.storedByteLength).toBe(alternateCompressed.byteLength);
      expect(ref.storedSha256).toBe(altSha256Hex);
      expect(commands).toHaveLength(2);
      expect(commands[0]).toBeInstanceOf(PutObjectCommand);
      expect(commands[1]).toBeInstanceOf(HeadObjectCommand);
    } finally {
      send.mockRestore();
      s3.destroy();
    }
  });
});
