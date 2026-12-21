import {readGameFollowContext} from '../services/game-follow-context.js';
import {renderExecutionConfig,studioRenderEnabled,renderWorkerDigest,type RenderExecution} from "@influence/engine/render-execution-config";
import {orderProductionRender} from "../services/production-render-order.js";
import {decodeRenderInput,renderFile} from "@influence/engine/render-job";
import {createRenderJob,renderJobView,RenderJobError} from "../services/render-jobs.js";
import {fireAndForgetAsyncJob} from "../services/cloud-job-dispatcher.js";
import {HouseInspectionError} from '../services/house-game-access.js';
import {productionEditorial} from "../services/production-editorial.js";
import {completeProductionSource as completeSource, ProductionEditorialInputError} from "../services/production-editorial-source.js";
import {resumeLiveAudio,LiveAudioBlocked} from "../services/audio-live.js";
import {readAudioPublication, readPublishedAudioBytes} from "../services/audio-publication.js";
import {audioBytesResponse} from "./audio.js";
import { previewAudioTrack, queueAudioBackfill, queueSparseAudioGenerate, retryAudioTrack, AudioTrackConflict } from "../services/audio-tracks.js";
import {
  activateAudioClipTake,
  enqueueAudioClipRetake,
  readAudioClipTakes,
} from "../services/audio-clip-retake.js";
import {
  enqueueBatchVisuals,
  enqueueStudioMedia,
  planStudioMedia,
  StudioMediaPlanConflictError,
} from "../services/production-media-planner.js";
import { isGeminiAudioDeliveryMode, type GeminiAudioDeliveryMode } from "../services/audio-provider.js";
import {Hono} from "hono";
import {createMiddleware} from "hono/factory";
import {operatorInspectionGameFilter} from "../services/game-visibility";
import {and,eq,or} from "drizzle-orm";
import {resolveProductionMomentIds,type ProductionCatalog} from "@influence/engine/production-moments";
import {decodeProductionExport} from "@influence/engine/production-moments/export";
import {
  decodeAudioClipActivateRequest,
  decodeAudioClipRetakeRequest,
  decodeBatchVisualEnqueueRequest,
  decodeBulkMomentAnnotationRequest,
  decodeSparseAudioGenerateRequest,
  decodeStudioMediaEnqueueRequest,
  decodeStudioMediaPlanRequest,
  type BulkMomentAnnotationRequest,
  type MomentAnnotationRecord,
} from "@influence/engine/production-studio-contracts";
import {isValidStudioSessionId} from "@influence/engine/credit-metering";
import {schema,type DrizzleDB} from "../db/index.js";
import {getPermissionsForUser} from "../db/rbac.js";
import {requireAuth,type AuthEnv} from "../middleware/auth.js";
import {
  assertOperatorCreditHeadroom,
  CreditAccountPausedError,
  CreditMeteringInputError,
  estimateRenderOrderQuote,
  extractStudioSessionId,
  InsufficientCreditsError,
  readStudioSessionSpend,
  renderJobHoldKey,
  reserveCreditHold,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";
import {AnnotationConflict,BulkAnnotationConflict,BulkAnnotationRaceError,bulkPatchMomentAnnotations,decodeAnnotationReplacement,readMomentAnnotations,replaceMomentAnnotation} from "../services/production-annotations.js";
import {decodeInfluenceProductionSnapshot,invalidateInfluenceProductionSnapshotCache,readInfluenceProductionSource,InfluenceProductionSourceError} from "../services/influence-production-source.js";
import {decodeWerewolfProductionSnapshot,readWerewolfProductionSource,readWerewolfProductionMedia,readWerewolfProductionCharacter} from "../services/werewolf-production-source.js";
import {decodePuzzlerProductionSnapshot,readPuzzlerProductionSource,readPuzzlerProductionMedia,PuzzlerProductionSourceError} from "../services/puzzler/production-source.js";
import {readProductionScenes,readProductionScene} from "../services/production-scenes.js";
import {readProductionRecovery} from "../services/production-recovery.js";
import {parseProductionTasksQuery,ProductionTasksInputError,readProductionTasks} from "../services/production-tasks.js";
import {
  DiaryHighlightCurationError,
  DiaryHighlightRevisionConflict,
  publishDiaryHighlightRevision,
  readDiaryHighlightCurationState,
  runHouseDiaryHighlightBackfill,
} from "../services/diary-highlight-publications.js";
import {ReplayVisualError} from "../services/visual-replay-production.js";
import {WerewolfGameError} from "../services/werewolf-games.js";

import {freezeProductionSelection,validateProductionSelection,StudioInputError} from "../services/production-export-selection.js";
function object(value:unknown):Record<string,unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new StudioInputError("Request must be an object");
  return value as Record<string,unknown>;
}
function fields(body:Record<string,unknown>,allowed:readonly string[]) {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new StudioInputError("Unsupported request field");
}
function parseSnapshot(value:string|undefined):unknown {
  if (value === undefined) return undefined;
  if (value.length > 65536) throw new StudioInputError("Source snapshot is too large");
  try {return JSON.parse(value);} catch {throw new StudioInputError("Invalid source snapshot JSON");}
}
function position(value:string|undefined):number|undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new StudioInputError("Invalid source page position");
  return Number(value);
}
function bodyPosition(value:unknown):number|undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new StudioInputError("Invalid source page position");
  return value;
}
const SOURCE_FIELDS = ["audience","thinking","snapshot","fromCursor","limit","afterSequence","offset","catalogOffset","thoughtOffset","visualOffset","refreshPublished"] as const;
function options(body:Record<string,unknown>):{audience:"public"|"mystery"|"omniscient";thinking:boolean} {
  const audience = body.audience;
  if (audience !== "public" && audience !== "mystery" && audience !== "omniscient") throw new StudioInputError("Invalid source audience");
  if (typeof body.thinking !== "boolean") throw new StudioInputError("Source requires a boolean thinking option");
  return {audience,thinking:body.thinking};
}
async function kind(db:Pick<DrizzleDB,"select">,id:string) {
  const [game] = await db.select({id:schema.games.id,gameKind:schema.games.gameKind}).from(schema.games)
    .where(and(operatorInspectionGameFilter(),or(eq(schema.games.id,id),eq(schema.games.slug,id))));
  if (!game) throw new WerewolfGameError("Production game not found",404);
  return game;
}


