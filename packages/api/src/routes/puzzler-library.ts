import { createPuzzlerCheckpointRoutes } from "./puzzler-checkpoints";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import type { AuthEnv } from "../middleware/auth";
import { requirePuzzlerOperator } from "../middleware/puzzler";
import type { DrizzleDB } from "../db";
import { PuzzlerError } from "../services/puzzler/journal";
import { decodePuzzlerRequest } from "../services/puzzler/operations";
import { competitionBackgrounds, type CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { objectSchema } from "@influence/engine/competitions/schemas";
import {
  MAX_PRESENTATION_ATTACHMENT_BYTES,
  readMomentSnapshotPng,
  uploadPresentationAttachment,
} from "../services/puzzler/presentation-attachments";
import { listPresentationRevisions, updatePresentation } from "../services/puzzler/revisions";
import { defaultBuilderModels, defaultBuilderReasoning, eligibleBuilderModels } from "../services/competitions/authoring/build-provider";
import { applyBuildControl, readBuildActivity, readBuildImage, readBuildTrace } from "../services/competitions/authoring/build-controls";
import { readCompetitionVersionMedia } from "../services/puzzler/presentation-assets";
import { cancelBuild, createBuild, createPresentationEditBuild, DEFAULT_WORKSPACE_MINUTES, listBuilds, readBuild, readBuildBrief } from "../services/competitions/authoring/build-store";
import { regenerateVersionRooms } from "../services/competitions/authoring/room-generator";
import { maxPackageBytes } from "../services/competitions/portable-package";
import { preparePackageUpload, readPackageUpload } from "../services/puzzler/package-upload";
import { importPortablePackage, listPortablePackageJobs, preparePortablePackageDownload, qualifyPortablePackage, readPortablePackageJob, releasePortablePackage } from "../services/competitions/portable-jobs";

export function createPuzzlerLibraryRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();
  app.route("/", createPuzzlerCheckpointRoutes(db));
  const base = "/api/admin/puzzler";
  const operator = requirePuzzlerOperator(db);
  app.onError((error,c) => {
    if (error instanceof PuzzlerError) return c.json({error:error.message},error.status);
    console.error("[puzzler] library operation failed",error);
    return c.json({error:"The competition library operation could not complete"},503);
  });
  app.get(`${base}/matches/:id/presentation-revisions`, ...operator, async c =>
    c.json(await listPresentationRevisions(db, c.req.param("id"))));
  for (const action of ["publish", "discard"] as const) {
    app.post(`${base}/matches/:id/presentation-revisions/${action}`, ...operator, async c =>
      c.json(await updatePresentation(db, c.get("user").id, c.req.param("id"), action, await c.req.json().catch(() => null))));
  }
  app.get(`${base}/matches/:id/moment-snapshot`, ...operator, async c => {
    const momentId = c.req.query("momentId") ?? "";
    const revision = c.req.query("revision") ?? "original";
    const audience = c.req.query("audience") === "public" ? "public" : "combined";
    const width = c.req.query("width") ? Number(c.req.query("width")) : 1280;
    const height = c.req.query("height") ? Number(c.req.query("height")) : 720;
    if (!momentId) return c.json({ error: "Provide momentId" }, 400);
    const png = await readMomentSnapshotPng(db, c.get("user").id, {
      gameId: c.req.param("id"),
      revision,
      momentId,
      audience,
      width: Number.isFinite(width) ? width : 1280,
      height: Number.isFinite(height) ? height : 720,
    });
    if (!png) return c.body(null, 204);
    return new Response(new Uint8Array(png), {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.post(`${base}/presentation-edits/attachments`, ...operator, bodyLimit({ maxSize: MAX_PRESENTATION_ATTACHMENT_BYTES }), async c => {
    const declaredMime = c.req.header("Content-Type")?.split(";")[0]?.trim();
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await uploadPresentationAttachment(db, c.get("user").id, bytes, declaredMime), 201);
  });
  app.post(`${base}/presentation-edits`, ...operator, async c =>
    c.json(await createPresentationEditBuild(db, c.get("user").id, await c.req.json().catch(() => null)), 202));
  app.get(`${base}/builder-models`, ...operator, async c => {
    const models = await eligibleBuilderModels(db);
    return c.json({
      models,
      defaults: defaultBuilderModels(models),
      defaultReasoning: defaultBuilderReasoning(),
      defaultWorkspaceMinutes: DEFAULT_WORKSPACE_MINUTES,
    });
  });
  app.get(`${base}/builds`, ...operator, async c => c.json(await listBuilds(db, c.get("user").id)));
  app.post(`${base}/builds`, ...operator, async c =>
    c.json(await createBuild(db, c.get("user").id, await c.req.json().catch(() => null)), 202));
  app.get(`${base}/builds/:id`, ...operator, async c => c.json(await readBuild(db, c.get("user").id, c.req.param("id"))));
  app.post(`${base}/builds/:id/cancel`, ...operator, async c => c.json(await cancelBuild(db, c.get("user").id, c.req.param("id"))));
  app.post(`${base}/builds/:id/controls`, ...operator, async c =>
    c.json(await applyBuildControl(db, c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null))));
  app.get(`${base}/builds/:id/activity`, ...operator, async c => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await readBuildActivity(db, c.get("user").id, c.req.param("id")));
  });
  app.get(`${base}/builds/:id/images/:imageId`, ...operator, async c => {
    const { bytes, mimeType } = await readBuildImage(db, c.get("user").id, c.req.param("id"), c.req.param("imageId"));
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.get(`${base}/versions/:digest/rooms/:assetId`, ...operator, async c => {
    const media = await readCompetitionVersionMedia(db, c.req.param("digest"), c.req.param("assetId"));
    if (!media) return c.json({ error: "Room asset not found" }, 404);
    return new Response(new Uint8Array(media.bytes), {
      headers: {
        "Content-Type": media.mimeType,
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.get(`${base}/builds/:id/trace`, ...operator, async c => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await readBuildTrace(db, c.get("user").id, c.req.param("id")));
  });
  app.get(`${base}/builds/:id/stream`, ...operator, async c => {
    const userId = c.get("user").id;
    const buildId = c.req.param("id");
    // Verify access & existence before opening the SSE stream.
    const initialBuild = await readBuild(db, userId, buildId);
    const initialActivity = await readBuildActivity(db, userId, buildId);
    c.header("Cache-Control", "private, no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async stream => {
      const terminal = new Set(["review_ready", "cancelled"]);
      let closed = false;
      stream.onAbort(() => { closed = true; });
      let lastKey = `${initialBuild.stage}|${initialBuild.live?.updatedAt ?? ""}|${initialActivity.updatedAt}|${initialBuild.estimatedCostUsd}`;
      await stream.writeSSE({
        event: "snapshot",
        data: JSON.stringify({ build: initialBuild, activity: initialActivity }),
      });
      if (terminal.has(initialBuild.stage)) return;
      let ticks = 0;
      const startedAt = Date.now();
      while (!closed && !c.req.raw.signal.aborted && Date.now() - startedAt < 25 * 60_000) {
        await stream.sleep(2000);
        if (closed || c.req.raw.signal.aborted) break;
        ticks++;
        try {
          const [build, activity] = await Promise.all([
            readBuild(db, userId, buildId),
            readBuildActivity(db, userId, buildId),
          ]);
          const nextKey = `${build.stage}|${build.live?.updatedAt ?? ""}|${activity.updatedAt}|${build.estimatedCostUsd}`;
          if (nextKey !== lastKey) {
            lastKey = nextKey;
            await stream.writeSSE({
              event: "update",
              data: JSON.stringify({ build, activity }),
            });
          } else if (ticks % 7 === 0) {
            await stream.writeSSE({ event: "heartbeat", data: JSON.stringify({ at: new Date().toISOString() }) });
          }
          if (terminal.has(build.stage)) break;
        } catch {
          break;
        }
      }
    });
  });
  app.get(`${base}/versions/:digest/brief`, ...operator, async c => c.json(await readBuildBrief(db, c.req.param("digest"))));
  app.post(`${base}/versions/:digest/regenerate-rooms`, ...operator, async c => {
    const raw = await c.req.json().catch(() => ({}));
    const body = decodePuzzlerRequest<{ backgroundId?: CompetitionBackgroundId }>(
      objectSchema({ backgroundId: { enum: competitionBackgrounds.map(room => room.id) } }, ["backgroundId"]),
      raw ?? {},
      "room regeneration",
    );
    return c.json(await regenerateVersionRooms(db, c.get("user").id, c.req.param("digest"), { backgroundId: body.backgroundId }));
  });
  app.post(`${base}/packages/import`,...operator,bodyLimit({maxSize:maxPackageBytes}),async c=>{
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/zip") return c.json({error:"Upload the package as application/zip"},415);
    return c.json(await importPortablePackage(db,c.get("user").id,new Uint8Array(await c.req.arrayBuffer())),202);
  });
  app.post(`${base}/packages/upload`, ...operator, bodyLimit({ maxSize: 2048 }), async c => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await preparePackageUpload(c.get("user").id, await c.req.json().catch(() => null)));
  });
  app.post(`${base}/packages/import-staged`, ...operator, bodyLimit({ maxSize: 2048 }), async c => {
    const actorId = c.get("user").id;
    const bytes = await readPackageUpload(actorId, await c.req.json().catch(() => null));
    return c.json(await importPortablePackage(db, actorId, bytes), 202);
  });
  app.get(`${base}/package-jobs`,...operator,async c=>c.json(await listPortablePackageJobs(db,c.req.query("versionDigest"))));
  app.get(`${base}/package-jobs/:id`,...operator,async c=>c.json(await readPortablePackageJob(db,c.req.param("id"))));
  app.get(`${base}/versions/:digest/export`, ...operator, async c => {
    const wantsUrl = c.req.query("delivery") === "url"
      || Boolean(c.req.header("Accept")?.includes("application/json"));
    const prepared = await preparePortablePackageDownload(db, c.req.param("digest"), { preferUrl: wantsUrl });
    if (prepared.kind === "url") {
      c.header("Cache-Control", "private, no-store");
      if (wantsUrl) {
        return c.json({
          downloadUrl: prepared.downloadUrl,
          filename: prepared.filename,
          byteLength: prepared.byteLength,
          expiresInSeconds: prepared.expiresInSeconds,
        });
      }
      return c.redirect(prepared.downloadUrl, 307);
    }
    return new Response(new Uint8Array(prepared.bytes), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${prepared.filename}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  });
  app.post(`${base}/versions/:digest/qualify`,...operator,async c=>c.json(await qualifyPortablePackage(db,c.get("user").id,c.req.param("digest"),c.req.query("installJobId")),202));
  app.post(`${base}/versions/:digest/release`,...operator,async c=>{
    const body = decodePuzzlerRequest<{gameId:string}>(objectSchema({gameId:{type:"string",minLength:1,maxLength:120}}),await c.req.json().catch(()=>null),"release");
    return c.json(await releasePortablePackage(db,c.get("user").id,c.req.param("digest"),body.gameId));
  });
  return app;
}
