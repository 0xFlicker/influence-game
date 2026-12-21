import { decodeGenerationOutput } from "../services/generation-output-error.js";
import { generationFailure } from "../middleware/request-diagnostics.js";
import { recordAgentCreationStarted, requestPosthogSessionId } from "../services/campaign-conversions.js";
import { listAgentGenerations, cancelAgentGeneration } from "../services/agent-generations.js";
import { AgentDraftImageUnavailable, readAgentDraftImage } from "../services/agent-draft-images.js";
import {
  requestCharacterReference,
  readCharacterReference,
  retryCharacterReference,
  decideCharacterReference,
  subscribeCharacterReferenceUpdates,
} from "../services/character-reference-jobs.js";
import { readAgentTransparentArtwork, readSubmittedAgentArtwork } from "../services/agent-transparent-bodies.js";
import { readAgentVisualUpdate, requestAgentVisualUpdate, resumeAgentVisualUpdate } from "../services/agent-visual-updates.js";
import {readAgentVoice} from "../services/audio-voices.js";
import { readAgentDraft, saveAgentDraft, deleteAgentDraft, AgentDraftConflict } from "../services/agent-editor-drafts.js";
import { voiceSampleId } from "../services/voice-samples.js";
import { readPayload } from "../services/payload-storage.js";
import { hasEligibleAgentContent } from "../services/agent-content-eligibility.js";
import { isImportedSyntheticPlayer } from "../services/public-player-identity.js";
import { agentCollectionActivity } from "../services/agent-collection-activity.js";
import {PLAYER_VOICES,playerVoiceById} from "@influence/engine/voice-catalog";
import { generationContacts } from "../services/generation-admission-error.js";
import { randomUUID } from "node:crypto";
import { drawAgentNameShortlist, type CharacterNaming } from "../services/generated-agent-names.js";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import { resolveUserProviderSafetyId } from "../services/provider-safety-id.js";
import { resolveAgentNamingCountries } from "../services/agent-naming-cues.js";
import { runAccountText, GenerationAdmissionError } from "../services/account-text-usage.js";
import { readOwnerContent } from "../services/agent-content-submissions.js";
import sharp from "sharp";
import { APIConnectionTimeoutError } from "openai";
import { CHARACTER_FIELDS, VISUAL_FIELDS, characterEditFields, type CharacterField, type CharacterDraftContext, isCreationStage } from "@influence/engine/agent-creation-assistant";
import { selectCharacterEdit, selectCreationTurn } from "../services/agent-creation-assistant.js";
import { runAgentCreationTurn } from "../services/agent-creation-turn.js";
import { readOccupiedAgentNamesProjectionZeroDb } from "../services/public-read-projections.js";
import { buildAgentProfileGenerationSystemPrompt } from "../services/character-profile-prompt.js";
import { characterProfileSchemaFor, decodeCharacterProfile } from "../services/character-profile-contract.js";
import { readVisualProfileImage } from "../services/visual-game-assets.js";
import { exportCharacterPortrait } from "../services/visual-profile-generation.js";
/**
 * Agent Profile REST API routes.
 *
 * CRUD for saved, reusable player agent profiles:
 *   POST   /api/agent-profiles           — create a new agent profile
 *   GET    /api/agent-profiles           — list current user's agent profiles
 *   GET    /api/agent-profiles/:id       — get a single agent profile
 *   PATCH  /api/agent-profiles/:id       — update an agent profile
 *   DELETE /api/agent-profiles/:id       — delete an agent profile
 *   POST   /api/agent-profiles/generate  — AI-assisted personality builder
 */

