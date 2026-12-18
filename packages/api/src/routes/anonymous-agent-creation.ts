import { createHash } from "node:crypto";
import { generationFailure } from "../middleware/request-diagnostics.js";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { CHARACTER_FIELDS, type CharacterField } from "@influence/engine/agent-creation-assistant";
import { isAgentCreationTraitId, type AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import {
  consumeCloudFixedWindowRateLimit,
  isCloudRateLimitsActive,
  readCloudAnonymousAllowance,
} from "../lib/aws-dynamodb-rate-limits.js";
import { resolveAgentCreationLlm } from "../lib/openai-budget-generation-llm.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { validateAuthenticatedHumanSession } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import {
  generateAnonymousCreationTurn,
  generateAnonymousVisualDesign,
  type AnonymousCreationInput,
  type AnonymousVisualDesignInput,
} from "../services/anonymous-agent-creation.js";
import {
  ANONYMOUS_FREE_TURN_LIMIT,
  AnonymousPoolBusyError,
  readAnonymousAllowance,
  runAnonymousText,
} from "../services/anonymous-text-usage.js";
import { GenerationAdmissionError } from "../services/generation-admission-error.js";
import {
  readOccupiedAgentNamesProjectionZeroDb,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { readOrIssueAnonymousVisitor } from "../services/provider-safety-id.js";
import {
  CAMPAIGN_COOKIE,
  createLocalDevAnonymousProofDigest,
  hasActiveCampaignSessionZeroDb,
  HUMAN_SESSION_COOKIE,
  isLocalDevTurnstileDisabled,
  mintSignedHumanSession,
  SignupAdmissionError,
  verifyAnonymousCreationHuman,
  verifySignedAnonymousProof,
  verifySignedHumanSession,
} from "../services/signup-admission.js";
import { textProviderAttempts } from "../services/text-provider-attempts.js";

export interface AnonymousAgentCreationRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  getDatabaseWakeStatus?: () => { db: "warm" | "waking" | "cold" };
  verifyAnonymousHuman?: (token: string) => Promise<string>;
  generateVisualDesign?: typeof generateAnonymousVisualDesign;
  store?: PublicProjectionStore;
  nowMs?: () => number;
}

const WARM_RATE_WINDOW_MS = 60_000;
const WARM_VIEWER_RATE_LIMIT = 10;
const WARM_INGRESS_RATE_LIMIT = 600;
const PROOF_PRESENTATION_WINDOW_MS = 5 * 60_000;
const PROOF_PRESENTATION_LIMIT = 6;
const VISUAL_PREPASS_WINDOW_MS = 20 * 60_000;
const VISUAL_PREPASS_LIMIT_PER_SESSION = 3;
const MAX_LOCAL_BUCKETS = 4_096;

class AnonymousHumanRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number) {}

  async take(key: string, limit: number, windowMs: number): Promise<number | null> {
    const now = this.now();
    const cloudResult = await consumeCloudFixedWindowRateLimit(
      { key: `anon:${key}`, limit, windowMs },
      { nowMs: now },
    );
    if (cloudResult) {
      return cloudResult.allowed ? null : cloudResult.retryAfterSeconds;
    }
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.prune(now);
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= limit) {
      return Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000));
    }
    bucket.count += 1;
    return null;
  }

  private prune(now: number): void {
    if (this.buckets.size < MAX_LOCAL_BUCKETS) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    while (this.buckets.size >= MAX_LOCAL_BUCKETS) {
      const oldest = this.buckets.keys().next().value as string | undefined;
      if (!oldest) break;
      this.buckets.delete(oldest);
    }
  }
}

type AnonymousCreationEnv = {
  Bindings: {
    clientAddress?: string;
  };
};

function requestPeerBucket(c: Context<AnonymousCreationEnv>): string {
  // Peer address is supplied by Bun (never caller-controlled forwarding headers).
  // Behind ingress this acts as a bounded aggregate circuit breaker that header rotation cannot bypass.
  const source = c.env?.clientAddress?.trim() || "ingress";
  return createHash("sha256").update(`anon-warm:${source}`).digest("hex").slice(0, 32);
}

