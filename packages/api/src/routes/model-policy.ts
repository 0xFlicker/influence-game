import { Hono } from "hono";
import type { DrizzleDB } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  ModelPolicyError,
  readAdminModelPolicyView,
  resetAdminModelPolicy,
  updateAdminModelPolicy,
  type UpdateModelPolicyInput,
} from "../services/model-policy-settings.js";

export function createModelPolicyRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof ModelPolicyError) {
      return c.json({ error: error.message }, error.status);
    }
    console.error("[model-policy]", error);
    return c.json({ error: "Model policy request failed." }, 500);
  });

  app.use("/api/admin/model-policy", requireAuth(db));
  app.use("/api/admin/model-policy/*", requireAuth(db));
  app.use("/api/admin/model-policy*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.get("/api/admin/model-policy", async (c) => {
    const view = await readAdminModelPolicyView(db, c.get("user").id);
    return c.json(view);
  });

  app.put("/api/admin/model-policy", async (c) => {
    let body: UpdateModelPolicyInput;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected JSON object");
      }
      body = parsed as UpdateModelPolicyInput;
    } catch {
      throw new ModelPolicyError("Request body must be a JSON object.", 400);
    }
    const view = await updateAdminModelPolicy(db, c.get("user").id, body);
    return c.json(view);
  });

  app.post("/api/admin/model-policy/reset", async (c) => {
    let scope: "all" | "chains" | "tiers" = "all";
    const rawBody = await c.req.text();
    if (rawBody.length > 0) {
      // Only a truly empty request body defaults to "all"; any non-empty body (including
      // whitespace or `{}`) must be valid JSON specifying an explicit valid `scope` (F-013).
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new ModelPolicyError("Request body must be valid JSON.", 400);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ModelPolicyError("Request body must be a JSON object.", 400);
      }
      const rec = parsed as Record<string, unknown>;
      const unknownKeys = Object.keys(rec).filter((k) => k !== "scope");
      if (unknownKeys.length > 0) {
        throw new ModelPolicyError(`Unexpected reset field(s): ${unknownKeys.join(", ")}.`, 400);
      }
      if (rec.scope === "all" || rec.scope === "chains" || rec.scope === "tiers") {
        scope = rec.scope;
      } else {
        throw new ModelPolicyError("scope must be all, chains, or tiers.", 400);
      }
    }
    const view = await resetAdminModelPolicy(db, c.get("user").id, scope);
    return c.json(view);
  });

  return app;
}