import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { eq, and, asc, desc, isNull, sql } from "drizzle-orm";
import { AGENT_PROFILE_LIMITS } from "@influence/engine/agent-profile-contract";
import { describeAgentCreationTraits, isAgentCreationTraitId, type AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  requireAuth,
  type AuthEnv,
} from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { isTransientDatabaseWakeError } from "../db/index.js";
import {
  readPublicAgentImagePointer,
  readVoiceSamplePointer,
  writePublicAgentImagePointer,
  writeVoiceSamplePointer,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import {
  resolveAgentCreationLlm,
} from "../lib/openai-budget-generation-llm.js";
import {
  isUserSelectableAgentArchetype,
  USER_SELECTABLE_AGENT_ARCHETYPE_KEYS,
} from "../services/agent-archetypes.js";
import {
  AgentProfileManagementError,
  createOwnedAgentProfile,
  updateOwnedAgentProfile,
} from "../services/agent-profile-management.js";
import { archiveOwnedAgentProfile } from "../services/agent-profile-lifecycle.js";
import { isAgentGender, type AgentGender } from "../lib/agent-gender.js";
import { resolveUserAgentRosterQuota } from "../services/stripe-billing.js";

/** Interactive character creation uses Standard processing with a bounded timeout. */
export function resolveAgentProfileGenerationLlm(
  env: NodeJS.ProcessEnv = process.env,
) {
  return resolveAgentCreationLlm(env);
}

// ---------------------------------------------------------------------------
// Factory — creates a Hono sub-app with injected DB
// ---------------------------------------------------------------------------

export interface AgentProfileRoutesOptions {
  resumeVisualUpdate?: typeof resumeAgentVisualUpdate;
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export function createAgentProfileRoutes(db: DrizzleDB, options: AgentProfileRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const storeOptions = options.store ? { store: options.store } : {};
  app.onError((error,c)=>{
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if(error instanceof GenerationAdmissionError) return c.json({error:error.message,code:error.code,contacts:generationContacts},error.status);
    generationFailure(c, error); return c.json({error:'Agent request failed'},500);
  });
  for (const method of ["get", "post"] as const) app[method]("/api/agent-profiles/:id/visual-update", requireAuth(db), async c => {
    try {
      const userId = c.get("user").id, agentId = c.req.param("id");
      const result = await (method === "post" ? requestAgentVisualUpdate : readAgentVisualUpdate)(db,userId,agentId);
      if (method === "post" && result.job && ["queued","processing"].includes(result.job.status)) (options.resumeVisualUpdate ?? resumeAgentVisualUpdate)(db,userId,agentId,new URL(c.req.url).origin);
      return c.json(result);
    } catch (error) {
      if (error instanceof AgentProfileManagementError) return agentProfileErrorResponse(c,error);
      throw error;
    }
  });
  app.get("/api/agent-profiles/images/:hash",async(c,next)=>{
    const hash = c.req.param("hash");
    const cachedPointer = await readPublicAgentImagePointer(hash, storeOptions);
    if (cachedPointer) {
      const bytes = await readPayload(cachedPointer);
      c.header("Content-Type","image/webp");
      c.header("Cache-Control","private, no-store");
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.body(new Uint8Array(bytes));
    }
    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [asset]=await db.select({isPublic:schema.agentContentAssets.isPublic, bytes:schema.agentContentAssets.bytes}).from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash,hash));
    if(!asset)return c.json({error:"Image not found"},404);
    if(asset.isPublic){
      if (asset.bytes && typeof asset.bytes === "object" && "storage" in asset.bytes && asset.bytes.storage === "private-payload-v1") {
        await writePublicAgentImagePointer(hash, asset.bytes, storeOptions);
      }
      const bytes = await readPayload(asset.bytes);
      c.header("Content-Type","image/webp");c.header("Cache-Control","private, no-store");return c.body(new Uint8Array(bytes));
    }
    return requireAuth(db)(c,next);
  },async c=>{
    try{const bytes=await readAgentDraftImage(db,c.req.param("hash"),c.get("user")?.id);c.header("Content-Type","image/webp");c.header("Cache-Control","private, no-store");return c.body(new Uint8Array(bytes));}
    catch(error){if(error instanceof AgentDraftImageUnavailable)return c.json({error:"Image not found"},404);throw error;}
  });
  app.get("/api/agent-profiles/voice-samples/:version/:voice", async c => {
    const version = c.req.param("version");
    const voice = c.req.param("voice");
    const catalogVoice = playerVoiceById(voice);
    if (!catalogVoice || version !== catalogVoice.auditionVersion) return c.json({error:"Voice not found"},404);
    const cachedPointer = await readVoiceSamplePointer(version, voice, storeOptions);
    if (cachedPointer) {
      c.header("Content-Type","audio/mpeg");
      c.header("Cache-Control","public, max-age=31536000, immutable");
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.body(new Uint8Array(await readPayload(cachedPointer)));
    }
    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    const [sample] = await db.select().from(schema.voiceSamples).where(eq(schema.voiceSamples.id,voiceSampleId(voice)));
    if (!sample?.audio || sample.status !== "ready") return c.json({error:"Sample unavailable"},404);
    if (typeof sample.audio === "object" && "storage" in sample.audio && sample.audio.storage === "private-payload-v1") {
      await writeVoiceSamplePointer(version, voice, sample.audio, storeOptions);
    }
    c.header("Content-Type","audio/mpeg");
    c.header("Cache-Control","public, max-age=31536000, immutable");
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    return c.body(new Uint8Array(await readPayload(sample.audio)));
  });
  app.get("/api/agent-profiles/generations",requireAuth(db),async c=>c.json(await listAgentGenerations(db,c.get("user").id)));
  app.post("/api/agent-profiles/generations/:id/cancel",requireAuth(db),async c=>{
    const body=await parseJsonBody(c,"Cancel image request");
    if(!body || typeof body.source !== "string" || !["reference","avatar","preparation","reservation"].includes(body.source)) return c.json({error:"Choose an image request"},400);
    await cancelAgentGeneration(db,c.get("user").id,c.req.param("id"),body.source as "reference"|"avatar"|"preparation"|"reservation");
    return c.json({ok:true});
  });
  app.get("/api/agent-profiles/drafts",requireAuth(db),async c => {
    return c.json(await db.select({scope:schema.agentEditorDrafts.scope,name:schema.agentEditorDrafts.name,updatedAt:schema.agentEditorDrafts.updatedAt}).from(schema.agentEditorDrafts).where(eq(schema.agentEditorDrafts.userId,c.get("user").id)));
  });
  app.get("/api/agent-profiles/drafts/:scope",requireAuth(db),async c => c.json(await readAgentDraft(db,c.get("user").id,c.req.param("scope"))));
  app.put("/api/agent-profiles/drafts/:scope",requireAuth(db),async c => {
    const body = await parseJsonBody(c,"PUT draft");
    if (!body || !body.document || typeof body.document !== "object" || Array.isArray(body.document) || !(body.version === null || typeof body.version === "string" && body.version.length < 100)) return c.json({error:"Invalid draft"},400);
    try { return c.json({version:await saveAgentDraft(db,c.get("user").id,c.req.param("scope"),body.version as string|null,body.document as Record<string,unknown>)}); }
    catch(error) {if(error instanceof AgentDraftConflict)return c.json({error:"Draft changed in another tab.",code:"draft_conflict"},409);throw error;}
  });
  app.delete("/api/agent-profiles/drafts/:scope",requireAuth(db),async c => {
    const body=await parseJsonBody(c,"DELETE draft");
    if(!body || !(body.version === null || typeof body.version === "string" && body.version.length < 100))return c.json({error:"A draft version is required"},400);
    try { await deleteAgentDraft(db,c.get("user").id,c.req.param("scope"),body.version as string|null);return c.json({ok:true}); }
    catch(error){if(error instanceof AgentDraftConflict)return c.json({error:"Draft changed in another tab.",code:"draft_conflict"},409);throw error;}
  });
  app.delete("/api/agent-profiles/:id/entry-intent",requireAuth(db),async c=>{
    const body=await parseJsonBody(c,"Completed entry destination");
    if(!body || !(body.flow==="join_game"&&typeof body.gameId==="string" || body.flow==="daily_free"&&typeof body.seasonId==="string"))return c.json({error:"A specific completed destination is required"},400);
    const target=body.flow==="join_game"?sql`${schema.agentEntryIntents.intent}->>'gameId' = ${body.gameId}`:sql`${schema.agentEntryIntents.intent}->>'seasonId' = ${body.seasonId}`;
    await db.delete(schema.agentEntryIntents).where(and(eq(schema.agentEntryIntents.agentId,c.req.param("id")),eq(schema.agentEntryIntents.userId,c.get("user").id),sql`${schema.agentEntryIntents.intent}->>'flow' = ${body.flow}`,target));
    return c.json({ok:true});
  });
  app.get("/api/agent-profiles/:id/voice",requireAuth(db),async c => {
    const [agent] = await db.select({id:schema.agentProfiles.id}).from(schema.agentProfiles).where(and(eq(schema.agentProfiles.id,c.req.param("id")),eq(schema.agentProfiles.userId,c.get("user").id)));
    if (!agent) return c.json({error:"Agent not found"},404);
    return c.json({assignment:await readAgentVoice(db,agent.id),voices:PLAYER_VOICES});
  });
  app.post("/api/agent-profiles/edit-assistant", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/edit-assistant");
    if (!body || typeof body.message !== "string" || !body.message.trim() || body.message.length > 2000
      || !Array.isArray(body.history) || body.history.length > 24 || body.history.some((item: unknown) => typeof item !== "string" || item.length > 2000)
      || !body.context || typeof body.context !== "object" || Array.isArray(body.context)) return c.json({ error: "Invalid character edit turn" }, 400);
    const context = body.context as Record<string, unknown>;
    if (Object.keys(context).length !== CHARACTER_FIELDS.length + 1 || typeof context.hasFullBody !== "boolean"
      || CHARACTER_FIELDS.some(field => typeof context[field] !== "string" || (context[field] as string).length > 12000)) return c.json({ error: "Invalid character context" }, 400);
    const requestId = c.req.header("Idempotency-Key") ?? randomUUID();
    try {
      const safetyId = await resolveUserProviderSafetyId(db, c.get("user").id);
      return c.json(await runAccountText(db, { userId: c.get("user").id, requestKey: requestId,
        kind: "creation_assistant", model: resolveAgentCreationLlm()?.modelId ?? "unavailable", payload: body },
        attempt => selectCharacterEdit(context as CharacterDraftContext, body.message as string, body.history as string[], c.req.raw.signal, attempt, safetyId)));
    } catch (error) {
      if (error instanceof GenerationAdmissionError) return c.json({ error: error.message, code: error.code, contacts: generationContacts, requestId }, error.status);
      generationFailure(c, error);
      if (error instanceof APIConnectionTimeoutError) return c.json({ error: "The character assistant took too long to respond. Your text is still here—please try again.", requestId }, 504);
      return c.json({ error: "The character assistant could not complete this turn. Your draft is unchanged.", requestId }, 502);
    }
  });

  app.post("/api/agent-profiles/creation-assistant", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/creation-assistant");
    if (!body || !isCreationStage(body.stage) || typeof body.message !== "string" || !body.message.trim() || body.message.length > 2000
      || !Array.isArray(body.history) || body.history.length > 24 || body.history.some((value: unknown) => typeof value !== "string" || value.length > 2000)
      || !Array.isArray(body.sections) || body.sections.length > CHARACTER_FIELDS.length || body.sections.some((value: unknown) => typeof value !== "string" || !(CHARACTER_FIELDS as readonly string[]).includes(value))
      || !body.draft || typeof body.draft !== "object" || Array.isArray(body.draft) || Object.keys(body.draft).length !== CHARACTER_FIELDS.length
      || CHARACTER_FIELDS.some(field => typeof body.draft[field] !== "string" || body.draft[field].length > 12000)) {
      return c.json({ error: "Invalid creation assistant turn" }, 400);
    }
    const requestId = c.req.header("Idempotency-Key") ?? randomUUID();
    try {
      const stage = body.stage;
      const message = body.message;
      const safetyId = await resolveUserProviderSafetyId(db, c.get("user").id);
      const turn = await runAccountText(db, { userId: c.get("user").id, requestKey: requestId,
        kind: "creation_assistant", model: resolveAgentCreationLlm()?.modelId ?? "unavailable", payload: body },
        attempt => selectCreationTurn(stage, message, body.history as string[], body.sections as string[], body.draft as Omit<CharacterDraftContext, "hasFullBody">, c.req.raw.signal, attempt, safetyId));
      // Meaningful creation start: first successful assistant turn per
      // account. The deterministic ID makes retries/replays count once.
      await recordAgentCreationStarted(db, { userId: c.get("user").id, channel: "web" });
      return c.json(turn);
    } catch (error) {
      if (error instanceof GenerationAdmissionError) return c.json({ error: error.message, code: error.code, contacts:generationContacts, requestId }, error.status);
      generationFailure(c, error);
      if (error instanceof APIConnectionTimeoutError) return c.json({ error: "The character assistant took too long to respond. Your text is still here—please try again.", requestId }, 504);
      return c.json({ error: "The assistant could not complete this turn. Try again or use Advanced create.", requestId }, 502);
    }
  });

  app.post("/api/agent-profiles/creation-turn", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/creation-turn");
    if (
      !body
      || Array.isArray(body)
      || typeof body.message !== "string"
      || !body.message.trim()
      || body.message.length > 2000
      || !Array.isArray(body.creationTraitIds)
      || body.creationTraitIds.length > 12
      || body.creationTraitIds.some((id: unknown) => !isAgentCreationTraitId(id))
      || new Set(body.creationTraitIds).size !== body.creationTraitIds.length
      || (body.history !== undefined && (
        !Array.isArray(body.history)
        || body.history.length > 24
        || body.history.some((item: unknown) => typeof item !== "string" || item.length > 2000)
      ))
      || (body.sections !== undefined && (
        !Array.isArray(body.sections)
        || body.sections.length > CHARACTER_FIELDS.length
        || body.sections.some((item: unknown) => typeof item !== "string" || !(CHARACTER_FIELDS as readonly string[]).includes(item))
        || new Set(body.sections).size !== body.sections.length
      ))
      || (body.draft !== undefined && (
        !body.draft
        || typeof body.draft !== "object"
        || Array.isArray(body.draft)
        || Object.entries(body.draft as Record<string, unknown>).some(
          ([field, value]) =>
            !(CHARACTER_FIELDS as readonly string[]).includes(field)
            || typeof value !== "string"
            || value.length > 12_000,
        )
      ))
      || (body.hasImage !== undefined && typeof body.hasImage !== "boolean")
      || (body.editing !== undefined && typeof body.editing !== "boolean")
      || (body.continuationToken !== undefined && (
        typeof body.continuationToken !== "string"
        || body.continuationToken.length === 0
        || body.continuationToken.length > 128
      ))
    ) {
      return c.json({ error: "Invalid character creation turn" }, 400);
    }
    const requestId = c.req.header("Idempotency-Key") ?? randomUUID();
    const userId = c.get("user").id;
    try {
      const safetyId = await resolveUserProviderSafetyId(db, userId);
      const turn = await runAccountText(
        db,
        {
          userId,
          requestKey: requestId,
          kind: "creation_assistant",
          model: resolveAgentCreationLlm()?.modelId ?? "unavailable",
          payload: body,
          attemptLimit: 2,
        },
        async (attempt) => {
          const cachedNames = await readOccupiedAgentNamesProjectionZeroDb().catch(() => null);
          const occupiedNames = cachedNames
            ? new Set(cachedNames)
            : new Set((await db.select({ name: schema.agentProfiles.name }).from(schema.agentProfiles)).map((row) => row.name));
          return runAgentCreationTurn(
            {
              message: body.message as string,
              creationTraitIds: body.creationTraitIds as AgentCreationTraitId[],
              ...(Array.isArray(body.history) && body.history.length ? { history: body.history as string[] } : {}),
              ...(body.draft ? { draft: body.draft as Partial<Record<CharacterField, string>> } : {}),
              ...(Array.isArray(body.sections) && body.sections.length ? { sections: body.sections as CharacterField[] } : {}),
              hasImage: Boolean(body.hasImage),
              editing: Boolean(body.editing),
              authenticated: true,
              ...(typeof body.continuationToken === "string" ? { continuationToken: body.continuationToken } : {}),
              ownerKey: `user:${userId}`,
            },
            c.req.raw.signal,
            attempt,
            occupiedNames,
            safetyId,
          );
        },
      );
      await recordAgentCreationStarted(db, { userId, channel: "web" });
      return c.json(turn);
    } catch (error) {
      if (error instanceof GenerationAdmissionError) {
        return c.json({ error: error.message, code: error.code, contacts: generationContacts, requestId }, error.status);
      }
      generationFailure(c, error);
      if (error instanceof APIConnectionTimeoutError) {
        return c.json({ error: "The character assistant took too long to respond. Your text is still here—please try again.", requestId }, 504);
      }
      return c.json({ error: "The assistant could not complete this turn. Try again or use Advanced create.", requestId }, 502);
    }
  });
  app.post("/api/agent-profiles/portrait-crop", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/portrait-crop");
    if (!body) return c.json({ error: "A portrait crop is required" }, 400);
    const { headRectangle, ...crop } = body;
    try { return c.json(await exportCharacterPortrait(crop as unknown as import("@influence/engine/character-portrait").PortraitCrop, {db,userId:c.get("user").id}, headRectangle)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "Portrait export failed" }, 400); }
  });
  app.get("/api/agent-profiles/visual-references/:requestId",requireAuth(db),async c => {
    const result=await readCharacterReference(db,c.get("user").id,c.req.param("requestId"));return result?c.json(result):c.json({error:"Image request not found"},404);
  });
  app.get("/api/agent-profiles/visual-references/:requestId/events", requireAuth(db), async (c) => {
    const userId = c.get("user").id;
    const requestId = c.req.param("requestId");
    const initial = await readCharacterReference(db, userId, requestId);
    if (!initial) return c.json({ error: "Image request not found" }, 404);

    c.header("Cache-Control", "no-cache, no-transform");
    c.header("X-Accel-Buffering", "no");

    const TERMINAL_STATUSES = new Set(["ready", "failed", "selected", "discarded"]);
    const MAX_STREAM_MS = 25_000;
    const CHECK_INTERVAL_MS = 300;
    const KEEPALIVE_INTERVAL_MS = 10_000;
    const fingerprint = (snapshot: NonNullable<Awaited<ReturnType<typeof readCharacterReference>>>) => {
      const result = snapshot.result as { fullBodyReferenceUrl?: unknown; avatarUrl?: unknown } | null;
      return [
        snapshot.status,
        snapshot.stage,
        snapshot.updatedAt,
        snapshot.errorCode ?? "",
        typeof result?.fullBodyReferenceUrl === "string" ? result.fullBodyReferenceUrl : "",
        typeof result?.avatarUrl === "string" ? result.avatarUrl : "",
      ].join("|");
    };

    return streamSSE(c, async (stream) => {
      const startedAt = Date.now();
      let lastKey = fingerprint(initial);
      let lastWriteAt = Date.now();
      await stream.writeSSE({ event: "status", data: JSON.stringify(initial) });
      if (TERMINAL_STATUSES.has(initial.status)) return;

      let closed = false;
      let wake: (() => void) | null = null;
      const triggerWake = () => {
        const resolve = wake;
        wake = null;
        resolve?.();
      };
      const unsubscribe = subscribeCharacterReferenceUpdates(requestId, triggerWake);
      const onAbort = () => {
        closed = true;
        triggerWake();
      };
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });
      stream.onAbort(onAbort);

      try {
        while (!closed && !stream.aborted && Date.now() - startedAt < MAX_STREAM_MS) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              if (wake === done) wake = null;
              resolve();
            }, CHECK_INTERVAL_MS);
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            wake = done;
          });
          if (closed || stream.aborted) break;

          const current = await readCharacterReference(db, userId, requestId);
          if (!current) break;

          const key = fingerprint(current);
          if (key !== lastKey) {
            lastKey = key;
            lastWriteAt = Date.now();
            await stream.writeSSE({ event: "status", data: JSON.stringify(current) });
            if (TERMINAL_STATUSES.has(current.status)) return;
          } else if (Date.now() - lastWriteAt >= KEEPALIVE_INTERVAL_MS) {
            lastWriteAt = Date.now();
            await stream.write(": keepalive\n\n");
          }
        }

        if (!closed && !stream.aborted) {
          await stream.writeSSE({ event: "reconnect", data: "{}" });
        }
      } finally {
        unsubscribe();
        c.req.raw.signal.removeEventListener("abort", onAbort);
      }
    });
  });
  app.post("/api/agent-profiles/visual-references/:requestId/retry",requireAuth(db),async c=>{
    try{return c.json(await retryCharacterReference(db,c.get("user").id,c.req.param("requestId")),202);}catch(error){if(error instanceof GenerationAdmissionError){if(error.code === "generation_pending") return c.json({error:error.message,code:error.code,blockedBy:(await listAgentGenerations(db,c.get("user").id)).find(row=>row.blocksGeneration)},409);throw error;}return c.json({error:"Image request changed.",code:"artwork_changed"},409);}
  });
  app.post("/api/agent-profiles/visual-references/:requestId/decision",requireAuth(db),async c=>{
    const body=await parseJsonBody(c,"Artwork decision");if(body?.decision!=="selected"&&body?.decision!=="discarded")return c.json({error:"Choose Select or Discard"},400);
    try{await decideCharacterReference(db,c.get("user").id,c.req.param("requestId"),body.decision);return c.json({ok:true});}catch(error){if(error instanceof GenerationAdmissionError)throw error;return c.json({error:"Artwork changed in another tab.",code:"artwork_changed"},409);}
  });
  app.post("/api/agent-profiles/visual-reference", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/visual-reference");
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "Invalid JSON body" }, 400);
    try {
      return c.json(await requestCharacterReference(db, c.get("user").id, body as Record<string, unknown>, new URL(c.req.url).origin), 202);
    } catch (error) { if(error instanceof GenerationAdmissionError) {
      if(error.code === "generation_pending") return c.json({error:error.message,code:error.code,blockedBy:(await listAgentGenerations(db,c.get("user").id)).find(row=>row.blocksGeneration)},409);
      throw error;
    } return c.json({ error: error instanceof Error ? error.message : "Reference generation failed" }, 409); }
  });

  // -------------------------------------------------------------------------
  // POST /api/agent-profiles/generate — AI-assisted personality builder
  // -------------------------------------------------------------------------

  app.post("/api/agent-profiles/generate", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/generate");
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { selectedFields, changeRequest, allowPersonaChange, traits, creationTraitIds, occupation, backstoryIdea, archetype, name, gender, existingProfile } = body as {
      selectedFields?: CharacterField[];
      changeRequest?: string;
      allowPersonaChange?: boolean;
      traits?: string;
      creationTraitIds?: string[];
      occupation?: string;
      backstoryIdea?: string;
      archetype?: string;
      name?: string;
      gender?: AgentGender;
      existingProfile?: {
        name?: string;
        backstory?: string;
        personality?: string;
        strategyStyle?: string;
        werewolfStrategyStyle?: string;
        personaKey?: string;
        gender?: AgentGender;
        performanceInstructions?: string;
        visualDesign?: string;
        avatarUrl?: string | null;
        fullBodyReferenceUrl?: string | null;
      };
    };

    if (changeRequest !== undefined && (typeof changeRequest !== "string" || changeRequest.trim().length === 0 || changeRequest.length > 2_000)) {
      return c.json({ error: "changeRequest must be a non-empty string of at most 2000 characters" }, 400);
    }
    if (name !== undefined && (typeof name !== "string" || name.trim().length > AGENT_PROFILE_LIMITS.name)) {
      return c.json({ error: `name must be a string of at most ${AGENT_PROFILE_LIMITS.name} characters` }, 400);
    }

    if (creationTraitIds !== undefined && (!Array.isArray(creationTraitIds)
      || creationTraitIds.length > 12
      || creationTraitIds.some((id) => !isAgentCreationTraitId(id))
      || new Set(creationTraitIds).size !== creationTraitIds.length)) {
      return c.json({ error: "creationTraitIds must contain up to 12 unique valid character ingredients" }, 400);
    }

    if (!traits && !creationTraitIds?.length && !occupation && !backstoryIdea && !archetype && !existingProfile && !changeRequest) {
      return c.json({ error: "Provide a prompt, character ingredients, traits, occupation, backstory idea, archetype, or existing profile to refine" }, 400);
    }

    if (selectedFields !== undefined && (!Array.isArray(selectedFields) || selectedFields.length > CHARACTER_FIELDS.length || selectedFields.some(field => !CHARACTER_FIELDS.includes(field)))) return c.json({ error: "Invalid selected fields" }, 400);
    if (selectedFields && existingProfile && (typeof existingProfile !== "object" || Array.isArray(existingProfile) || CHARACTER_FIELDS.some(field => existingProfile[field] != null && typeof existingProfile[field] !== "string"))) return c.json({ error: "Invalid character field context" }, 400);
    const editFields = selectedFields?.length ? characterEditFields(existingProfile ?? {}, selectedFields) : null;

    const llmConfig = resolveAgentProfileGenerationLlm();
    if (!llmConfig) {
      return c.json({ error: "AI generation not available (LLM provider not configured)" }, 503);
    }

    const isRefine = !!existingProfile;
    const openai = llmConfig.client;
    const selectedArchetype = isUserSelectableAgentArchetype(existingProfile?.personaKey)
      ? existingProfile.personaKey
      : isUserSelectableAgentArchetype(archetype) ? archetype : undefined;
    const allowedPersonaKeys = selectedArchetype && allowPersonaChange !== true
      ? [selectedArchetype]
      : USER_SELECTABLE_AGENT_ARCHETYPE_KEYS;
    const requestedGender = isAgentGender(gender)
      ? gender
      : editFields && !editFields.includes("gender") && isAgentGender(existingProfile?.gender)
        ? existingProfile.gender : undefined;

    const explicitName = name?.trim();
    const existingName = typeof existingProfile?.name === "string" ? existingProfile.name.trim() : "";
    const namingText = [changeRequest, traits, occupation, backstoryIdea]
      .filter((part): part is string => typeof part === "string" && !!part.trim());

    const userParts: string[] = [];
    if (isRefine && existingProfile) {
      userParts.push(`Refine this existing profile:\n${JSON.stringify(existingProfile, null, 2)}`);
    }
    if (editFields) userParts.push(`Update only these fields: ${editFields.join(", ")}. Preserve every other field exactly, including empty strings. Return the complete structured profile. The application restores unselected fields from the draft.`);
    if (changeRequest) userParts.push(`User's requested changes (follow these instructions while preserving unrelated profile details):\n${changeRequest.trim()}`);
    if (selectedArchetype) {
      userParts.push(allowPersonaChange === true
        ? `Current base archetype: ${selectedArchetype}. The user has allowed you to choose from these valid archetypes: ${USER_SELECTABLE_AGENT_ARCHETYPE_KEYS.join(", ")}. Return one of these exact keys in personaKey.`
        : `The user's selected base archetype is ${selectedArchetype}. Keep it fixed and return exactly ${selectedArchetype} in personaKey.`);
    } else {
      userParts.push(`Choose personaKey only from these valid archetypes: ${allowedPersonaKeys.join(", ")}.`);
    }
    if (explicitName) userParts.push(`User-supplied name: ${explicitName}`);
    if (traits) userParts.push(`Key traits: ${traits}`);
    if (creationTraitIds?.length) {
      userParts.push(`Selected character ingredients (honor each as a creative constraint in the profile and visualDesign):\n${describeAgentCreationTraits(creationTraitIds as AgentCreationTraitId[]).join("\n")}`);
    }
    if (occupation) userParts.push(`Occupation/background: ${occupation}`);
    if (backstoryIdea) userParts.push(`Backstory idea: ${backstoryIdea}`);
    if (archetype) userParts.push(`Preferred archetype: ${archetype}`);
    if (requestedGender) userParts.push(`Required gender: ${requestedGender}. Do not change it.`);
    else if (isAgentGender(existingProfile?.gender)) userParts.push(`Keep the current gender unless the user asks to change it. A requested gender change must be returned in the structured gender field.`);

    const requestId = c.req.header("Idempotency-Key") ?? randomUUID();
    try {
      const needsReference = !selectedFields?.length || selectedFields.some(field => VISUAL_FIELDS.includes(field));
      const sourceUrl = needsReference ? existingProfile?.fullBodyReferenceUrl || existingProfile?.avatarUrl : null;
      const reference = sourceUrl ? await sharp(await readVisualProfileImage(sourceUrl, { name: existingProfile?.name ?? "", personaKey: existingProfile?.personaKey ?? "" })).rotate().png().toBuffer() : null;
      const safetyId = await resolveUserProviderSafetyId(db, c.get("user").id);
      const result = await runAccountText(db, { userId: c.get("user").id, requestKey: requestId,
        kind: isRefine ? "profile_refinement" : "profile_creation", model: llmConfig.modelId, payload: body, attemptLimit: 2 }, async attempt => {
        const fixedName = explicitName || (
          editFields && !editFields.includes("name") ? existingName
            : !editFields && !namingText.length ? existingName || undefined : undefined
        );
        let naming: CharacterNaming;
        if (fixedName !== undefined) {
          naming = { fixedName };
        } else {
          const existingNames = await db.select({ name: schema.agentProfiles.name }).from(schema.agentProfiles);
          const occupiedNames = new Set(existingNames.map(profile => profile.name));
          if (existingName) occupiedNames.add(existingName);
          const background = existingProfile?.backstory;
          const cueText = typeof background === "string" && background.trim() ? [...namingText, background] : namingText;
          const countries = await resolveAgentNamingCountries(llmConfig, cueText, attempt, c.req.raw.signal, safetyId);
          naming = {
            shortlist: drawAgentNameShortlist(occupiedNames, countries),
            userText: namingText,
            currentName: !editFields && existingName ? existingName : undefined,
          };
        }
        const request = {
          model: llmConfig.modelId,
          service_tier: "default",
          reasoning_effort: "low",
          max_completion_tokens: 5200,
          ...(safetyId && { safety_identifier: safetyId }),
          messages: [
            { role: "system", content: buildAgentProfileGenerationSystemPrompt(isRefine, allowedPersonaKeys, naming) },
            { role: "user", content: reference ? [
              { type: "text", text: userParts.join("\n\n") + "\nPreserve this character's visible identity when refining visualDesign." },
              { type: "image_url", image_url: { url: `data:image/png;base64,${reference.toString("base64")}`, detail: "high" } },
            ] : userParts.join("\n\n") },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "agent_profile_generation",
              strict: true,
              schema: characterProfileSchemaFor(naming, allowedPersonaKeys, editFields ?? undefined),
            },
          },
        } as ChatCompletionCreateParamsNonStreaming;
        const response = await attempt(() => openai.chat.completions.create(request, { signal: c.req.raw.signal, maxRetries: 0 }));

        const generated = decodeGenerationOutput(() => {
          const choice = response.choices[0];
          if (choice?.finish_reason !== "stop" || !choice.message.content) throw new Error("Incomplete character profile");
          return decodeCharacterProfile(choice.message.content, naming, allowedPersonaKeys, editFields ?? undefined);
        });

        const output = {
          ...generated,
          gender: resolveGeneratedAgentGender(generated, requestedGender),
        };
        // The model cannot rewrite unrelated populated fields, even if it returns them.
        if (editFields && existingProfile) {
          for (const field of CHARACTER_FIELDS) {
            if (!editFields.includes(field) && !(field === "name" && explicitName)) {
              const original = existingProfile[field];
              if (typeof original === "string") Object.assign(output, { [field]: original });
              else if (field === "strategyStyle" || field === "werewolfStrategyStyle") Object.assign(output, { [field]: "" });
            }
          }
        }
        return output;
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof GenerationAdmissionError) return c.json({ error: err.message, code: err.code, contacts:generationContacts, requestId }, err.status);
      generationFailure(c, err);
      if (err instanceof APIConnectionTimeoutError) return c.json({ error: "Character generation took too long. Your draft is unchanged—please try again.", requestId }, 504);
      return c.json({ error: "AI generation failed", requestId }, 502);
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/agent-profiles/quota — active roster limit & entitlement status
  // -------------------------------------------------------------------------

  app.get("/api/agent-profiles/quota", requireAuth(db), async (c) => {
    const user = c.get("user");
    c.header("Cache-Control", "private, no-store");
    const quota = await resolveUserAgentRosterQuota(db, user.id);
    return c.json(quota);
  });

  // -------------------------------------------------------------------------
  // POST /api/agent-profiles — create a new agent profile
  // -------------------------------------------------------------------------

  app.post("/api/agent-profiles", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles");
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const user = c.get("user");
    try {
      const publicBaseUrl = new URL(c.req.url).origin;
      if (!isUuid(body.creationRequestId)) {
        return c.json({ error: "creationRequestId must be a UUID." }, 400);
      }
      const avatarGenerationRequestId = typeof body.avatarGenerationRequestId === "string"
        ? body.avatarGenerationRequestId
        : undefined;
      const result = await createOwnedAgentProfile(db, {
        userId: user.id,
        publicBaseUrl,
        avatarChangeSource: "web_upload",
        posthogSessionId: requestPosthogSessionId(c.req.raw.headers, body.posthogSessionId),
        ...(avatarGenerationRequestId && { avatarGenerationRequestId }),
      }, {
        modelPreference: body.modelPreference,
        acceptedMaxFrontierAnchor: body.acceptedMaxFrontierAnchor,
        voiceId: body.voiceId,
        entryIntent: body.entryIntent,
        name: body.name,
        backstory: body.backstory,
        personality: body.personality,
        strategyStyle: body.strategyStyle,
        werewolfStrategyStyle: body.werewolfStrategyStyle,
        personaKey: body.personaKey,
        gender: body.gender,
        avatarUrl: body.avatarUrl,
        fullBodyReferenceUrl: body.fullBodyReferenceUrl,
        performanceInstructions: body.performanceInstructions,
        visualDesign: body.visualDesign,
        portraitCrop: body.portraitCrop,
        headPosition: body.headPosition,
        submissionId: body.submissionId,
        expectedContentRevisionId: body.expectedContentRevisionId,
        creationRequestId: body.creationRequestId,
      });
      return c.json({ ...playerSafeAgentProfile(result.profile), receipt: result.receipt }, 201);
    } catch (error) {
      if (error instanceof AgentProfileManagementError) {
        return agentProfileErrorResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/agent-profiles — list current user's agent profiles
  // -------------------------------------------------------------------------

  app.get("/api/agent-profiles", requireAuth(db), async (c) => {
    const user = c.get("user");
    c.header("Cache-Control", "private, no-store");

    const profiles = await db
      .select()
      .from(schema.agentProfiles)
      .where(and(eq(schema.agentProfiles.userId, user.id), isNull(schema.agentProfiles.archivedAt)))
      .orderBy(desc(schema.agentProfiles.createdAt), asc(schema.agentProfiles.id));

    const activityRequest = agentCollectionActivity(db, profiles);
    const [transparentArtwork, activity, submittedArtwork] = await Promise.all([
      readAgentTransparentArtwork(db, profiles),
      activityRequest,
      activityRequest.then(activity => readSubmittedAgentArtwork(db,
        profiles.filter(profile => activity.get(profile.id)?.reviewState === "reviewing"),
      )),
    ]);
    return c.json(profiles.map((profile) => {
      const transparent = transparentArtwork.get(profile.id);
      return {
        transparentBodyUrl: transparent?.bodyUrl ?? null,
        transparentAvatarUrl: transparent?.avatarUrl ?? null,
        submittedArtwork: submittedArtwork.get(profile.id) ?? null,
        ...playerSafeAgentProfile(profile),
        ...activity.get(profile.id),
        profileHref: ownedAgentPublicHref(profile, user.walletAddress),
      };
    }));
  });

  // Recover an Agent after creation committed but its response was lost.
  app.get("/api/agent-profiles/creation-requests/:id", requireAuth(db), async (c) => {
    const creationRequestId = c.req.param("id");
    if (!isUuid(creationRequestId)) {
      return c.json({ error: "creationRequestId must be a UUID." }, 400);
    }
    const user = c.get("user");
    const profile = (await db.select().from(schema.agentProfiles).where(and(
      eq(schema.agentProfiles.userId, user.id),
      eq(schema.agentProfiles.creationRequestId, creationRequestId),
    )).limit(1))[0];
    if (!profile) return c.json({ error: "Agent creation request not found" }, 404);
    return c.json({
      ...playerSafeAgentProfile(profile),
    });
  });

  // -------------------------------------------------------------------------
  // GET /api/agent-profiles/:id — get a single agent profile
  // -------------------------------------------------------------------------

  app.get("/api/agent-profiles/:id", requireAuth(db), async (c) => {
    const user = c.get("user");
    const profileId = c.req.param("id");

    const profile = (await db
      .select()
      .from(schema.agentProfiles)
      .where(
        and(
          eq(schema.agentProfiles.id, profileId),
          eq(schema.agentProfiles.userId, user.id),
        ),
      ))[0];

    if (!profile) {
      return c.json({ error: "Agent profile not found" }, 404);
    }

    const [transparentArtwork, ownerContent] = await Promise.all([
      readAgentTransparentArtwork(db, [profile]),
      readOwnerContent(db, profile),
    ]);
    const transparent = transparentArtwork.get(profile.id);
    return c.json({
      ...playerSafeAgentProfile(profile),
      transparentBodyUrl: transparent?.bodyUrl ?? null,
      transparentAvatarUrl: transparent?.avatarUrl ?? null,
      profileHref: ownedAgentPublicHref(profile, user.walletAddress),
      ownerContent,
    });
  });

  // -------------------------------------------------------------------------
  // PATCH /api/agent-profiles/:id — update an agent profile
  // -------------------------------------------------------------------------

  app.patch("/api/agent-profiles/:id", requireAuth(db), async (c) => {
    const user = c.get("user");
    const profileId = c.req.param("id");

    const body = await parseJsonBody(c, "PATCH /api/agent-profiles/:id");
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    try {
      const result = await updateOwnedAgentProfile(db, {
        userId: user.id,
        publicBaseUrl: new URL(c.req.url).origin,
        avatarChangeSource: "web_manual_update",
        posthogSessionId: requestPosthogSessionId(c.req.raw.headers, body.posthogSessionId),
        ...(typeof body.avatarGenerationRequestId === "string" && {
          avatarGenerationRequestId: body.avatarGenerationRequestId,
        }),
      }, profileId, {
        modelPreference: body.modelPreference,
        acceptedMaxFrontierAnchor: body.acceptedMaxFrontierAnchor,
        voiceId: body.voiceId,
        entryIntent: body.entryIntent,
        name: body.name,
        backstory: body.backstory,
        personality: body.personality,
        strategyStyle: body.strategyStyle,
        werewolfStrategyStyle: body.werewolfStrategyStyle,
        personaKey: body.personaKey,
        gender: body.gender,
        avatarUrl: body.avatarUrl,
        fullBodyReferenceUrl: body.fullBodyReferenceUrl,
        performanceInstructions: body.performanceInstructions,
        visualDesign: body.visualDesign,
        portraitCrop: body.portraitCrop,
        headPosition: body.headPosition,
        submissionId: body.submissionId,
        expectedContentRevisionId: body.expectedContentRevisionId,
        sourceReviewId: body.sourceReviewId,
        expectedRevisionId: body.expectedRevisionId,
      });
      return c.json({
        ...playerSafeAgentProfile(result.profile),
        statsReset: false,
        receipt: result.receipt,
      });
    } catch (error) {
      if (error instanceof AgentProfileManagementError) {
        return agentProfileErrorResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // DELETE /api/agent-profiles/:id — delete an agent profile
  // -------------------------------------------------------------------------

  app.delete("/api/agent-profiles/:id", requireAuth(db), async (c) => {
    const user = c.get("user");
    const profileId = c.req.param("id");
    const result = await archiveOwnedAgentProfile(db, user.id, profileId);

    if (result === "not-found") return c.json({ error: "Agent profile not found" }, 404);
    if (result === "active-game") {
      return c.json({
        error: "An agent in a waiting or active game cannot be archived.",
        code: "active_game_exists",
      }, 409);
    }
    if (result === "standing") {
      return c.json({
        error: "Leave Daily Free or switch agents before archiving this agent.",
        code: "daily_free_entry_exists",
      }, 409);
    }
    if (result === "rated") {
      return c.json({
        error: "Agents with rated competition history cannot be archived because producer season records still reference them.",
        code: "rated_history_exists",
      }, 409);
    }

    return c.json({ archived: true });
  });

  return app;
}

export function resolveGeneratedAgentGender(generated: {
  gender?: unknown;
  backstory?: string;
  personality?: string;
  strategyStyle?: string;
}, requestedGender?: AgentGender): AgentGender {
  if (requestedGender) return requestedGender;
  if (isAgentGender(generated.gender)) return generated.gender;

  throw new Error("Structured gender is required");
}

// The authenticated user has already passed the owner deletion check.
function ownedAgentPublicHref(profile: typeof schema.agentProfiles.$inferSelect, walletAddress: string | null) {
  return !isImportedSyntheticPlayer(walletAddress) && hasEligibleAgentContent(profile)
    ? `/agents/${encodeURIComponent(profile.id)}`
    : null;
}

function playerSafeAgentProfile(profile: typeof schema.agentProfiles.$inferSelect) {
  const {
    currentRevisionId: _currentRevisionId,
    creationRequestId: _creationRequestId,
    creationPayloadFingerprint: _creationPayloadFingerprint,
    ...safe
  } = profile;
  return { ...safe, profileRevisionId: _currentRevisionId };
}

function isUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function agentProfileErrorResponse(
  c: Context<AuthEnv>,
  error: AgentProfileManagementError,
): Response {
  const body = {
    code: error.code,
    error: error.message,
    retryable: error.retryable,
    ...(error.details && { details: error.details }),
  };
  if (error.statusCode === 403) return c.json(body, 403);
  if (error.statusCode === 404) return c.json(body, 404);
  if (error.statusCode === 409) return c.json(body, 409);
  return c.json(body, 400);
}