function requestCloudFrontViewerBucket(c: Context<AnonymousCreationEnv>): string | null {
  // CloudFront overwrites `CloudFront-Viewer-Address` (`<ip>:<port>`) at the edge when enabled.
  const raw = c.req.header("cloudfront-viewer-address")?.trim();
  if (!raw) return null;
  const lastColon = raw.lastIndexOf(":");
  const ip = lastColon > 0 ? raw.slice(0, lastColon).trim() : raw;
  if (!ip) return null;
  return createHash("sha256").update(`anon-viewer:${ip}`).digest("hex").slice(0, 32);
}

function setHumanSessionCookie(c: Context<AnonymousCreationEnv>, token: string, maxAgeSeconds: number) {
  setCookie(c, HUMAN_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: process.env.NODE_ENV === "production" || new URL(c.req.url).protocol === "https:",
    path: "/api",
    maxAge: maxAgeSeconds,
  });
}

function translateHumanVerificationError(error: unknown): never {
  if (error instanceof SignupAdmissionError) {
    if (error.code === "SIGNUP_VERIFICATION_UNAVAILABLE") {
      throw new GenerationAdmissionError(
        "human_verification_unavailable",
        "Human verification is temporarily unavailable. Try again.",
        503,
      );
    }
    throw new GenerationAdmissionError(
      "human_verification_required",
      "Complete a fresh human verification.",
      403,
    );
  }
  throw error;
}

function validateOptionalDraft(raw: unknown): Partial<Record<CharacterField, string>> | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const out: Partial<Record<CharacterField, string>> = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (!(CHARACTER_FIELDS as readonly string[]).includes(key)) return null;
    if (typeof value !== "string" || value.length > 12_000) return null;
    out[key as CharacterField] = value;
  }
  return out;
}

