import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type DrizzleDB } from "../db/index.js";
import {
  acceptCutout,
  authorizedCutout,
  claimCutout,
  createDirectCutoutUploadTarget,
  cutoutMode,
  CUTOUT_MAX_BYTES,
  finalizeDirectCutoutUpload,
  presignCutoutSourceUrl,
  usesDirectS3CutoutTransfer,
  type DirectCutoutDeclaration,
} from "../services/character-cutouts.js";
import { readPayload } from "../services/payload-storage.js";
import { fireAndForgetAsyncJob } from "../services/cloud-job-dispatcher.js";

function notifyCutoutAccepted(jobId: string) {
  fireAndForgetAsyncJob("character_cutout_dispatch", jobId);
  fireAndForgetAsyncJob("character_reference", jobId, { delaySeconds: 3 });
}

function parseDirectDeclaration(value: unknown): DirectCutoutDeclaration | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (
    typeof r.sha256 !== "string"
    || typeof r.byteLength !== "number"
    || typeof r.width !== "number"
    || typeof r.height !== "number"
    || typeof r.hasForeground !== "boolean"
    || typeof r.hasTransparentBackground !== "boolean"
  ) {
    return null;
  }
  return {
    sha256: r.sha256,
    byteLength: r.byteLength,
    width: r.width,
    height: r.height,
    hasForeground: r.hasForeground,
    hasTransparentBackground: r.hasTransparentBackground,
  };
}

export function createCharacterCutoutRoutes(db: DrizzleDB) {
  const app = new Hono();
  app.use("/api/internal/cutouts/*", async (c, next) => {
    if (cutoutMode() === "disabled") return c.notFound();
    if (!/^Bearer [a-f0-9]{64}$/.test(c.req.header("Authorization") ?? "")) return c.json({ error: "Invalid worker capability" }, 401);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.post("/api/internal/cutouts/:id/claim", bodyLimit({ maxSize: 1024 }), async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    if (!value || typeof value !== "object" || !("recipe" in value) || typeof value.recipe !== "string") return c.json({ error: "Recipe required" }, 400);
    const supportsDirectS3 = "supportsDirectS3" in value && value.supportsDirectS3 === true;
    const job = await claimCutout(db, c.req.param("id"), c.req.header("Authorization")!.slice(7), value.recipe);
    if (!job) return c.json({ claimed: false });
    if (supportsDirectS3 && usesDirectS3CutoutTransfer()) {
      const sourceUrl = await presignCutoutSourceUrl(job.source);
      return c.json({
        claimed: true,
        sourceHash: job.sourceHash,
        directS3: true,
        sourceUrl,
      });
    }
    return c.json({ claimed: true, sourceHash: job.sourceHash });
  });
  app.post("/api/internal/cutouts/:id/upload-target", bodyLimit({ maxSize: 1024 }), async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const declaration = parseDirectDeclaration(value);
    if (!declaration) return c.json({ error: "Invalid upload declaration" }, 400);
    const token = c.req.header("Authorization")!.slice(7);
    try {
      const target = await createDirectCutoutUploadTarget(db, c.req.param("id"), token, declaration);
      if (!target) return c.notFound();
      return c.json(target);
    } catch (error) {
      console.error("[character-cutouts] Upload target rejected", { jobId: c.req.param("id"), error });
      return c.json({ error: "Upload target validation failed" }, 422);
    }
  });
  app.post("/api/internal/cutouts/:id/finalize", bodyLimit({ maxSize: 1024 }), async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const declaration = parseDirectDeclaration(value);
    if (!declaration) return c.json({ error: "Invalid finalize declaration" }, 400);
    const token = c.req.header("Authorization")!.slice(7);
    if (!await authorizedCutout(db, c.req.param("id"), token)) return c.notFound();
    try {
      const accepted = await finalizeDirectCutoutUpload(db, c.req.param("id"), token, declaration);
      if (accepted) notifyCutoutAccepted(c.req.param("id"));
      return c.json({ accepted }, accepted ? 200 : 409);
    } catch (error) {
      console.error("[character-cutouts] Direct S3 finalize rejected", { jobId: c.req.param("id"), error });
      return c.json({ error: "Result validation or durable upload failed" }, 422);
    }
  });
  app.get("/api/internal/cutouts/:id/source", async c => {
    const job = await authorizedCutout(db, c.req.param("id"), c.req.header("Authorization")!.slice(7));
    if (!job) return c.notFound();
    return c.body(new Uint8Array(await readPayload(job.source)), 200, { "Content-Type": "application/octet-stream" });
  });
  app.put("/api/internal/cutouts/:id/result", bodyLimit({ maxSize: CUTOUT_MAX_BYTES }), async c => {
    const token = c.req.header("Authorization")!.slice(7);
    if (!await authorizedCutout(db, c.req.param("id"), token)) return c.notFound();
    try {
      const accepted = await acceptCutout(db, c.req.param("id"), token, Buffer.from(await c.req.arrayBuffer()));
      if (accepted) notifyCutoutAccepted(c.req.param("id"));
      return c.json({ accepted }, accepted ? 200 : 409);
    } catch (error) {
      console.error("[character-cutouts] Result rejected", { jobId: c.req.param("id"), error });
      return c.json({ error: "Result validation or durable upload failed" }, 422);
    }
  });
  return app;
}
