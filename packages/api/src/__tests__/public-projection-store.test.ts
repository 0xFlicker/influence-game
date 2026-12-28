import { describe, expect, test } from "bun:test";
import {
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readCompletedGameEntryMetadataFromStore,
  readPublicNonCompletedGameEntryFromStore,
} from "../services/public-game-projections.js";
import {
  createLocalFsPublicProjectionStore,
  createMemoryPublicProjectionStore,
  createS3PublicProjectionStore,
  PROJECTION_KEYS,
  PUBLIC_PROJECTION_PREFIX,
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
} from "../services/public-read-projections.js";

const bucket = "test-projections";
const prefix = "agents/art-cache/by-id/example/";
const fullPrefix = PUBLIC_PROJECTION_PREFIX + prefix;

describe("public projection writes", () => {
  test("Linode checks the byte length, digest and content type on HEAD without downloading bodies", async () => {
    const body = JSON.stringify({ name: "Zoë" });
    const digest = createHash("sha256").update(body).digest("base64");
    const content = { ContentLength: Buffer.byteLength(body), ContentType: "application/json" };
    const receipts = [
      { ...content, ChecksumSHA256: digest },
      { ...content, Metadata: { sha256: digest } },
      { ...content, ContentLength: body.length, ChecksumSHA256: digest },
      { ...content, ContentType: "text/plain", ChecksumSHA256: digest },
      { ...content, ChecksumSHA256: "wrong", Metadata: { sha256: digest } },
      content,
    ];
    const store = createS3PublicProjectionStore({
      bucket,
      timeoutMs: 1_000,
      client: {
        async send(command, options) {
          expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
          if (command instanceof PutObjectCommand) {
            expect(command.input.ChecksumSHA256).toBe(digest);
            expect(command.input.Metadata?.sha256).toBe(digest);
            return {};
          }
          if (command instanceof HeadObjectCommand) {
            expect(command.input).toEqual({
              Bucket: bucket,
              Key: PUBLIC_PROJECTION_PREFIX + PROJECTION_KEYS.seasonsIndex,
              ChecksumMode: "ENABLED",
            });
            return receipts.shift();
          }
          throw new Error("Unexpected download or delete");
        },
      },
    });
    const put = () => store.put(PROJECTION_KEYS.seasonsIndex, body);
    const provider = process.env.HOUSE_OBJECT_STORAGE_PROVIDER;
    process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "linode";
    try {
      expect(await put()).toEqual(await put());
      for (let index = 0; index < 4; index++) await expect(put()).rejects.toThrow("verification failed");
      expect(receipts).toHaveLength(0);
    } finally {
      if (provider === undefined) delete process.env.HOUSE_OBJECT_STORAGE_PROVIDER;
      else process.env.HOUSE_OBJECT_STORAGE_PROVIDER = provider;
    }
  });

  test("rejects invalid timeouts and cleans local staging files after a failed rename", async () => {
    for (const timeoutMs of [0, -1, Infinity, 0.1, NaN, 2 ** 31]) {
      expect(() => createS3PublicProjectionStore({ timeoutMs })).toThrow(RangeError);
    }
    const root = await mkdtemp(join(tmpdir(), "projection-failed-rename-"));
    try {
      const store = createLocalFsPublicProjectionStore(root);
      await mkdir(join(root, "occupied"));
      await expect(store.put("occupied", "{}")).rejects.toThrow();
      await expect(store.putBinary!("occupied", new Uint8Array(1), "image/png")).rejects.toThrow();
      expect(await readdir(root)).toEqual(["occupied"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("public projection purges", () => {
  test("pages through one prefix, never sending neighboring keys for deletion", async () => {
    const deleted: string[] = [];
    const store = createS3PublicProjectionStore({
      bucket,
      client: {
        async send(command) {
          if (command instanceof ListObjectsV2Command) {
            expect(command.input.Prefix).toBe(fullPrefix);
            if (command.input.ContinuationToken === "page-two") {
              return { Contents: [{ Key: fullPrefix + "b" }], IsTruncated: false };
            }
            return {
              Contents: [{ Key: fullPrefix + "a" }, { Key: fullPrefix.slice(0, -1) + "-neighbor/file" }],
              IsTruncated: true,
              NextContinuationToken: "page-two",
            };
          }
          if (command instanceof DeleteObjectsCommand) {
            for (const item of command.input.Delete!.Objects!) deleted.push(item.Key!);
            return {};
          }
          throw new Error("Unexpected S3 request");
        },
      },
    });
    expect(await store.deletePrefix!(prefix)).toBe(2);
    expect(deleted).toEqual([fullPrefix + "a", fullPrefix + "b"]);
  });

  test("rejects a partial S3 batch response and missing or repeated continuation tokens", async () => {
    for (const mode of ["partial", "missing", "repeated"]) {
      let calls = 0;
      const store = createS3PublicProjectionStore({
        bucket,
        client: {
          async send(command) {
            if (++calls > 3) throw new Error("Unexpected pagination loop");
            if (command instanceof ListObjectsV2Command) {
              return {
                Contents: mode === "partial" ? [{ Key: fullPrefix + "a" }] : [],
                IsTruncated: mode !== "partial",
                NextContinuationToken: mode === "repeated" ? "stuck" : undefined,
              };
            }
            if (command instanceof DeleteObjectsCommand) {
              return { Errors: [{ Code: "AccessDenied", Key: fullPrefix + "a" }] };
            }
            throw new Error("Unexpected S3 request");
          },
        },
      });
      await expect(store.deletePrefix!(prefix)).rejects.toThrow(mode === "partial" ? "Failed to purge" : "pagination");
    }
  });

  for (const kind of ["completed", "idle"] as const) {
    const gameId = "11111111-1111-4111-8111-111111111111";
    const slug = "hidden-game";
    const completed = kind === "completed";
    const index = completed
      ? PROJECTION_KEYS.completedGameIdIndex(gameId)
      : PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId);
    const entry = completed
      ? PROJECTION_KEYS.completedGameEntry(slug)
      : PROJECTION_KEYS.publicNonCompletedGameEntry(slug);
    const view = completed
      ? PROJECTION_KEYS.completedGameView(slug, "detail")
      : PROJECTION_KEYS.publicNonCompletedGameView(slug, "detail");
    const pointer = { schemaVersion: 1, gameId, slug, gameKind: "influence", ...(!completed && { status: "waiting" }) };

    test(`${kind} ID-only revocation retains the pointer until every slug key is purged`, async () => {
      const store = createMemoryPublicProjectionStore();
      const purge = (bestEffort = false) => completed
        ? purgeCompletedGameViewProjections(store, { gameId, bestEffort, includeEntry: true })
        : purgePublicNonCompletedGameProjections(store, { gameId, bestEffort });
      await store.put(index, JSON.stringify(pointer));
      await store.put(entry, "{}");
      await store.put(view, "{}");
      const { get, delete: remove } = store;

      store.get = async () => { throw new Error("read unavailable"); };
      await expect(purge()).rejects.toThrow("read unavailable");
      await purge(true);
      expect(store.keys()).toContain(index);

      store.get = get;
      store.delete = async (key) => {
        if (key === entry) throw new Error("delete unavailable");
        return remove(key);
      };
      await expect(purge()).rejects.toThrow("delete unavailable");
      await purge(true);
      expect(store.keys()).toContain(index);
      expect(store.keys()).toContain(entry);
      expect(store.keys()).not.toContain(view);

      store.delete = remove;
      expect(await purge()).toContain(index);
      expect(store.keys()).toEqual([]);
    });

    test(`${kind} ID-only cleanup cannot follow another game's pointer`, async () => {
      const store = createMemoryPublicProjectionStore();
      const identity = {
        schemaVersion: 1, generatedAt: "2026-12-27T00:00:00Z", id: "another-game", slug,
        gameKind: "influence", status: completed ? "completed" : "waiting",
        visibility: "public", title: "Another game", description: "", coverUrl: null,
      };
      await store.put(index, JSON.stringify({ ...pointer, gameId: identity.id }));
      await store.put(entry, JSON.stringify(identity));
      const read = completed ? readCompletedGameEntryMetadataFromStore : readPublicNonCompletedGameEntryFromStore;
      expect(await read(store, slug)).toMatchObject({ id: identity.id });
      expect(await read(store, gameId)).toBeNull();
      const purge = completed
        ? purgeCompletedGameViewProjections(store, { gameId, includeEntry: true })
        : purgePublicNonCompletedGameProjections(store, { gameId });
      await expect(purge).rejects.toThrow("Invalid game projection pointer");
      expect(store.keys()).toContain(entry);
    });
  }

  test("malformed keys never reach storage", async () => {
    let requests = 0;
    const store = createS3PublicProjectionStore({
      bucket,
      client: { async send() { requests++; return {}; } },
    });
    for (const key of ["", "/absolute", "../private", "a/./b", "a//b", "x\\y", "a\0b"]) {
      await expect(store.get(key)).rejects.toThrow("Invalid public projection");
      await expect(store.deletePrefix!(key + "/")).rejects.toThrow("Invalid public projection");
    }
    await expect(store.deletePrefix!("agents")).rejects.toThrow("Invalid public projection");
    expect(requests).toBe(0);
  });
});