/** Editorial operations require Producer for Influence/Werewolf and manage_competitions for Puzzler. */
export function createProductionStudioRoutes(db:DrizzleDB,config:{execution?:RenderExecution}={}) {
  const app = new Hono<AuthEnv & { Variables: { productionIsProducer: boolean; productionHasCompetitions: boolean }; Bindings: { allowAudioPreparation?: () => void } }>(),root = "/api/admin/production/games/:id";
  app.use("/api/admin/production/*",requireAuth(db),createMiddleware<AuthEnv & { Variables: { productionIsProducer: boolean; productionHasCompetitions: boolean } }>(async (c,next) => {
    c.header("Cache-Control","private, no-store");
    let roles:string[];
    let permissions:string[];
    try {
      const access = await getPermissionsForUser(db,c.get("user").id);
      roles = access.roles;
      permissions = access.permissions;
    } catch {return c.json({error:"Production authorization is temporarily unavailable"},503);}
    const isProducer = roles.includes("producer");
    const hasCompetitions = permissions.includes("manage_competitions");
    if (!isProducer && !hasCompetitions) return c.json({error:"Producer role required"},403);
    c.set("productionIsProducer", isProducer);
    c.set("productionHasCompetitions", hasCompetitions);
    await next();
  }));
  app.onError((error,c) => {
    if(error instanceof RenderJobError)return c.json({error:error.message},error.status);
    if(error instanceof HouseInspectionError)return c.json({error:error.message},error.code==='not_accessible'?404:400);
    if (error instanceof AudioTrackConflict || error instanceof LiveAudioBlocked || error instanceof StudioMediaPlanConflictError) return c.json({error:error.message},409);
    if (error instanceof BulkAnnotationConflict) return c.json(error.response,409);
    if (error instanceof DiaryHighlightRevisionConflict) return c.json({error:error.message,code:error.code,current:error.current},409);
    if (error instanceof DiaryHighlightCurationError) return c.json({error:error.message,code:error.code},error.status);
    if (error instanceof AnnotationConflict) return c.json({error:error.message,current:error.current},409);
    if (error instanceof PuzzlerProductionSourceError) return c.json({error:error.message},error.status);
    if (error instanceof InsufficientCreditsError) return c.json({error:error.message,availableMillicredits:error.availableMillicredits,requiredMillicredits:error.requiredMillicredits},402);
    if (error instanceof CreditAccountPausedError) return c.json({error:error.message},403);
    if (error instanceof CreditMeteringInputError) return c.json({error:error.message},400);
    if (error instanceof WerewolfGameError) return c.json({error:error.message},error.status);
    if (error instanceof ReplayVisualError) return c.json({error:error.message,code:error.code},error.status);
    if (error instanceof ProductionEditorialInputError || error instanceof ProductionTasksInputError || error instanceof StudioInputError || error instanceof InfluenceProductionSourceError) return c.json({error:error.message},400);
    console.error("[production-studio]",error);
    return c.json({error:"Production request failed. Refresh to check saved state."},500);
  });
  app.get("/api/admin/production/session-spend", async c => {
    fields(c.req.query(), ["sessionId"]);
    const rawSessionId = c.req.query("sessionId") ?? c.req.header(STUDIO_SESSION_ID_HEADER);
    if (!isValidStudioSessionId(rawSessionId)) {
      throw new CreditMeteringInputError("Valid sessionId UUID is required");
    }
    return c.json(await readStudioSessionSpend(db, c.get("user").id, rawSessionId));
  });
  app.get("/api/admin/production/tasks", async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    const query = parseProductionTasksQuery(c.req.query());
    const [tasksResponse, sessionSpend] = await Promise.all([
      readProductionTasks(db, query, {
        includeOrdinary: c.get("productionIsProducer"),
        includePuzzler: c.get("productionHasCompetitions"),
      }),
      studioSessionId ? readStudioSessionSpend(db, c.get("user").id, studioSessionId) : Promise.resolve(undefined),
    ]);
    return c.json(sessionSpend ? { ...tasksResponse, sessionSpend } : tasksResponse);
  });
  // This Studio API reads Influence, Werewolf, and operator-gated Puzzler sources.
  app.use(`${root}/*`, async (c, next) => {
    const game = await kind(db, c.req.param("id")!);
    if (game.gameKind === "puzzler") {
      if (!c.get("productionHasCompetitions")) {
        return c.json({error:"Competition management permission required"},403);
      }
    } else if (!c.get("productionIsProducer")) {
      return c.json({error:"Producer role required"},403);
    }
    await next();
  });
  app.post(`${root}/follow-context`,async c=>c.json(await readGameFollowContext(db,c.req.param('id'),await c.req.json())));
  app.post(`${root}/cut-preview`,async c => {
    const body=object(await c.req.json());fields(body,["audience","thinking","snapshot","recipe","music","volume","boardMode"]);
    const result=await productionEditorial(db,c.get("user").id,"preview_production_cut",{...body,gameIdOrSlug:c.req.param("id"),limit:1});
    return c.json(result,result.status === "ok" ? 200:400);
  });
  app.post(`${root}/media/plan`, async c => {
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch { throw new StudioInputError("Invalid media plan JSON"); }
    let request;
    try { request = decodeStudioMediaPlanRequest(rawBody); }
    catch (error) { throw new StudioInputError(error instanceof Error ? error.message : "Invalid media plan request"); }
    return c.json(await planStudioMedia(db, c.req.param("id"), request));
  });
  app.post(`${root}/media/enqueue`, async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch { throw new StudioInputError("Invalid media enqueue JSON"); }
    let request;
    try { request = decodeStudioMediaEnqueueRequest(rawBody); }
    catch (error) { throw new StudioInputError(error instanceof Error ? error.message : "Invalid media enqueue request"); }
    c.env?.allowAudioPreparation?.();
    return c.json(
      await enqueueStudioMedia(db, c.req.param("id"), c.get("user").id, request, {
        studioSessionId,
        isProducer: c.get("productionIsProducer"),
      }),
      202,
    );
  });
  app.post(`${root}/visual/batch`, async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch { throw new StudioInputError("Invalid batch visual JSON"); }
    let request;
    try { request = decodeBatchVisualEnqueueRequest(rawBody); }
    catch (error) { throw new StudioInputError(error instanceof Error ? error.message : "Invalid batch visual request"); }
    return c.json(
      await enqueueBatchVisuals(db, c.req.param("id"), c.get("user").id, request, {
        studioSessionId,
        isProducer: c.get("productionIsProducer"),
      }),
      202,
    );
  });
  app.post(`${root}/audio/generate`, async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch { throw new StudioInputError("Invalid audio generate JSON"); }
    let request;
    try { request = decodeSparseAudioGenerateRequest(rawBody); }
    catch (error) { throw new StudioInputError(error instanceof Error ? error.message : "Invalid audio generate request"); }
    const game = await kind(db, c.req.param("id"));
    c.env?.allowAudioPreparation?.();
    const generated = await queueSparseAudioGenerate(db, game.id, c.get("user").id, {
      requestId: request.requestId,
      coverage: request.coverage,
      momentIds: request.momentIds,
      geminiDeliveryMode: request.geminiDeliveryMode,
      studioSessionId,
      isProducer: c.get("productionIsProducer"),
    });
    if (studioSessionId) {
      const sessionSpend = await readStudioSessionSpend(db, c.get("user").id, studioSessionId);
      return c.json({ ...generated, sessionSpend }, 202);
    }
    return c.json(generated, 202);
  });
  app.get(`${root}/audio/clips/:momentId/takes`, async c => {
    const audienceValues = c.req.queries("audience");
    let audience: "public" | "mystery" | "omniscient" | undefined;
    if (audienceValues !== undefined && audienceValues.length > 0) {
      if (audienceValues.length > 1) {
        throw new StudioInputError("Ambiguous audio clip audience");
      }
      const rawAudience = audienceValues[0];
      if (rawAudience !== "public" && rawAudience !== "mystery" && rawAudience !== "omniscient") {
        throw new StudioInputError("Invalid audio clip audience");
      }
      audience = rawAudience;
    }
    return c.json(await readAudioClipTakes(db, c.req.param("id"), c.req.param("momentId"), { audience }));
  });
  app.post(`${root}/audio/clips/retake`, async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch { throw new StudioInputError("Invalid audio retake JSON"); }
    let request;
    try { request = decodeAudioClipRetakeRequest(rawBody); }
    catch (error) { throw new StudioInputError(error instanceof Error ? error.message : "Invalid audio retake request"); }
    c.env?.allowAudioPreparation?.();
    return c.json(
      await enqueueAudioClipRetake(db, c.req.param("id"), c.get("user").id, request, {
        studioSessionId,
        isProducer: c.get("productionIsProducer"),
      }),
      202,
    );
  });
  app.post(`${root}/audio/clips/:momentId/activate`, async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    let rawBody: unknown;
    try { rawBody = await c.req.json(); } catch { throw new StudioInputError("Invalid audio activate JSON"); }
    let request;
    try { request = decodeAudioClipActivateRequest(rawBody); }
    catch (error) { throw new StudioInputError(error instanceof Error ? error.message : "Invalid audio activate request"); }
    return c.json(
      await activateAudioClipTake(db, c.req.param("id"), c.req.param("momentId"), request, {
        operatorId: c.get("user").id,
        studioSessionId,
      }),
    );
  });
  app.get(`${root}/audio/manifest`, async c => {
    const access=options({audience:c.req.query("audience"),thinking:c.req.query("thinking")==="on"});
    return c.json(await readAudioPublication(db,c.req.param("id"),access.audience,access.thinking,true));
  });
  app.post(`${root}/audio/versions`, async c => {
    const body = object(await c.req.json()); fields(body,["audience","thinking","versionIds"]);
    const access = options(body);
    if (!Array.isArray(body.versionIds) || body.versionIds.length > 50000 || new Set(body.versionIds).size !== body.versionIds.length
      || body.versionIds.some(id => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))) throw new StudioInputError("Invalid frozen audio versions");
    const publication = await readAudioPublication(db,c.req.param("id"),access.audience,access.thinking,true,body.versionIds as string[]);
    if ((publication?.clips.length ?? 0) !== body.versionIds.length) throw new StudioInputError("Frozen audio version is unavailable for this audience");
    return c.json(publication);
  });
  app.get(`${root}/audio/:version`, async c => {
    const audience = c.req.query("audience"), thinking = c.req.query("thinking"), version = c.req.param("version");
    if (thinking !== "on" && thinking !== "off") throw new StudioInputError("Invalid audio thinking option");
    const access = options({audience, thinking: thinking === "on"});
    if (!/^[a-f0-9-]{36}$/.test(version)) return c.json({error:"Audio not found"},404);
    return audioBytesResponse(c, await readPublishedAudioBytes(db,c.req.param("id"),version,access.audience,access.thinking,true), { immutable: true });
  });
  app.get(`${root}/audio`, async c => {
    const game = await kind(db,c.req.param("id"));
    c.env?.allowAudioPreparation?.();
    const preview = await previewAudioTrack(db,game.id);
    return c.json({previewHash:preview.previewHash, voices:preview.voices, clipCount:preview.source.lines.length,
      characters:preview.characters, hasGeminiClips:preview.hasGeminiClips, estimateUsd:preview.estimateUsd, retryBudgetUsd:preview.retryBudgetUsd,
      estimatesByMode:preview.estimatesByMode, tracks:preview.existing,resumeOwnerEpoch:preview.resumeOwnerEpoch});
  });
  app.post(`${root}/audio`, async c => {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    const body = object(await c.req.json()); fields(body,["previewHash","geminiDeliveryMode"]);
    if (typeof body.previewHash !== "string") throw new StudioInputError("Review the audio preview before generating");
    let geminiDeliveryMode: GeminiAudioDeliveryMode | undefined;
    if (body.geminiDeliveryMode !== undefined) {
      if (!isGeminiAudioDeliveryMode(body.geminiDeliveryMode)) throw new StudioInputError("Invalid Gemini audio delivery mode");
      geminiDeliveryMode = body.geminiDeliveryMode;
    }
    const game = await kind(db,c.req.param("id"));
    c.env?.allowAudioPreparation?.();
    return c.json(
      {
        trackId: await queueAudioBackfill(db, game.id, c.get("user").id, body.previewHash, {
          geminiDeliveryMode,
          studioSessionId,
          isProducer: c.get("productionIsProducer"),
        }),
      },
      202,
    );
  });
  app.post(`${root}/audio/resume`,async c => {
    const body=object(await c.req.json());fields(body,["ownerEpoch"]);
    if (typeof body.ownerEpoch !== "string") throw new StudioInputError("Review audio recovery before resuming");
    const game=await kind(db,c.req.param("id"));
    await resumeLiveAudio(db,game.id,body.ownerEpoch);
    return c.json({resumed:true});
  });
  app.post(`${root}/audio/:track/retry`, async c => {
    const rawBody = await c.req.text();
    let geminiDeliveryMode: GeminiAudioDeliveryMode | undefined;
    if (rawBody.trim()) {
      const body = object(JSON.parse(rawBody));
      fields(body,["geminiDeliveryMode"]);
      if (body.geminiDeliveryMode !== undefined) {
        if (!isGeminiAudioDeliveryMode(body.geminiDeliveryMode)) throw new StudioInputError("Invalid Gemini audio delivery mode");
        geminiDeliveryMode = body.geminiDeliveryMode;
      }
    }
    const game = await kind(db,c.req.param("id"));
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    c.env?.allowAudioPreparation?.();
    await retryAudioTrack(db,game.id,c.req.param("track"),{
      geminiDeliveryMode,
      userId: c.get("user").id,
      studioSessionId,
      isProducer: c.get("productionIsProducer"),
    });
    return c.json({queued:true},202);
  });
  app.get(`${root}/recovery`,async c => {
    if (Object.keys(c.req.query()).some(key => !["offset","limit"].includes(key))) throw new StudioInputError("Unsupported recovery query");
    return c.json(await readProductionRecovery(db,c.req.param("id"),position(c.req.query("offset")),position(c.req.query("limit"))));
  });
  async function readSourcePage(id:string,params:{
    audience:unknown;thinking:boolean;snapshot:unknown;refreshPublished:boolean;
    fromCursor?:number;limit?:number;afterSequence?:number;offset?:number;catalogOffset?:number;thoughtOffset?:number;visualOffset?:number;
  }) {
    const game = await kind(db,id);
    if (game.gameKind === "werewolf") {
      if (params.audience !== "mystery" && params.audience !== "omniscient") throw new StudioInputError("Invalid Werewolf audience");
      const page = await readWerewolfProductionSource(db,game.id,{audience:params.audience,thinking:params.thinking,
        snapshot:params.snapshot === undefined ? undefined : decodeWerewolfProductionSnapshot(params.snapshot),
        fromCursor:params.fromCursor,limit:params.limit,refreshVisuals:params.refreshPublished});
      return {...page,annotations:await readMomentAnnotations(db,page.catalog)};
    }
    if (game.gameKind === "puzzler") {
      if (params.audience !== "public" && params.audience !== "omniscient") throw new StudioInputError("Invalid Puzzler audience");
      if (params.audience === "public" && params.thinking) throw new StudioInputError("Public Puzzler audience cannot include thinking");
      const page = await readPuzzlerProductionSource(db,game.id,{audience:params.audience,thinking:params.thinking,
        snapshot:params.snapshot === undefined ? undefined : decodePuzzlerProductionSnapshot(params.snapshot),
        offset:params.offset,limit:params.limit});
      return {...page,annotations:await readMomentAnnotations(db,page.catalog)};
    }
    if (params.audience !== "public") throw new StudioInputError("Influence uses its public audience");
    const page = await readInfluenceProductionSource(db,game.id,{
      snapshot:params.snapshot === undefined ? undefined : decodeInfluenceProductionSnapshot(params.snapshot),
      afterSequence:params.afterSequence,offset:params.offset,catalogOffset:params.catalogOffset,thoughtOffset:params.thoughtOffset,
      visualOffset:params.visualOffset,limit:params.limit,refreshVisuals:params.refreshPublished});
    return {...page,annotations:await readMomentAnnotations(db,page.catalog)};
  }
  app.get(`${root}/source`,async c => {
    const query = c.req.query();
    fields(query,SOURCE_FIELDS);
    if (query.thinking !== "on" && query.thinking !== "off") throw new StudioInputError("thinking must be on or off");
    if (query.refreshPublished !== undefined && query.refreshPublished !== "true") throw new StudioInputError("Invalid publication refresh");
    return c.json(await readSourcePage(c.req.param("id"),{
      audience:query.audience,thinking:query.thinking === "on",snapshot:parseSnapshot(query.snapshot),
      refreshPublished:query.refreshPublished === "true",fromCursor:position(query.fromCursor),limit:position(query.limit),
      afterSequence:position(query.afterSequence),offset:position(query.offset),catalogOffset:position(query.catalogOffset),
      thoughtOffset:position(query.thoughtOffset),visualOffset:position(query.visualOffset),
    }));
  });
  app.post(`${root}/source`,async c => {
    let body:Record<string,unknown>;
    try {body = object(await c.req.json());} catch {throw new StudioInputError("Invalid source request JSON");}
    fields(body,SOURCE_FIELDS);
    const access = options(body);
    if (body.refreshPublished !== undefined && typeof body.refreshPublished !== "boolean") throw new StudioInputError("Invalid publication refresh");
    return c.json(await readSourcePage(c.req.param("id"),{
      audience:access.audience,thinking:access.thinking,snapshot:body.snapshot,
      refreshPublished:body.refreshPublished === true,fromCursor:bodyPosition(body.fromCursor),limit:bodyPosition(body.limit),
      afterSequence:bodyPosition(body.afterSequence),offset:bodyPosition(body.offset),catalogOffset:bodyPosition(body.catalogOffset),
      thoughtOffset:bodyPosition(body.thoughtOffset),visualOffset:bodyPosition(body.visualOffset),
    }));
  });
  app.get(`${root}/source/media/:asset`,async c => {
    const game = await kind(db,c.req.param("id"));
    if (game.gameKind === "puzzler") {
      const snapshot = decodePuzzlerProductionSnapshot(parseSnapshot(c.req.query("snapshot")));
      const media = await readPuzzlerProductionMedia(db,game.id,c.req.param("asset"),{snapshot});
      c.header("Content-Type",media.contentType);return c.body(media.bytes);
    }
    const snapshot = decodeWerewolfProductionSnapshot(parseSnapshot(c.req.query("snapshot")));
    const media = await readWerewolfProductionMedia(db,c.req.param("id"),c.req.param("asset"),{snapshot});
    c.header("Cache-Control","private, max-age=3600, immutable");
    c.header("Content-Type",media.contentType);return c.body(media.bytes);
  });
  app.get(`${root}/source/characters/:player`,async c => {
    const snapshot = decodeWerewolfProductionSnapshot(parseSnapshot(c.req.query("snapshot")));
    const image = c.req.query("image");
    if (image !== undefined && image !== "body" && image !== "portrait") throw new StudioInputError("Invalid character image");
    const media = await readWerewolfProductionCharacter(db,c.req.param("id"),c.req.param("player"),{snapshot,image});
    c.header("Cache-Control","private, max-age=3600, immutable");
    c.header("Content-Type",media.contentType);return c.body(media.bytes);
  });
  app.post(`${root}/annotations/bulk`,async c => {
    let rawBody:unknown;
    try {rawBody = await c.req.json();} catch {throw new StudioInputError("Invalid bulk annotation JSON");}
    let request:BulkMomentAnnotationRequest;
    try {request = decodeBulkMomentAnnotationRequest(rawBody);}
    catch (error) {throw new StudioInputError(error instanceof Error ? error.message : "Invalid bulk annotation request");}
    let authorizedCatalog:ProductionCatalog|undefined;
    try {
      return c.json(await db.transaction(async tx => {
        const source = await completeSource(tx,c.req.param("id"),{snapshot:request.snapshot,audience:request.audience,thinking:request.thinking});
        const catalog = request.thinking
          ? source.catalog
          : {...source.catalog,moments:source.catalog.moments.filter(moment => moment.kind !== "thinking")};
        try {resolveProductionMomentIds(catalog,request.momentIds);}
        catch (error) {throw new StudioInputError(error instanceof Error ? error.message : "Invalid moment");}
        authorizedCatalog = catalog;
        return bulkPatchMomentAnnotations(tx,catalog,c.get("user").id,request);
      },{isolationLevel:"repeatable read"}));
    } catch (error) {
      const cause = error && typeof error === "object" && "cause" in error ? error.cause : error;
      const isSerializationFailure = Boolean(cause && typeof cause === "object" && "code" in cause && cause.code === "40001");
      if (authorizedCatalog && (error instanceof BulkAnnotationRaceError || isSerializationFailure)) {
        const catalog = authorizedCatalog;
        const subset = {...catalog,moments:catalog.moments.filter(moment => request.momentIds.includes(moment.id))};
        const currentRows = await readMomentAnnotations(db,subset);
        const byId = new Map(currentRows.map(row => [row.momentId,row]));
        const annotations:MomentAnnotationRecord[] = request.momentIds.map(momentId => byId.get(momentId) ?? {momentId,tags:{},revision:0});
        const conflictIds = error instanceof BulkAnnotationRaceError ? new Set(error.conflictedMomentIds) : new Set(request.momentIds);
        const conflicts = annotations.filter(row => conflictIds.has(row.momentId));
        throw new BulkAnnotationConflict({annotations,updatedCount:0,conflicts});
      }
      throw error;
    }
  });
  app.post(`${root}/moments/:moment/annotation`,async c => {
    let body:Record<string,unknown>;
    try {body = object(await c.req.json());} catch {throw new StudioInputError("Invalid annotation JSON");}
    fields(body,["snapshot","audience","thinking","expectedRevision","tags"]);
    let replacement:ReturnType<typeof decodeAnnotationReplacement>;
    try {replacement = decodeAnnotationReplacement({expectedRevision:body.expectedRevision,tags:body.tags});}
    catch (error) {throw new StudioInputError(error instanceof Error ? error.message : "Invalid annotation");}
    let authorizedCatalog:ProductionCatalog|undefined;
    try {
      return c.json(await db.transaction(async tx => {
        const source = await completeSource(tx,c.req.param("id"),body);
        try {resolveProductionMomentIds(source.catalog,[c.req.param("moment")]);}
        catch (error) {throw new StudioInputError(error instanceof Error ? error.message : "Invalid moment");}
        authorizedCatalog = source.catalog;
        return replaceMomentAnnotation(tx,source.catalog,c.req.param("moment"),c.get("user").id,replacement);
      },{isolationLevel:"repeatable read"}));
    } catch (error) {
      const cause = error && typeof error === "object" && "cause" in error ? error.cause : error;
      if (authorizedCatalog && cause && typeof cause === "object" && "code" in cause && cause.code === "40001") {
        const momentId = c.req.param("moment"),catalog = authorizedCatalog;
        const [current] = await readMomentAnnotations(db,{...catalog,moments:catalog.moments.filter(moment => moment.id === momentId)});
        throw new AnnotationConflict(current ?? {momentId,tags:{},revision:0});
      }
      throw error;
    }
  });
  app.post(`${root}/selection`,async c=>c.json(await freezeProductionSelection(db,c.req.param("id"),await c.req.json())));
  app.post(`${root}/selection/validate`,async c=>{
    const {descriptor}=await validateProductionSelection(db,c.req.param("id"),await c.req.json());
    return c.json({valid:true,hash:descriptor.hash,momentIds:descriptor.momentIds});
  });
  app.post(`${root}/render-orders`,async c=> {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    const body=object(await c.req.json());fields(body,["descriptor","requestKey","files"]);
    if(typeof body.requestKey!=="string"||body.files!==undefined&&!Array.isArray(body.files))throw new StudioInputError("Invalid render order");
    const view = await orderProductionRender(db,c.get("user").id,c.req.param("id"),{descriptor:body.descriptor,requestKey:body.requestKey,
      files:((body.files??[]) as unknown[]).map(renderFile)},{...config,studioSessionId});
    if (studioSessionId) {
      const sessionSpend = await readStudioSessionSpend(db, c.get("user").id, studioSessionId);
      return c.json({ ...view, sessionSpend }, 202);
    }
    return c.json(view,202);
  });
  app.post(`${root}/renders`,async c=> {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    const execution=config.execution??renderExecutionConfig();
    if(!studioRenderEnabled(execution))return c.json({error:"Cloud exports are not selected for this environment"},503);
    const body=object(await c.req.json());fields(body,["descriptor","input","requestKey"]);
    const validation=await app.request(new URL(`/api/admin/production/games/${encodeURIComponent(c.req.param("id"))}/selection/validate`,c.req.url),{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:c.req.header("Authorization") ?? ""},body:JSON.stringify(body.descriptor)});
    if(!validation.ok) return new Response(validation.body,{status:validation.status,headers:validation.headers});
    const descriptor=decodeProductionExport(body.descriptor);
    const input=body.input as Record<string,unknown>;
    if(input?.workload!=="studio-export"||input.selectionHash!==descriptor.hash||Object.hasOwn(input,"preparation")) throw new StudioInputError("Prepared bundle must match the frozen selection");
    const digest=renderWorkerDigest(execution);
    if(!digest) return c.json({error:"Render worker image has not been admitted"},503);
    const userId = c.get("user").id;
    const isProducer = c.get("productionIsProducer");
    const requestKey = typeof body.requestKey === "string" ? body.requestKey : String(body.requestKey ?? "");
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(requestKey) || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      throw new RenderJobError("Invalid render request identity", 400);
    }
    try {
      decodeRenderInput(input);
    } catch (error) {
      throw new RenderJobError(error instanceof Error ? error.message : "Invalid render input", 400);
    }
    const quote = estimateRenderOrderQuote({ momentCount: descriptor.momentIds.length, workload: "studio-export" });
    const [existingJob] = await db
      .select({ id: schema.renderJobs.id })
      .from(schema.renderJobs)
      .where(and(eq(schema.renderJobs.requestedBy, userId), eq(schema.renderJobs.requestKey, requestKey)))
      .limit(1);
    if (!existingJob) {
      await assertOperatorCreditHeadroom(db, userId, quote.maxHoldMillicredits, { isProducer });
    }
    const row = await db.transaction(async (tx) => {
      const created = await createRenderJob(tx, {
        gameId: descriptor.gameId,
        userId,
        requestKey,
        input,
        rendererDigest: digest,
      });
      if (created.state === "uploading_inputs") {
        await reserveCreditHold(tx, {
          idempotencyKey: renderJobHoldKey(created.id, created.executionId),
          userId,
          studioSessionId: studioSessionId ?? null,
          gameId: descriptor.gameId,
          operationKind: "render_export",
          targetId: created.id,
          holdMillicredits: quote.maxHoldMillicredits,
          isProducer,
          preserveExistingBillingMode: true,
        });
      }
      return created;
    });
    const view = renderJobView(row);
    if (studioSessionId) {
      const sessionSpend = await readStudioSessionSpend(db, userId, studioSessionId);
      return c.json({ ...view, sessionSpend }, 202);
    }
    return c.json(view,202);
  });
  app.post(`${root}/trailer-render`,async c=> {
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    if((config.execution??renderExecutionConfig()).targets?.trailer!=="aws-batch")return c.json({error:"Batch trailers are not selected for this environment"},503);
    const body=object(await c.req.json());fields(body,["requestKey"]);
    const digest=process.env.RENDER_JOB_WORKER_DIGEST;
    if(!digest)return c.json({error:"Render worker image has not been admitted"},503);
    const userId = c.get("user").id;
    const isProducer = c.get("productionIsProducer");
    const trailerQuote = estimateRenderOrderQuote({ workload: "trailer" });
    return c.json(await db.transaction(async tx=> {
      const [release]=await tx.select().from(schema.postgameMediaRenderRelease).where(eq(schema.postgameMediaRenderRelease.id,1)).for("update");
      if(!release)throw new RenderJobError("Renderer release has not been accepted");
      const [media]=await tx.select().from(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId,c.req.param("id"))).for("update");
      if(!media||media.status!=="queued")throw new RenderJobError("A queued canonical trailer render is required");
      const job=await createRenderJob(tx,{gameId:media.gameId,userId,requestKey:String(body.requestKey),rendererDigest:digest,
        input:{version:1,workload:"trailer",gameId:media.gameId,renderVersion:media.renderVersion}});
      if(job.state==="uploading_inputs") {
        await reserveCreditHold(tx, {
          idempotencyKey: renderJobHoldKey(job.id, job.executionId),
          userId,
          studioSessionId: studioSessionId ?? null,
          gameId: media.gameId,
          operationKind: "render_trailer",
          targetId: job.id,
          holdMillicredits: trailerQuote.maxHoldMillicredits,
          isProducer,
          preserveExistingBillingMode: true,
        });
        await tx.update(schema.renderJobs).set({state:"queued"}).where(eq(schema.renderJobs.id,job.id));
      }
      return renderJobView(job.state==="uploading_inputs"?{...job,state:"queued"}:job);
    }).then((view)=> {
      fireAndForgetAsyncJob("render_dispatch", view.id);
      return view;
    }),202);
  });
  app.get(`${root}/diary-highlights`, async c => {
    const game = await kind(db, c.req.param("id"));
    if (game.gameKind !== "influence") throw new StudioInputError("Diary Room curation is only available for Influence games");
    return c.json(await readDiaryHighlightCurationState(db, game.id));
  });
  app.post(`${root}/diary-highlights`, async c => {
    const game = await kind(db, c.req.param("id"));
    if (game.gameKind !== "influence") throw new StudioInputError("Diary Room curation is only available for Influence games");
    let body: Record<string, unknown>;
    try { body = object(await c.req.json()); } catch { throw new StudioInputError("Invalid Diary Room curation JSON"); }
    fields(body, ["expectedRevision", "exchangeKeys"]);
    if (typeof body.expectedRevision !== "number" || !Array.isArray(body.exchangeKeys) || body.exchangeKeys.some(k => typeof k !== "string")) {
      throw new StudioInputError("expectedRevision and exchangeKeys are required");
    }
    const published = await publishDiaryHighlightRevision(db, game.id, c.get("user").id, {
      expectedRevision: body.expectedRevision,
      source: "producer",
      exchangeKeys: body.exchangeKeys as string[],
    });
    invalidateInfluenceProductionSnapshotCache(game.id);
    return c.json(published);
  });
  app.post(`${root}/diary-highlights/backfill`, async c => {
    const game = await kind(db, c.req.param("id"));
    if (game.gameKind !== "influence") throw new StudioInputError("Diary Room backfill is only available for Influence games");
    let body: Record<string, unknown>;
    try { body = object(await c.req.json()); } catch { throw new StudioInputError("Invalid Diary Room backfill JSON"); }
    fields(body, ["expectedRevision", "publish"]);
    if (typeof body.expectedRevision !== "number" || (body.publish !== undefined && typeof body.publish !== "boolean")) {
      throw new StudioInputError("expectedRevision and optional boolean publish are required");
    }
    const result = await runHouseDiaryHighlightBackfill(db, game.id, c.get("user").id, {
      expectedRevision: body.expectedRevision,
      publish: body.publish === true,
    });
    if (body.publish === true) invalidateInfluenceProductionSnapshotCache(game.id);
    return c.json(result);
  });
  app.get(`${root}/scenes`,async c => {
    const game = await kind(db,c.req.param("id"));
    if (game.gameKind === "puzzler") throw new StudioInputError("Scene image repair is only available for Influence and Werewolf games");
    fields(c.req.query(),["offset","limit","audience"]);
    const audience = c.req.query("audience");
    if (audience !== "public" && audience !== "mystery" && audience !== "omniscient") throw new StudioInputError("Invalid scene audience");
    return c.json(await readProductionScenes(db,c.req.param("id"),{audience,offset:position(c.req.query("offset")),limit:position(c.req.query("limit"))}));
  });
  app.get(`${root}/scenes/:key`,async c => {
    const game = await kind(db,c.req.param("id"));
    if (game.gameKind === "puzzler") throw new StudioInputError("Scene image repair is only available for Influence and Werewolf games");
    fields(c.req.query(),["versionId","audience","offset","limit"]);
    const audience = c.req.query("audience");
    if (audience !== "public" && audience !== "mystery" && audience !== "omniscient") throw new StudioInputError("Invalid scene audience");
    return c.json(await readProductionScene(db,c.req.param("id"),c.req.param("key"),{audience,versionId:c.req.query("versionId"),offset:position(c.req.query("offset")),limit:position(c.req.query("limit"))}));
  });
  return app;
}
