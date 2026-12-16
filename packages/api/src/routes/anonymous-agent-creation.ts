import { createHash } from "node:crypto";
import { generationFailure } from "../middleware/request-diagnostics.js";
import { Hono, type Context } from "hono";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { isAgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import {
  consumeCloudFixedWindowRateLimit,
  readCloudAnonymousAllowance,
  readCloudAnonymousGlobalRetryAfterSeconds,
} from "../lib/aws-dynamodb-rate-limits.js";
import { resolveAgentCreationLlm } from "../lib/openai-budget-generation-llm.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { generateAnonymousCreationTurn, type AnonymousCreationInput } from "../services/anonymous-agent-creation.js";
import { AnonymousPoolBusyError, readAnonymousAllowance, runAnonymousText } from "../services/anonymous-text-usage.js";
import { GenerationAdmissionError } from "../services/generation-admission-error.js";
import { readOrIssueAnonymousVisitor } from "../services/provider-safety-id.js";
import {
  createLocalDevAnonymousProofDigest,
  isLocalDevTurnstileDisabled,
  mintSignedAnonymousProof,
  SignupAdmissionError,
  verifyAnonymousCreationHuman,
  verifySignedAnonymousProof,
} from "../services/signup-admission.js";

export interface AnonymousAgentCreationRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  getDatabaseWakeStatus?: () => { db: "warm" | "waking" | "cold" };
  verifyAnonymousHuman?: (token: string) => Promise<string>;
  nowMs?: () => number;
}

const WARM_RATE_WINDOW_MS = 60_000;
const WARM_VIEWER_RATE_LIMIT = 10;
const WARM_INGRESS_RATE_LIMIT = 600;
const PROOF_PRESENTATION_WINDOW_MS = 5 * 60_000;
const PROOF_PRESENTATION_LIMIT = 6;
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

export function createAnonymousAgentCreationRoutes(
  db: DrizzleDB,
  generate = generateAnonymousCreationTurn,
  options: AnonymousAgentCreationRoutesOptions = {},
) {
  const app = new Hono<AnonymousCreationEnv>();
  const nowMs = options.nowMs ?? (() => Date.now());
  const rateLimiter = new AnonymousHumanRateLimiter(nowMs);
  const verifyRawToken = options.verifyAnonymousHuman ?? verifyAnonymousCreationHuman;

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
      return c.json({ error: error.message, code: error.code,
        ...(error instanceof AnonymousPoolBusyError ? { retryAfterSeconds: error.retryAfterSeconds } : {}) }, error.status);
    }
    generationFailure(c, error);
    return c.json({ error: "The House couldn't finish this preview. Your text is still here. Try again later." }, 502);
  });
  app.get("/api/agent-profiles/anonymous", async c => {
    try {
      const visitor = await readOrIssueAnonymousVisitor(c);
      const cloud = await readCloudAnonymousAllowance(visitor.visitorHash);
      if (cloud) {
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(cloud);
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(DATABASE_STATE_HEADER, dbState);
      return c.json(await readAnonymousAllowance(db, visitor.visitorHash));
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
    if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 2048 || rawToken.startsWith("hap1.") || rawToken.startsWith("hsp1.")) {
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
    let anonymousProof: string;
    try {
      anonymousProof = mintSignedAnonymousProof(proofDigest, nowMs());
    } catch (error) {
      translateHumanVerificationError(error);
    }

    const currentDbStatus = options.getDatabaseWakeStatus?.().db ?? "warm";
    if (options.ensureDatabaseReady && currentDbStatus !== "warm") {
      void options.ensureDatabaseReady().catch(() => {
        options.onDatabaseWakeFailure?.();
      });
    }
    return c.json({
      verified: true,
      anonymousProof,
      db: currentDbStatus === "warm" ? "warm" : "waking",
    });
  });
  app.post("/api/agent-profiles/anonymous", async c => {
    const body = await parseJsonBody(c, "POST /api/agent-profiles/anonymous");
    const keys = body && !Array.isArray(body) ? Object.keys(body) : [];
    const allowedKeys = keys.every(key => key === "message" || key === "creationTraitIds" || key === "turnstileToken");
    const hasValidTurnstileField = !body || body.turnstileToken === undefined
      || (typeof body.turnstileToken === "string" && body.turnstileToken.length <= 2048);
    if (!body || !allowedKeys || !hasValidTurnstileField
      || typeof body.message !== "string" || !body.message.trim() || body.message.length > 2000
      || !Array.isArray(body.creationTraitIds) || body.creationTraitIds.length > 12 || body.creationTraitIds.some((id: unknown) => !isAgentCreationTraitId(id))
      || new Set(body.creationTraitIds).size !== body.creationTraitIds.length) {
      return c.json({ error: "Describe a character or ask the House a question, with up to 12 valid ingredients." }, 400);
    }
    const requestKey = c.req.header("Idempotency-Key");
    if (!requestKey) return c.json({ error: "A request ID is required.", code: "invalid_request_id" }, 400);
    const config = resolveAgentCreationLlm();
    // Check before consuming the anonymous allowance, human proof, or global capacity.
    if (generate === generateAnonymousCreationTurn && !config) {
      throw new GenerationAdmissionError("generation_unavailable", "The House preview is unavailable. Try again later.", 503);
    }
    const rawToken = typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";
    let humanProofDigest: string;
    if (rawToken.length > 0) {
      if (rawToken.startsWith("hsp1.")) {
        throw new GenerationAdmissionError("human_verification_required", "Complete a fresh human verification.", 403);
      }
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
      } else {
        const limited = await enforcePreVerificationLimits(c);
        if (limited) return limited;
        try {
          humanProofDigest = await verifyRawToken(rawToken);
        } catch (error) {
          translateHumanVerificationError(error);
        }
      }
    } else if (!options.verifyAnonymousHuman && isLocalDevTurnstileDisabled()) {
      humanProofDigest = createLocalDevAnonymousProofDigest();
    } else {
      throw new GenerationAdmissionError(
        "human_verification_required",
        "Complete human verification to start creating.",
        403,
      );
    }
    const characterPayload = {
      message: body.message,
      creationTraitIds: body.creationTraitIds,
    };
    const visitor = await readOrIssueAnonymousVisitor(c);
    const cloudAllowance = await readCloudAnonymousAllowance(visitor.visitorHash);
    if (cloudAllowance && !cloudAllowance.used) {
      const retryAfter = await readCloudAnonymousGlobalRetryAfterSeconds(60_000);
      if (retryAfter && retryAfter > 0) {
        throw new AnonymousPoolBusyError(retryAfter);
      }
    }
    try {
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(DATABASE_STATE_HEADER, dbState);
      return c.json(await runAnonymousText(db, { visitorHash: visitor.visitorHash, providerSafetyId: visitor.safetyId, requestKey,
        model: config?.modelId ?? "test", payload: characterPayload, humanProofDigest }, async attempt => {
        const names = await db.select({ name: schema.agentProfiles.name }).from(schema.agentProfiles);
        return generate(characterPayload as unknown as AnonymousCreationInput, c.req.raw.signal, attempt, new Set(names.map(row => row.name)), visitor.safetyId);
      }));
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });
  return app;
}
