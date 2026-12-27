import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ProviderImageAttachments, providerImageUri } from "@influence/engine/provider-images";
import { objectStorageClient } from "../lib/object-storage-config.js";
import { providerImageStorage, PROVIDER_IMAGE_URL_TTL_SECONDS } from "../services/provider-images.js";
import { publishGameProjection } from "../services/public-projections/games/id-index.js";
import { PROJECTION_KEYS } from "../services/public-projections/keys.js";
import { createS3PublicProjectionStore, PUBLIC_PROJECTION_PREFIX } from "../services/public-projections/store/s3.js";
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
  "HOUSE_OBJECT_STORAGE_SESSION_TOKEN",
  "HOUSE_LOCAL_OBJECT_STORAGE",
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

describe("AWS checksummed uploads", () => {
  const game = {
    id: "f1cbf802-e550-493c-a238-7c4c9de803d7", slug: "winter-night",
    gameKind: "influence", status: "completed", hiddenAt: null, config: "{}",
  };
  const index = PUBLIC_PROJECTION_PREFIX + PROJECTION_KEYS.completedGameIdIndex(game.id);
  const entry = PROJECTION_KEYS.completedGameEntry(game.slug);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=", "base64");

  test("publishes JSON after the ID PUT succeeds and uploads binary art with one PUT per object", async () => {
    const receipt = Promise.withResolvers<void>();
    const writes: PutObjectCommand[] = [];
    const store = createS3PublicProjectionStore({
      client: {
        async send(command, options) {
          if (!(command instanceof PutObjectCommand)) throw new Error("Unexpected follow-up request");
          expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
          const { Body, Bucket, ChecksumSHA256, Key } = command.input;
          expect(Bucket).toBe("house-test-data");
          if (!(Body instanceof Uint8Array)) throw new Error("Missing upload bytes");
          expect(ChecksumSHA256).toBe(createHash("sha256").update(Body).digest("base64"));
          writes.push(command);
          if (Key === index) await receipt.promise;
          return {};
        },
      },
    });
    const publish = publishGameProjection(store, game, entry, { title: "Zoë" }, { strictWrite: true });
    expect(writes.map(cmd => cmd.input.Key)).toEqual([index]);
    receipt.resolve();
    expect(await publish).toBe(true);
    await store.putBinary!("art.webp", Uint8Array.of(0, 255, 1), "image/webp");
    expect(writes.map(cmd => [cmd.input.Key, cmd.input.ContentType])).toEqual([
      [index, "application/json"],
      [PUBLIC_PROJECTION_PREFIX + entry, "application/json"],
      [PUBLIC_PROJECTION_PREFIX + "art.webp", "image/webp"],
    ]);
  });

  test("rejects a failed index PUT without publishing by slug or retrying via HEAD", async () => {
    const keys: string[] = [];
    const store = createS3PublicProjectionStore({
      client: {
        async send(command) {
          if (!(command instanceof PutObjectCommand)) throw new Error("Unexpected follow-up request");
          keys.push(String(command.input.Key));
          throw new Error("BadDigest");
        },
      },
    });
    await expect(publishGameProjection(store, game, entry, {}, { strictWrite: true })).rejects.toThrow("BadDigest");
    expect(keys).toEqual([index]);
  });

  test("only the uploading attempt signs a new image without a GET or HEAD", async () => {
    const sha256 = createHash("sha256").update(png).digest("hex");
    const uri = providerImageUri({ sha256, byteLength: png.length, mediaType: "image/png" });
    const client = objectStorageClient("data");
    const commands: string[] = [];
    const send = spyOn(client as unknown as { send(cmd: unknown): Promise<unknown> }, "send")
      .mockImplementation(async cmd => {
        if (cmd instanceof PutObjectCommand) {
          commands.push("PUT");
          expect(cmd.input).toMatchObject({
            ContentType: "image/png", IfNoneMatch: "*", Key: `payloads/v1/binary/${sha256}`,
            ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
          });
          return {};
        }
        if (cmd instanceof HeadObjectCommand) {
          commands.push("HEAD");
          return { ContentType: "image/webp", ContentLength: png.length };
        }
        throw new Error("Unexpected download");
      });
    try {
      setPayloadObjectStoreForTests(new S3PayloadObjectStore(client));
      const images = new ProviderImageAttachments(providerImageStorage);
      const evidence = await images.evidence({ type: "input_image", image_url: `data:image/png;base64,${png.toString("base64")}` });
      expect(evidence).toEqual({ type: "input_image", image_url: uri });
      const wire = await images.request(evidence) as { image_url: string };
      const signed = new URL(wire.image_url);
      expect(signed.pathname).toBe(`/payloads/v1/binary/${sha256}`);
      expect(signed.searchParams.get("X-Amz-Expires")).toBe(String(PROVIDER_IMAGE_URL_TTL_SECONDS));
      expect(await images.evidence(wire)).toEqual(evidence);
      expect(commands).toEqual(["PUT"]);

      const replay = new ProviderImageAttachments(providerImageStorage);
      await expect(replay.request(evidence)).rejects.toThrow("Provider image storage failed");
      expect(commands).toEqual(["PUT", "HEAD"]);
    } finally {
      send.mockRestore();
    }
  });

  test("a 412 collision cannot authorize signing an existing object with a different content type", async () => {
    const client = objectStorageClient("data");
    const send = spyOn(client as unknown as { send(cmd: unknown): Promise<unknown> }, "send")
      .mockImplementation(async cmd => {
        if (cmd instanceof PutObjectCommand) {
          throw Object.assign(new Error("PreconditionFailed"), { $metadata: { httpStatusCode: 412 } });
        }
        if (cmd instanceof HeadObjectCommand) {
          return {
            ContentType: "application/octet-stream",
            ContentLength: png.length,
            ChecksumSHA256: createHash("sha256").update(png).digest("base64"),
          };
        }
        if (cmd instanceof GetObjectCommand) return { Body: { transformToByteArray: async () => png } };
        throw new Error("Unexpected S3 command");
      });
    try {
      setPayloadObjectStoreForTests(new S3PayloadObjectStore(client));
      const upload = await providerImageStorage.store(png, "image/png");
      expect(upload.sign).toBeUndefined();
      await expect(providerImageStorage.sign(upload)).rejects.toThrow("metadata is missing or invalid");
    } finally {
      send.mockRestore();
    }
  });
});

describe("Independent S3 HEAD checksum verification", () => {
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
