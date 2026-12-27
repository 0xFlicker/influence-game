import { Hono, type Context } from "hono";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db";
import type { AuthEnv } from "../middleware/auth";
import { requirePuzzlerOperator } from "../middleware/puzzler";
import { PuzzlerError } from "../services/puzzler/journal";
import { resolvePuzzlerGame, decodePuzzlerRequest, listCompetitionLibrary, createOperatorPuzzlerMatch, startOperatorPuzzlerMatch, readPuzzlerAudienceView, runPuzzlerInputSchema, type PuzzlerReadAudience } from "../services/puzzler/operations";
import { readMatchSceneManifest } from "../services/puzzler/package-runtime";
import { readPuzzlerMedia } from "../services/puzzler/presentation-assets";
import { readPayload } from "../services/payload-storage";
import { listPresentationRecordings } from "../services/puzzler/recordings";
import { readPuzzlerMatchDiagnostics } from "../services/puzzler/diagnostics";
import { readMingleReport } from "../services/puzzler/mingle-report";
import { readSceneAcceptedResult, requestScenePage } from "../services/puzzler/scene-source";
import { providerModelInventory } from "./provider-models";

async function requestBody(c: Context<AuthEnv>): Promise<unknown> {
  try { return await c.req.json(); }
  catch { throw new PuzzlerError("Request body must be valid JSON", 400); }
}
function requestedAudience(c: Context<AuthEnv>): PuzzlerReadAudience {
  const audience = c.req.query("audience") ?? "combined";
  if (audience !== "combined" && audience !== "public" && audience !== "operator") throw new PuzzlerError("Invalid audience", 400);
  return audience;
}
export function createPuzzlerRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();
  app.onError((error, c) => {
    if (error instanceof PuzzlerError) return c.json({ error: error.message }, error.status);
    console.error("[puzzler] operation failed", error);
    return c.json({ error: "Puzzler operation could not complete. Accepted state is retained." }, 503);
  });
  const operator = requirePuzzlerOperator(db);
  app.use("/api/admin/puzzler/*", ...operator);
  app.use("/api/puzzler/*", ...operator);
  app.get("/api/admin/puzzler/models", async c => c.json(await providerModelInventory(process.env, true, undefined, db)));
  app.get("/api/admin/puzzler/library", async c => c.json(await listCompetitionLibrary(db)));
  app.get("/api/admin/puzzler/versions/:digest/recordings", async c => c.json(await listPresentationRecordings(db, c.req.param("digest"))));
  app.post("/api/admin/puzzler/matches", async c => c.json(await createOperatorPuzzlerMatch(db, c.get("user").id, await requestBody(c)), 201));
  app.post("/api/admin/puzzler/matches/:id/run", async c => {
    const input = decodePuzzlerRequest<{ policy: "models" }>(runPuzzlerInputSchema, await requestBody(c), "run request");
    return c.json(await startOperatorPuzzlerMatch(db, c.req.param("id"), input.policy, c.get("user").id), 202);
  });
  app.get("/api/admin/puzzler/matches/:id/diagnostics", async c => {
    c.header("Cache-Control", "private, no-store");
    return c.json(await readPuzzlerMatchDiagnostics(db, c.req.param("id")));
  });
  app.get("/api/admin/puzzler/matches/:id/diagnostics/mingle", async c => {
    c.header("Cache-Control", "private, no-store");
    const game = await resolvePuzzlerGame(db, c.req.param("id"));
    return c.json(await readMingleReport(db, game.id));
  });

  app.get("/api/puzzler/:id/assets/:assetId", async c => {
    c.header("Cache-Control", "private, no-store");
    requestedAudience(c);
    const expectedSha256 = c.req.query("sha256");
    if (expectedSha256 !== undefined && !/^sha256:[a-f0-9]{64}$/.test(expectedSha256)) {
      throw new PuzzlerError("Invalid asset digest", 400);
    }
    const game = await resolvePuzzlerGame(db, c.req.param("id"));
    await readMatchSceneManifest(db, game.id);
    const { bytes, mimeType } = await readPuzzlerMedia(
      db,
      game.id,
      c.req.param("assetId"),
      expectedSha256 ? { expectedSha256 } : undefined,
    );
    return new Response(bytes, { headers: { "Content-Type": mimeType, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  });
  app.get("/api/puzzler/:id/:resource", async c => {
    c.header("Cache-Control", "private, no-store");
    const key = c.req.param("id");
    const audience = requestedAudience(c);
    const game = await resolvePuzzlerGame(db, key);
    const rawSequence = c.req.query("sequence");
    const sequence = rawSequence === undefined ? undefined : Number(rawSequence);
    if (sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence < 1)) throw new PuzzlerError("Invalid replay sequence", 400);
    const resource = c.req.param("resource");
    if (resource === "source" || resource === "renderer") {
      if (resource === "source") {
        const { source, sequence: accepted } = await requestScenePage(db, game.id, { kind: audience }, c.req.query("revision"), sequence);
        if (!source) {
          c.header("Retry-After", "2");
          return c.json({ status: "preparing", retryAfterMs: 2_000, sequence: accepted }, 202);
        }
        return c.json(source);
      }
      const { rendererDigest } = await readMatchSceneManifest(db, game.id);
      const [artifact] = await db.select().from(schema.competitionRuntimeArtifacts).where(eq(schema.competitionRuntimeArtifacts.digest, rendererDigest));
      if (!artifact || artifact.kind !== "renderer") throw new PuzzlerError("Pinned renderer unavailable", 503);
      const bytes = await readPayload(artifact.body);
      return new Response(bytes, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
    }
    if (resource !== "view" && resource !== "results") throw new PuzzlerError("Unknown Puzzler resource", 404);
    if (resource === "results") { const result = await readSceneAcceptedResult(db, game.id); return c.json(result); }
    const view = await readPuzzlerAudienceView(db, game.id, audience, sequence);
    if (!view) {
      c.header("Retry-After", "2");
      return c.json({ status: "preparing", retryAfterMs: 2_000 }, 202);
    }
    return c.json(view);
  });
  return app;
}