export function createAnonymousAgentCreationRoutes(
  db: DrizzleDB,
  generate = generateAnonymousCreationTurn,
  options: AnonymousAgentCreationRoutesOptions = {},
) {
  const app = new Hono<AnonymousCreationEnv>();
  const nowMs = options.nowMs ?? (() => Date.now());
  const rateLimiter = new AnonymousHumanRateLimiter(nowMs);
  const verifyRawToken = options.verifyAnonymousHuman ?? verifyAnonymousCreationHuman;
  const runVisualDesign = options.generateVisualDesign ?? generateAnonymousVisualDesign;
  const storeOptions = options.store ? { store: options.store } : {};

  app.use("/api/agent-profiles/anonymous", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.use("/api/agent-profiles/anonymous/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof GenerationAdmissionError) {
      if (error instanceof AnonymousPoolBusyError) c.header("Retry-After", String(error.retryAfterSeconds));
      return c.json(
        {
          error: error.message,
          code: error.code,
          ...(error instanceof AnonymousPoolBusyError ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
        },
        error.status,
      );
    }
    generationFailure(c, error);
    return c.json({ error: "The House couldn't finish this preview. Your text is still here. Try again later." }, 502);
  });

  app.get("/api/agent-profiles/anonymous", async c => {
    try {
      const visitor = await readOrIssueAnonymousVisitor(c);
      const humanSession = verifySignedHumanSession(
        getCookie(c, HUMAN_SESSION_COOKIE),
        visitor.visitorHash,
        nowMs(),
      );
      const cloud = await readCloudAnonymousAllowance(visitor.visitorHash, {
        limit: ANONYMOUS_FREE_TURN_LIMIT,
        nowMs: nowMs(),
      });
      if (cloud) {
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json({ ...cloud, humanSessionValid: Boolean(humanSession) });
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(DATABASE_STATE_HEADER, dbState);
      const allowance = await readAnonymousAllowance(db, visitor.visitorHash, nowMs());
      return c.json({ ...allowance, humanSessionValid: Boolean(humanSession) });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  async function enforcePreVerificationLimits(c: Context<AnonymousCreationEnv>): Promise<Response | null> {
    const viewerBucket = requestCloudFrontViewerBucket(c);
    if (viewerBucket) {
      const viewerRetryAfter = await rateLimiter.take(
        `viewer:${viewerBucket}`,
        WARM_VIEWER_RATE_LIMIT,
        WARM_RATE_WINDOW_MS,
      );
      if (viewerRetryAfter !== null) {
        c.header("Retry-After", String(viewerRetryAfter));
        return c.json({ error: "Too many verification attempts. Try again shortly.", code: "rate_limited" }, 429);
      }
    }
    const ingressRetryAfter = await rateLimiter.take(
      `warm:${requestPeerBucket(c)}`,
      WARM_INGRESS_RATE_LIMIT,
      WARM_RATE_WINDOW_MS,
    );
    if (ingressRetryAfter !== null) {
      c.header("Retry-After", String(ingressRetryAfter));
      return c.json({ error: "Too many verification attempts. Try again shortly.", code: "rate_limited" }, 429);
    }
    return null;
  }

  /**
   * Verifies Cloudflare Turnstile once and issues a 20-minute signed HttpOnly
   * `house_human_session` cookie covering Turns 1-3, the Act II visual-design
   * pre-pass, and 1 account signup. Intentionally zero-DB (never wakes Aurora).
   */
  app.post("/api/agent-profiles/anonymous/warm", async c => {
    const rawBody = await parseJsonBody(c, "POST /api/agent-profiles/anonymous/warm");
    if (!rawBody || Array.isArray(rawBody)) {
      return c.json({ error: "Invalid request" }, 400);
    }
    const keys = Object.keys(rawBody);
    if (keys.length !== 1 || keys[0] !== "turnstileToken") {
      return c.json({ error: "Invalid request" }, 400);
    }
    const rawToken = rawBody.turnstileToken;
    if (
      typeof rawToken !== "string"
      || rawToken.length === 0
      || rawToken.length > 2048
      || rawToken.startsWith("hap1.")
      || rawToken.startsWith("hsp1.")
      || rawToken.startsWith("hhs1.")
    ) {
      throw new GenerationAdmissionError(
        "human_verification_required",
        "Complete human verification to start creating.",
        403,
      );
    }
    const limited = await enforcePreVerificationLimits(c);
    if (limited) return limited;
    let proofDigest: string;
    try {
      proofDigest = await verifyRawToken(rawToken);
    } catch (error) {
      translateHumanVerificationError(error);
    }
    const visitor = await readOrIssueAnonymousVisitor(c);
    let session: { token: string; expiresAtMs: number; maxAgeSeconds: number };
    try {
      session = mintSignedHumanSession(proofDigest, visitor.visitorHash, nowMs());
    } catch (error) {
      translateHumanVerificationError(error);
    }
    setHumanSessionCookie(c, session.token, session.maxAgeSeconds);
    c.header(DATABASE_STATE_HEADER, "bypassed");
    const currentDbStatus = options.getDatabaseWakeStatus?.().db ?? "warm";
    return c.json({
      verified: true,
      anonymousProof: session.token,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      db: currentDbStatus,
    });
  });

  app.post("/api/agent-profiles/anonymous", async c => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/anonymous");
    const keys = body && !Array.isArray(body) ? Object.keys(body) : [];
    const allowedKeys = keys.every(
      key =>
        key === "message"
        || key === "creationTraitIds"
        || key === "turnstileToken"
        || key === "history"
        || key === "draft"
        || key === "sections"
        || key === "stage"
        || key === "continuationToken",
    );
    const hasValidTurnstileField =
      !body
      || body.turnstileToken === undefined
      || (typeof body.turnstileToken === "string" && body.turnstileToken.length <= 2048);
    const hasValidHistory =
      !body
      || body.history === undefined
      || (
        Array.isArray(body.history)
        && body.history.length <= 12
        && body.history.every((item: unknown) => typeof item === "string" && item.length <= 2000)
      );
    const hasValidSections =
      !body
      || body.sections === undefined
      || (
        Array.isArray(body.sections)
        && body.sections.length <= CHARACTER_FIELDS.length
        && body.sections.every((item: unknown) => typeof item === "string" && (CHARACTER_FIELDS as readonly string[]).includes(item))
        && new Set(body.sections).size === body.sections.length
      );
    const hasValidStage =
      !body
      || body.stage === undefined
      || body.stage === "soul"
      || body.stage === "full";
    const hasValidContinuationToken =
      !body
      || body.continuationToken === undefined
      || (typeof body.continuationToken === "string" && body.continuationToken.length > 0 && body.continuationToken.length <= 128);
    const validatedDraft = body ? validateOptionalDraft(body.draft) : null;
    if (
      !body
      || !allowedKeys
      || !hasValidTurnstileField
      || !hasValidHistory
      || !hasValidSections
      || !hasValidStage
      || !hasValidContinuationToken
      || validatedDraft === null
      || typeof body.message !== "string"
      || !body.message.trim()
      || body.message.length > 2000
      || !Array.isArray(body.creationTraitIds)
      || body.creationTraitIds.length > 12
      || body.creationTraitIds.some((id: unknown) => !isAgentCreationTraitId(id))
      || new Set(body.creationTraitIds).size !== body.creationTraitIds.length
    ) {
      return c.json({ error: "Describe a character or ask the House a question, with up to 12 valid ingredients." }, 400);
    }
    const requestKey = c.req.header("Idempotency-Key");
    if (!requestKey) return c.json({ error: "A request ID is required.", code: "invalid_request_id" }, 400);
    const config = resolveAgentCreationLlm();
    if (generate === generateAnonymousCreationTurn && !config) {
      throw new GenerationAdmissionError("generation_unavailable", "The House preview is unavailable. Try again later.", 503);
    }

    const visitor = await readOrIssueAnonymousVisitor(c);
    const rawToken = typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";
    const cookieHumanSession = verifySignedHumanSession(
      getCookie(c, HUMAN_SESSION_COOKIE),
      visitor.visitorHash,
      nowMs(),
    );

    let humanProofDigest: string;
    let consumeHumanProofOnce = false;

    if (rawToken.length > 0) {
      if (rawToken.startsWith("hsp1.")) {
        throw new GenerationAdmissionError("human_verification_required", "Complete a fresh human verification.", 403);
      }
      if (rawToken.startsWith("hhs1.")) {
        const tokenHumanSession = verifySignedHumanSession(rawToken, visitor.visitorHash, nowMs());
        if (!tokenHumanSession) {
          throw new GenerationAdmissionError("human_verification_required", "Complete a fresh human verification.", 403);
        }
        humanProofDigest = tokenHumanSession.jti;
      } else {
        let signedDigest: string | null = null;
        try {
          signedDigest = verifySignedAnonymousProof(rawToken, nowMs());
        } catch (error) {
          translateHumanVerificationError(error);
        }
        if (signedDigest !== null) {
          const proofLimited = await rateLimiter.take(
            `hap:${signedDigest.slice(0, 32)}`,
            PROOF_PRESENTATION_LIMIT,
            PROOF_PRESENTATION_WINDOW_MS,
          );
          if (proofLimited !== null) {
            throw new GenerationAdmissionError("human_verification_required", "Complete a fresh human verification.", 403);
          }
          humanProofDigest = signedDigest;
          consumeHumanProofOnce = true;
        } else {
          const limited = await enforcePreVerificationLimits(c);
          if (limited) return limited;
          try {
            humanProofDigest = await verifyRawToken(rawToken);
          } catch (error) {
            translateHumanVerificationError(error);
          }
          // Promote a fresh direct Turnstile verification into a 20-minute human session cookie.
          try {
            const minted = mintSignedHumanSession(humanProofDigest, visitor.visitorHash, nowMs());
            setHumanSessionCookie(c, minted.token, minted.maxAgeSeconds);
          } catch {
            // Non-fatal if signing secret is absent in isolated unit tests.
          }
        }
      }
    } else if (cookieHumanSession) {
      humanProofDigest = cookieHumanSession.jti;
    } else if (!options.verifyAnonymousHuman && isLocalDevTurnstileDisabled()) {
      humanProofDigest = createLocalDevAnonymousProofDigest();
    } else {
      throw new GenerationAdmissionError(
        "human_verification_required",
        "Complete human verification to start creating.",
        403,
      );
    }

    const characterPayload: AnonymousCreationInput = {
      message: body.message,
      creationTraitIds: body.creationTraitIds as AgentCreationTraitId[],
      ...(Array.isArray(body.history) && body.history.length ? { history: body.history as string[] } : {}),
      ...(validatedDraft ? { draft: validatedDraft } : {}),
      ...(Array.isArray(body.sections) && body.sections.length ? { sections: body.sections as CharacterField[] } : {}),
      ...(typeof body.continuationToken === "string" ? { continuationToken: body.continuationToken } : {}),
      stage: body.stage === "full" ? "full" : "soul",
    };
    const generateInput: AnonymousCreationInput = {
      ...characterPayload,
      ownerKey: `visitor:${visitor.visitorHash}`,
    };

    const campaignCookie = getCookie(c, CAMPAIGN_COOKIE);
    const hasCampaignSession = (await hasActiveCampaignSessionZeroDb(campaignCookie, nowMs())) === true;
    const cloudActive = isCloudRateLimitsActive();

    try {
      if (cloudActive) {
        c.header(DATABASE_STATE_HEADER, "bypassed");
        const cachedNames = await readOccupiedAgentNamesProjectionZeroDb(storeOptions).catch(() => null);
        const occupiedNames = new Set(cachedNames ?? []);
        const turn = await runAnonymousText(
          db,
          {
            visitorHash: visitor.visitorHash,
            providerSafetyId: visitor.safetyId,
            requestKey,
            model: config?.modelId ?? "test",
            payload: characterPayload,
            humanProofDigest,
            consumeHumanProofOnce,
            hasCampaignSession,
            nowMs: nowMs(),
          },
          attempt => generate(generateInput, c.req.raw.signal, attempt, occupiedNames, visitor.safetyId),
        );
        const usage = await readCloudAnonymousAllowance(visitor.visitorHash, {
          limit: ANONYMOUS_FREE_TURN_LIMIT,
          nowMs: nowMs(),
        });
        if (turn.action === "bring_to_life" && options.ensureDatabaseReady) {
          void options.ensureDatabaseReady().catch(() => {
            options.onDatabaseWakeFailure?.();
          });
        }
        return c.json({
          ...turn,
          ...(usage ? { usage } : {}),
        });
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(DATABASE_STATE_HEADER, dbState);
      const turn = await runAnonymousText(
        db,
        {
          visitorHash: visitor.visitorHash,
          providerSafetyId: visitor.safetyId,
          requestKey,
          model: config?.modelId ?? "test",
          payload: characterPayload,
          humanProofDigest,
          consumeHumanProofOnce,
          hasCampaignSession,
          nowMs: nowMs(),
        },
        async attempt => {
          const cachedNames = await readOccupiedAgentNamesProjectionZeroDb(storeOptions).catch(() => null);
          const names = cachedNames
            ? new Set(cachedNames)
            : new Set((await db.select({ name: schema.agentProfiles.name }).from(schema.agentProfiles)).map(row => row.name));
          return generate(generateInput, c.req.raw.signal, attempt, names, visitor.safetyId);
        },
      );
      const usage = await readAnonymousAllowance(db, visitor.visitorHash, nowMs());
      return c.json({ ...turn, usage });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  /**
   * Act II visual-design pre-pass.
   * Zero-DB blocking: immediately fires async Aurora DB wake in the background
   * while synthesizing `visualDesign` from the accepted Act I soul + visual tags.
   */
  app.post("/api/agent-profiles/anonymous/visual-design", async c => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/anonymous/visual-design");
    if (
      !body
      || Array.isArray(body)
      || typeof body.name !== "string"
      || !body.name.trim()
      || body.name.length > 80
      || typeof body.gender !== "string"
      || !body.gender.trim()
      || body.gender.length > 20
      || typeof body.personaKey !== "string"
      || !body.personaKey.trim()
      || body.personaKey.length > 40
      || typeof body.personality !== "string"
      || !body.personality.trim()
      || body.personality.length > 12_000
      || typeof body.backstory !== "string"
      || body.backstory.length > 12_000
      || (body.performanceInstructions !== undefined && (typeof body.performanceInstructions !== "string" || body.performanceInstructions.length > 4_000))
      || (body.existingVisualDesign !== undefined && (typeof body.existingVisualDesign !== "string" || body.existingVisualDesign.length > 8_000))
      || (body.visualNote !== undefined && (typeof body.visualNote !== "string" || body.visualNote.length > 1_400))
      || !Array.isArray(body.creationTraitIds)
      || body.creationTraitIds.length > 12
      || body.creationTraitIds.some((id: unknown) => !isAgentCreationTraitId(id))
      || new Set(body.creationTraitIds).size !== body.creationTraitIds.length
    ) {
      return c.json({ error: "Provide character details and up to 12 valid visual ingredients." }, 400);
    }

    const config = resolveAgentCreationLlm();
    if (runVisualDesign === generateAnonymousVisualDesign && !config) {
      throw new GenerationAdmissionError("generation_unavailable", "The House preview is unavailable. Try again later.", 503);
    }

    // Authorize via either a validated active Influence Bearer session or the 20-minute human session.
    const authHeader = c.req.header("Authorization");
    let safetyIdentifier: string | undefined;
    if (authHeader?.startsWith("Bearer ")) {
      if (options.ensureDatabaseReady) {
        try {
          await options.ensureDatabaseReady();
        } catch (error) {
          if (isTransientDatabaseWakeError(error)) {
            options.onDatabaseWakeFailure?.();
            return databaseWakingResponse(c, error);
          }
          throw error;
        }
      }
      const validated = await validateAuthenticatedHumanSession(db, authHeader.slice(7));
      if (!validated.ok) {
        return c.json(
          validated.code ? { error: validated.error, code: validated.code } : { error: validated.error },
          validated.status,
        );
      }
      const rateLimit = await rateLimiter.take(
        `vpre-user:${validated.user.id}`,
        10,
        VISUAL_PREPASS_WINDOW_MS,
      );
      if (rateLimit !== null) {
        c.header("Retry-After", String(rateLimit));
        return c.json({ error: "Too many visual pre-pass attempts. Try again shortly.", code: "rate_limited" }, 429);
      }
    } else {
      const visitor = await readOrIssueAnonymousVisitor(c);
      safetyIdentifier = visitor.safetyId;
      const rawToken = typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";
      const verifiedSession =
        verifySignedHumanSession(getCookie(c, HUMAN_SESSION_COOKIE), visitor.visitorHash, nowMs())
        ?? verifySignedHumanSession(rawToken, visitor.visitorHash, nowMs());
      let sessionKey: string;
      if (verifiedSession) {
        sessionKey = verifiedSession.jti;
      } else if (!options.verifyAnonymousHuman && isLocalDevTurnstileDisabled()) {
        sessionKey = visitor.visitorHash;
      } else {
        throw new GenerationAdmissionError(
          "human_verification_required",
          "Complete human verification to generate visual details.",
          403,
        );
      }
      const rateLimit = await rateLimiter.take(
        `vpre:${sessionKey.slice(0, 32)}`,
        VISUAL_PREPASS_LIMIT_PER_SESSION,
        VISUAL_PREPASS_WINDOW_MS,
      );
      if (rateLimit !== null) {
        c.header("Retry-After", String(rateLimit));
        return c.json({ error: "Too many visual pre-pass attempts. Try again shortly.", code: "rate_limited" }, 429);
      }
    }

    // Kick off Aurora DB wake asynchronously NOW while visualDesign generates & user signs up!
    const currentDbStatus = options.getDatabaseWakeStatus?.().db ?? "warm";
    if (options.ensureDatabaseReady && currentDbStatus !== "warm") {
      void options.ensureDatabaseReady().catch(() => {
        options.onDatabaseWakeFailure?.();
      });
    }

    const visualInput: AnonymousVisualDesignInput = {
      name: body.name.trim(),
      gender: body.gender.trim(),
      personaKey: body.personaKey.trim(),
      personality: body.personality.trim(),
      backstory: body.backstory.trim(),
      ...(typeof body.performanceInstructions === "string" ? { performanceInstructions: body.performanceInstructions } : {}),
      ...(typeof body.existingVisualDesign === "string" ? { existingVisualDesign: body.existingVisualDesign } : {}),
      ...(typeof body.visualNote === "string" ? { visualNote: body.visualNote } : {}),
      creationTraitIds: body.creationTraitIds as AgentCreationTraitId[],
    };

    const attempts = textProviderAttempts(2, async () => {});
    const result = await runVisualDesign(visualInput, c.req.raw.signal, attempts.attempt, safetyIdentifier);
    c.header(DATABASE_STATE_HEADER, "bypassed");
    return c.json({
      visualDesign: result.visualDesign,
      db: currentDbStatus === "warm" ? "warm" : "waking",
    });
  });

  return app;
}
