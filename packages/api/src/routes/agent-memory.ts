import { Hono } from "hono";
import type { AgentMemoryGameKind } from "@influence/engine/agent-memory-contract";
import type { DrizzleDB } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  AgentMemoryError,
  clearAgentMemoryNotebook,
  forgetAgentMemoryOpponent,
  readAgentMemoryNotebook,
  requestManualAgentMemoryCompaction,
  setAgentMemoryEnabled,
  updateAgentMemoryPlaybook,
} from "../services/agent-memory.js";

function parseGameKind(raw: unknown): AgentMemoryGameKind | null {
  if (raw === "influence" || raw === "werewolf") return raw;
  return null;
}

export function createAgentMemoryRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof AgentMemoryError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    console.error("[agent-memory]", error);
    return c.json({ error: "Agent memory request failed." }, 500);
  });

  app.use("/api/agent-profiles/:id/memory", requireAuth(db));
  app.use("/api/agent-profiles/:id/memory/*", requireAuth(db));

  app.use("/api/agent-profiles/:id/memory*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.get("/api/agent-profiles/:id/memory", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const view = await readAgentMemoryNotebook(db, {
      agentProfileId,
      viewerUserId: user.id,
    });
    return c.json(view);
  });

  app.patch("/api/agent-profiles/:id/memory/settings", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Body must be a JSON object");
      }
      body = parsed as Record<string, unknown>;
    } catch {
      throw new AgentMemoryError("invalid_input", "Request body must be a JSON object.", 400);
    }
    if (typeof body.memoryEnabled !== "boolean") {
      throw new AgentMemoryError("invalid_input", "memoryEnabled must be a boolean.", 400);
    }
    const updated = await setAgentMemoryEnabled(db, {
      agentProfileId,
      actorUserId: user.id,
      memoryEnabled: body.memoryEnabled,
    });
    return c.json(updated);
  });

  app.put("/api/agent-profiles/:id/memory/playbook", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Body must be a JSON object");
      }
      body = parsed as Record<string, unknown>;
    } catch {
      throw new AgentMemoryError("invalid_input", "Request body must be a JSON object.", 400);
    }
    const gameKind = parseGameKind(body.gameKind);
    if (!gameKind) {
      throw new AgentMemoryError("invalid_input", "gameKind must be influence or werewolf.", 400);
    }
    if (!Array.isArray(body.notes) || body.notes.some((n) => typeof n !== "string")) {
      throw new AgentMemoryError("invalid_input", "notes must be an array of strings.", 400);
    }
    const view = await updateAgentMemoryPlaybook(db, {
      agentProfileId,
      actorUserId: user.id,
      gameKind,
      notes: body.notes as string[],
    });
    return c.json(view);
  });

  app.delete("/api/agent-profiles/:id/memory/opponents/:opponentProfileId", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const opponentProfileId = c.req.param("opponentProfileId");
    const rawKind = c.req.query("gameKind");
    let gameKind: AgentMemoryGameKind | undefined;
    if (rawKind !== undefined) {
      const parsed = parseGameKind(rawKind);
      if (!parsed) {
        throw new AgentMemoryError(
          "invalid_input",
          "gameKind must be 'influence' or 'werewolf' when provided.",
          400,
        );
      }
      gameKind = parsed;
    }
    const view = await forgetAgentMemoryOpponent(db, {
      agentProfileId,
      actorUserId: user.id,
      opponentProfileId,
      ...(gameKind ? { gameKind } : {}),
    });
    return c.json(view);
  });

  app.delete("/api/agent-profiles/:id/memory", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const view = await clearAgentMemoryNotebook(db, {
      agentProfileId,
      actorUserId: user.id,
    });
    return c.json(view);
  });

  app.post("/api/agent-profiles/:id/memory/compact", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Body must be a JSON object");
      }
      body = parsed as Record<string, unknown>;
    } catch {
      throw new AgentMemoryError("invalid_input", "Request body must be a JSON object.", 400);
    }
    const gameId = typeof body.gameId === "string" ? body.gameId.trim() : "";
    if (!gameId) {
      throw new AgentMemoryError("invalid_input", "gameId is required.", 400);
    }
    const queued = await requestManualAgentMemoryCompaction(db, {
      agentProfileId,
      actorUserId: user.id,
      gameId,
    });
    return c.json(queued, 202);
  });

  return app;
}
