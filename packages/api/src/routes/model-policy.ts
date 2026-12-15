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
    try {
      const parsed = (await c.req.json()) as Record<string, unknown> | null;
      if (parsed && typeof parsed.scope === "string") {
        if (parsed.scope === "all" || parsed.scope === "chains" || parsed.scope === "tiers") {
          scope = parsed.scope;
        } else {
          throw new ModelPolicyError("scope must be all, chains, or tiers.", 400);
        }
      }
    } catch (error) {
      if (error instanceof ModelPolicyError) throw error;
      // Empty body defaults to "all".
    }
    const view = await resetAdminModelPolicy(db, c.get("user").id, scope);
    return c.json(view);
  });

  return app;
}
