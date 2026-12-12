import { Hono } from "hono";
import type { AuthEnv } from "../middleware/auth";
import { requirePuzzlerOperator } from "../middleware/puzzler";
import type { DrizzleDB } from "../db";
import { downloadBuildDraft, listBuildCheckpoints, readBuildDraft, resumeBuild } from "../services/competitions/authoring/build-checkpoints";

export function createPuzzlerCheckpointRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();
  const operator = requirePuzzlerOperator(db);
  const path = "/api/admin/puzzler/builds/:id/checkpoints";
  app.get(path, ...operator, async c =>
    c.json(await listBuildCheckpoints(db, c.get("user").id, c.req.param("id"))));
  app.get(`${path}/:attempt`, ...operator, async c => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await readBuildDraft(db, c.get("user").id, c.req.param("id"), c.req.param("attempt")));
  });
  app.get(`${path}/:attempt/download`, ...operator, async c => {
    const attempt = c.req.param("attempt");
    const bytes = await downloadBuildDraft(db, c.get("user").id, c.req.param("id"), attempt);
    return new Response(new Uint8Array(bytes), { headers: {
      "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="submission-${attempt}.draft.zip"`,
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
    } });
  });
  app.post(`${path}/:attempt/resume`, ...operator, async c =>
    c.json(await resumeBuild(db, c.get("user").id, c.req.param("id"), c.req.param("attempt"),
      await c.req.json().catch(() => null)), 202));
  return app;
}
