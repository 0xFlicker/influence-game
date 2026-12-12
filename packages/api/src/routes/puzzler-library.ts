import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "../middleware/auth";
import { requirePuzzlerOperator } from "../middleware/puzzler";
import type { DrizzleDB } from "../db";
import { PuzzlerError } from "../services/puzzler/journal";
import { decodePuzzlerRequest } from "../services/puzzler/operations";
import { objectSchema } from "@influence/engine/competitions/schemas";
import { cancelBuild, createBuild, listBuilds, readBuild, readBuildBrief } from "../services/competitions/authoring/build-store";
import { maxPackageBytes } from "../services/competitions/portable-package";
import { downloadPortablePackage, importPortablePackage, listPortablePackageJobs, qualifyPortablePackage, readPortablePackageJob, releasePortablePackage } from "../services/competitions/portable-jobs";

export function createPuzzlerLibraryRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();
  const base = "/api/admin/puzzler";
  const operator = requirePuzzlerOperator(db);
  app.onError((error,c) => {
    if (error instanceof PuzzlerError) return c.json({error:error.message},error.status);
    console.error("[puzzler] library operation failed",error);
    return c.json({error:"The competition library operation could not complete"},503);
  });
  app.get(`${base}/builds`, ...operator, async c => c.json(await listBuilds(db, c.get("user").id)));
  app.post(`${base}/builds`, ...operator, async c =>
    c.json(await createBuild(db, c.get("user").id, await c.req.json().catch(() => null)), 202));
  app.get(`${base}/builds/:id`, ...operator, async c => c.json(await readBuild(db, c.get("user").id, c.req.param("id"))));
  app.post(`${base}/builds/:id/cancel`, ...operator, async c => c.json(await cancelBuild(db, c.get("user").id, c.req.param("id"))));
  app.get(`${base}/versions/:digest/brief`, ...operator, async c => c.json(await readBuildBrief(db, c.req.param("digest"))));
  app.post(`${base}/packages/import`,...operator,bodyLimit({maxSize:maxPackageBytes}),async c=>{
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/zip") return c.json({error:"Upload the package as application/zip"},415);
    return c.json(await importPortablePackage(db,c.get("user").id,new Uint8Array(await c.req.arrayBuffer())),202);
  });
  app.get(`${base}/package-jobs`,...operator,async c=>c.json(await listPortablePackageJobs(db,c.req.query("versionDigest"))));
  app.get(`${base}/package-jobs/:id`,...operator,async c=>c.json(await readPortablePackageJob(db,c.req.param("id"))));
  app.get(`${base}/versions/:digest/export`,...operator,async c=>{
    const {bytes,slug} = await downloadPortablePackage(db,c.req.param("digest"));
    return new Response(new Uint8Array(bytes),{headers:{"Content-Type":"application/zip","Content-Disposition":`attachment; filename="${slug}.puzzler.zip"`,"X-Content-Type-Options":"nosniff","Cache-Control":"private, no-store"}});
  });
  app.post(`${base}/versions/:digest/qualify`,...operator,async c=>c.json(await qualifyPortablePackage(db,c.get("user").id,c.req.param("digest"),c.req.query("installJobId")),202));
  app.post(`${base}/versions/:digest/release`,...operator,async c=>{
    const body = decodePuzzlerRequest<{gameId:string}>(objectSchema({gameId:{type:"string",minLength:1,maxLength:120}}),await c.req.json().catch(()=>null),"release");
    return c.json(await releasePortablePackage(db,c.get("user").id,c.req.param("digest"),body.gameId));
  });
  return app;
}
