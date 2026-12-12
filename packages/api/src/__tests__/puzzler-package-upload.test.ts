import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { unzipSync, zipSync } from "fflate";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { schema } from "../db";
import { createSessionToken } from "../middleware/auth";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library";
import { packAuthorDraft } from "../services/competitions/authoring/author-contract";
import { fixtureDesign, fixtureAudit } from "../services/competitions/authoring/test-fixtures";
import { competitionRepositoryRoot } from "../services/competitions/portable-jobs";
import { maxPackageBytes } from "../services/competitions/portable-package";
import type { PresignedStageUpload } from "../services/game-asset-storage";
import { payloadHash, readPayload } from "../services/payload-storage";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

async function largeZip() {
  const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
  const bytes = await packAuthorDraft(competitionRepositoryRoot, "large-upload",
    { seatCount: 4, backgroundId: defaultCompetitionBackgroundId, brief: "Test ".repeat(900_000), outcome: { kind: "ranking" } },
    fixtureDesign, fixtureAudit, {
      entries, sourceFiles: Object.values(entries).map(path => ({ path, content: "export default {};" })),
    });
  return zipSync(unzipSync(bytes), { level: 0 });
}

test("Puzzler staged imports verify large ZIPs at the private bucket boundary and recheck the operator", async () => {
  const db = await setupTestDB();
  const actor = crypto.randomUUID(), other = crypto.randomUUID();
  await db.insert(schema.users).values([{ id: actor }, { id: other }]);
  await grantTestAuthority(db, actor, ["manage_competitions"]);
  const app = createPuzzlerLibraryRoutes(db);
  const archive = await largeZip();
  const metadata = { byteLength: archive.byteLength, sha256: payloadHash(archive) };
  expect(metadata.byteLength).toBeGreaterThan(4 * 1024 * 1024);
  const checksum = Buffer.from(metadata.sha256, "hex").toString("base64");
  let staged: { path: string; bytes: Uint8Array<ArrayBuffer> } | undefined;
  let invalidHead = false;
  let reads = 0;
  const bucket = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "PUT") {
      if (request.headers.get("x-amz-checksum-sha256") !== checksum) return new Response(null, { status: 400 });
      staged = { path, bytes: new Uint8Array(await request.arrayBuffer()) };
      return new Response(null);
    }
    if (!staged || staged.path !== path) return new Response(null, { status: 404 });
    if (request.method === "HEAD") return new Response(null, { headers: {
      "Content-Length": String(invalidHead ? 1 : staged.bytes.byteLength), "x-amz-checksum-sha256": checksum,
    } });
    reads++;
    return new Response(staged.bytes);
  } });
  const config = {
    JWT_SECRET: "puzzler-staged-test", HOUSE_OBJECT_STORAGE_PROVIDER: "linode", HOUSE_LOCAL_OBJECT_STORAGE: "1",
    LINODE_OBJ_ENDPOINT: bucket.url.origin, LINODE_PRIVATE_CONTENT_ENDPOINT: bucket.url.origin,
    LINODE_OBJ_BUCKET: "fixture-public", LINODE_PRIVATE_CONTENT_BUCKET: "fixture-private",
    LINODE_PRIVATE_CONTENT_ACCESS_KEY: "fixture", LINODE_PRIVATE_CONTENT_SECRET_KEY: "fixture",
  };
  const previous = Object.keys(config).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, config);
    const post = async (user: string, path: string, body: unknown = metadata) => app.request("/api/admin/puzzler/packages/" + path, {
      method: "POST", headers: { Authorization: "Bearer " + await createSessionToken(user), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect((await post(other, "upload")).status).toBe(403);
    expect((await post(actor, "upload", { ...metadata, key: "chosen-by-client" })).status).toBe(400);
    expect((await post(actor, "upload", { ...metadata, sha256: "bad" })).status).toBe(400);
    expect((await post(actor, "upload", { ...metadata, byteLength: maxPackageBytes + 1 })).status).toBe(400);
    const prepared = await post(actor, "upload");
    expect(prepared.status).toBe(200);
    expect(prepared.headers.get("Cache-Control")).toContain("no-store");
    const { uploadUrl, headers } = await prepared.json() as PresignedStageUpload;
    const url = new URL(uploadUrl);
    expect(url.origin).toBe(bucket.url.origin);
    expect(url.pathname).toStartWith("/fixture-private/game-assets-staging/puzzler/v1/");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    const signed = url.searchParams.get("X-Amz-SignedHeaders")!.split(";");
    expect(signed).toContain("content-length");
    expect(signed).toContain("x-amz-checksum-sha256");
    expect(headers["content-type"]).toBe("application/zip");
    expect((await fetch(url, { method: "PUT", headers, body: new Uint8Array(archive) })).ok).toBe(true);
    await grantTestAuthority(db, other, ["manage_competitions"]);
    expect((await post(other, "import-staged")).status).toBe(503);
    invalidHead = true;
    expect((await post(actor, "import-staged")).status).toBe(409);
    expect(reads).toBe(0);
    invalidHead = false;
    staged!.bytes[0] = 0;
    expect((await post(actor, "import-staged")).status).toBe(409);
    expect(await db.select().from(schema.puzzlerPackageJobs)).toHaveLength(0);
    staged!.bytes[0] = archive[0]!;
    expect((await post(actor, "import-staged")).status).toBe(202);
    expect((await post(actor, "import-staged")).status).toBe(202);
    const jobs = await db.select().from(schema.puzzlerPackageJobs);
    expect(jobs).toHaveLength(1);
    expect(payloadHash(await readPayload(jobs[0]!.archive))).toBe(metadata.sha256);
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, actor));
    expect((await post(actor, "import-staged")).status).toBe(403);
    expect(reads).toBe(3);
  } finally {
    await bucket.stop(true);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
