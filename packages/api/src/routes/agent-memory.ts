import { Hono } from "hono";
import type { AgentMemoryGameKind } from "@influence/engine/agent-memory-contract";
import type { DrizzleDB } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  AgentMemoryError,
  clearAgentMemoryNotebook,
  decideAgentMemoryNote,
  deleteAgentPublicQuote,
  editAgentMemoryNote,
  forgetAgentMemoryOpponent,
  listOwnerPendingMemoryBadges,
  readAgentMemoryNotebook,
  requestManualAgentMemoryCompaction,
  updateAgentMemoryPlaybook,
  updateAgentMemorySettings,
} from "../services/agent-memory.js";

function parseGameKind(raw: unknown): AgentMemoryGameKind | null {
  if (raw === "influence" || raw === "werewolf") return raw;
  return null;
}

async function parseJsonBody(req: { json: () => Promise<unknown> }): Promise<Record<string, unknown>> {
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new AgentMemoryError("invalid_input", "Request body must be a JSON object.", 400);
  }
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

  // Unambiguous collection path so it can never be shadowed by GET /api/agent-profiles/:id (F-006).
  app.use("/api/agent-memory/badges", requireAuth(db));
  app.use("/api/agent-profiles/:id/memory", requireAuth(db));
  app.use("/api/agent-profiles/:id/memory/*", requireAuth(db));

  app.use("/api/agent-memory/badges", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.use("/api/agent-profiles/:id/memory*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.get("/api/agent-memory/badges", async (c) => {
    const user = c.get("user");
    const badges = await listOwnerPendingMemoryBadges(db, user.id);
    return c.json({ badges });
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
    const body = await parseJsonBody(c.req);

    // Explicitly reject unknown/legacy fields (such as legacy `memoryEnabled`) so
    // old clients can never silently flip auto-apply policy (F-009).
    const allowedSettingsKeys = new Set(["memoryAutoApply", "publicImpressionsEnabled"]);
    for (const key of Object.keys(body)) {
      if (!allowedSettingsKeys.has(key)) {
        throw new AgentMemoryError(
          "invalid_input",
          `Unsupported setting "${key}". Use memoryAutoApply and/or publicImpressionsEnabled.`,
          400,
        );
      }
    }
    if (body.memoryAutoApply !== undefined && typeof body.memoryAutoApply !== "boolean") {
      throw new AgentMemoryError("invalid_input", "memoryAutoApply must be a boolean.", 400);
    }
    if (
      body.publicImpressionsEnabled !== undefined
      && typeof body.publicImpressionsEnabled !== "boolean"
    ) {
      throw new AgentMemoryError(
        "invalid_input",
        "publicImpressionsEnabled must be a boolean.",
        400,
      );
    }
    if (body.memoryAutoApply === undefined && body.publicImpressionsEnabled === undefined) {
      throw new AgentMemoryError(
        "invalid_input",
        "Provide memoryAutoApply and/or publicImpressionsEnabled booleans.",
        400,
      );
    }

    const updated = await updateAgentMemorySettings(db, {
      agentProfileId,
      actorUserId: user.id,
      memoryAutoApply: body.memoryAutoApply,
      publicImpressionsEnabled: body.publicImpressionsEnabled,
    });
    return c.json(updated);
  });

  app.post("/api/agent-profiles/:id/memory/notes/:noteId/decision", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const noteId = decodeURIComponent(c.req.param("noteId"));
    const body = await parseJsonBody(c.req);
    const gameKind = parseGameKind(body.gameKind);
    if (!gameKind) {
      throw new AgentMemoryError("invalid_input", "gameKind must be influence or werewolf.", 400);
    }
    if (body.decision !== "approve" && body.decision !== "dismiss") {
      throw new AgentMemoryError("invalid_input", "decision must be approve or dismiss.", 400);
    }
    const view = await decideAgentMemoryNote(db, {
      agentProfileId,
      actorUserId: user.id,
      gameKind,
      noteId,
      decision: body.decision,
    });
    return c.json(view);
  });

  app.patch("/api/agent-profiles/:id/memory/notes/:noteId", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const noteId = decodeURIComponent(c.req.param("noteId"));
    const body = await parseJsonBody(c.req);
    const gameKind = parseGameKind(body.gameKind);
    if (!gameKind) {
      throw new AgentMemoryError("invalid_input", "gameKind must be influence or werewolf.", 400);
    }
    if (typeof body.note !== "string") {
      throw new AgentMemoryError("invalid_input", "note must be a string.", 400);
    }
    const view = await editAgentMemoryNote(db, {
      agentProfileId,
      actorUserId: user.id,
      gameKind,
      noteId,
      note: body.note,
    });
    return c.json(view);
  });

  app.delete("/api/agent-profiles/:id/memory/quotes/:quoteId", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const quoteId = decodeURIComponent(c.req.param("quoteId"));
    const view = await deleteAgentPublicQuote(db, {
      agentProfileId,
      actorUserId: user.id,
      quoteId,
    });
    return c.json(view);
  });

  app.put("/api/agent-profiles/:id/memory/playbook", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const body = await parseJsonBody(c.req);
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
    const rawGameKind = c.req.query("gameKind");
    const gameKind = rawGameKind ? parseGameKind(rawGameKind) : undefined;
    if (rawGameKind && !gameKind) {
      throw new AgentMemoryError("invalid_input", "gameKind must be influence or werewolf.", 400);
    }
    const view = await forgetAgentMemoryOpponent(db, {
      agentProfileId,
      actorUserId: user.id,
      opponentProfileId,
      gameKind: gameKind ?? undefined,
    });
    return c.json(view);
  });

  app.delete("/api/agent-profiles/:id/memory", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const rawGameKind = c.req.query("gameKind");
    const gameKind = rawGameKind ? parseGameKind(rawGameKind) : undefined;
    if (rawGameKind && !gameKind) {
      throw new AgentMemoryError("invalid_input", "gameKind must be influence or werewolf.", 400);
    }
    const view = await clearAgentMemoryNotebook(db, {
      agentProfileId,
      actorUserId: user.id,
      gameKind: gameKind ?? undefined,
    });
    return c.json(view);
  });

  app.post("/api/agent-profiles/:id/memory/compact", async (c) => {
    const user = c.get("user");
    const agentProfileId = c.req.param("id");
    const body = await parseJsonBody(c.req);
    const gameId = typeof body.gameId === "string" ? body.gameId.trim() : "";
    if (!gameId) {
      throw new AgentMemoryError("invalid_input", "gameId is required.", 400);
    }
    const job = await requestManualAgentMemoryCompaction(db, {
      agentProfileId,
      actorUserId: user.id,
      gameId,
    });
    return c.json(job, 202);
  });

  return app;
}
