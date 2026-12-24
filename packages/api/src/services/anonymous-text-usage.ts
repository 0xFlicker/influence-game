import { loadPayloads, storeFields } from "./payload-storage.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  claimCloudAnonymousRequest,
  completeCloudAnonymousRequest,
  consumeCloudFixedWindowRateLimit,
  decrementCloudAnonymousVisitorCount,
  incrementCloudAnonymousVisitorCount,
  isCloudRateLimitsActive,
  readCloudAnonymousAllowance,
} from "../lib/aws-dynamodb-rate-limits.js";
import { GenerationAdmissionError } from "./generation-admission-error.js";
import { sha256StableJson } from "./stable-hash.js";
import { textProviderAttempts, type TextProviderAttempt } from "./text-provider-attempts.js";

export const ANONYMOUS_FREE_TURN_LIMIT = 3;
export const ANONYMOUS_ALLOWANCE_WINDOW_DAYS = 30;
export const ANONYMOUS_ALLOWANCE_WINDOW_MS = ANONYMOUS_ALLOWANCE_WINDOW_DAYS * 24 * 60 * 60 * 1_000;
export const ANONYMOUS_REQUEST_REPLAY_TTL_MS = 15 * 60 * 1_000;
const ANONYMOUS_PREVIEW_RATE_WINDOW_MS = 60_000;
export const ANONYMOUS_GLOBAL_PREVIEW_LIMIT = 25;
export const ANONYMOUS_CAMPAIGN_PREVIEW_LIMIT = 60;

export interface AnonymousAllowance {
  used: boolean;
  count: number;
  limit: number;
  remaining: number;
}

export class AnonymousPoolBusyError extends GenerationAdmissionError {
  constructor(public readonly retryAfterSeconds: number) {
    super("anonymous_pool_busy", "The free House preview is busy. Create an account or try again later.", 429);
  }
}

function buildAllowance(count: number, limit = ANONYMOUS_FREE_TURN_LIMIT): AnonymousAllowance {
  const safeCount = Math.max(0, Math.floor(count));
  const remaining = Math.max(0, limit - safeCount);
  return {
    used: remaining === 0,
    count: safeCount,
    limit,
    remaining,
  };
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveAnonymousGlobalLimit(): number {
  return parsePositiveIntEnv(process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN, ANONYMOUS_GLOBAL_PREVIEW_LIMIT);
}

export function resolveAnonymousCampaignLimit(): number {
  return parsePositiveIntEnv(process.env.ANONYMOUS_PREVIEW_CAMPAIGN_LIMIT_PER_MIN, ANONYMOUS_CAMPAIGN_PREVIEW_LIMIT);
}

function timestampMs(value: string | Date): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/** Cookie identities are opaque browser identities, not verified people. */
export async function readAnonymousAllowance(
  db: DrizzleDB,
  visitorHash: string,
  nowMs = Date.now(),
): Promise<AnonymousAllowance> {
  const cloud = await readCloudAnonymousAllowance(visitorHash, {
    limit: ANONYMOUS_FREE_TURN_LIMIT,
    nowMs,
  });
  if (cloud) return cloud;
  const cutoffMs = nowMs - ANONYMOUS_ALLOWANCE_WINDOW_MS;
  const rows = await db
    .select({ state: schema.anonymousTextOperations.state, createdAt: schema.anonymousTextOperations.createdAt })
    .from(schema.anonymousTextOperations)
    .where(eq(schema.anonymousTextOperations.visitorHash, visitorHash));
  const activeCount = rows.filter(
    (row) => row.state !== "failed" && timestampMs(row.createdAt) > cutoffMs,
  ).length;
  return buildAllowance(activeCount);
}

/**
 * Up to 3 successful previews per browser within a rolling 30-day window.
 * Uses DynamoDB (zero-DB) when cloud rate limits are configured, and falls back
 * to a serialized PostgreSQL transaction in local dev/test environments.
 */
export async function runAnonymousText<T>(
  db: DrizzleDB,
  input: {
    visitorHash: string;
    providerSafetyId?: string;
    requestKey: string;
    model: string;
    payload: unknown;
    humanProofDigest?: string;
    consumeHumanProofOnce?: boolean;
    hasCampaignSession?: boolean;
    nowMs?: number;
  },
  run: (attempt: TextProviderAttempt) => Promise<T>,
): Promise<T> {
  if (!/^[\w:-]{1,160}$/.test(input.requestKey)) {
    throw new GenerationAdmissionError("invalid_request_id", "A valid request ID is required.", 400);
  }
  const nowMs = input.nowMs ?? Date.now();
  const inputHash = sha256StableJson(input.payload);

  // Zero-DB cloud path: DynamoDB handles idempotency, rate limiting, and 3-turn budget.
  if (isCloudRateLimitsActive()) {
    const claimed = await claimCloudAnonymousRequest(
      input.visitorHash,
      input.requestKey,
      inputHash,
      ANONYMOUS_REQUEST_REPLAY_TTL_MS,
      { nowMs },
    );
    if (claimed) {
      if (claimed.status === "conflict") {
        throw new GenerationAdmissionError("request_conflict", "This request ID belongs to different input.");
      }
      if (claimed.status === "replay") {
        return JSON.parse(claimed.resultJson) as T;
      }
      if (claimed.status === "failed") {
        throw new GenerationAdmissionError("generation_failed", "The previous preview failed. You can try again later.");
      }
      if (claimed.status === "in_flight") {
        throw new GenerationAdmissionError("anonymous_signup_required", "Your free preview is already in progress. Create an account to continue.", 403);
      }

      const bucketKey = input.hasCampaignSession ? "anon:campaign:preview" : "anon:global:preview";
      const bucketLimit = input.hasCampaignSession
        ? resolveAnonymousCampaignLimit()
        : resolveAnonymousGlobalLimit();
      const rateResult = await consumeCloudFixedWindowRateLimit(
        { key: bucketKey, limit: bucketLimit, windowMs: ANONYMOUS_PREVIEW_RATE_WINDOW_MS },
        { nowMs },
      );
      if (rateResult && !rateResult.allowed) {
        await completeCloudAnonymousRequest(
          input.visitorHash,
          input.requestKey,
          "failed",
          undefined,
          ANONYMOUS_REQUEST_REPLAY_TTL_MS,
          { nowMs, metadata: { failedBeforeDispatch: true, createdAt: new Date(nowMs).toISOString() } },
        ).catch(() => {});
        throw new AnonymousPoolBusyError(rateResult.retryAfterSeconds);
      }

      const allowance = await incrementCloudAnonymousVisitorCount(
        input.visitorHash,
        ANONYMOUS_FREE_TURN_LIMIT,
        ANONYMOUS_ALLOWANCE_WINDOW_MS,
        { nowMs },
      );
      if (allowance && !allowance.allowed) {
        await completeCloudAnonymousRequest(
          input.visitorHash,
          input.requestKey,
          "failed",
          undefined,
          ANONYMOUS_REQUEST_REPLAY_TTL_MS,
          { nowMs, metadata: { failedBeforeDispatch: true, createdAt: new Date(nowMs).toISOString() } },
        ).catch(() => {});
        throw new GenerationAdmissionError(
          "anonymous_signup_required",
          `You've used your ${ANONYMOUS_FREE_TURN_LIMIT} free House messages. Create a free account to keep shaping your character and generate their image.`,
          403,
        );
      }

      let latestUsage: { promptTokens?: number; completionTokens?: number; estimatedCostMicrousd?: number | null } = {};
      const startedAtIso = new Date(nowMs).toISOString();
      try {
        await completeCloudAnonymousRequest(
          input.visitorHash,
          input.requestKey,
          "dispatched",
          undefined,
          ANONYMOUS_REQUEST_REPLAY_TTL_MS,
          { nowMs, metadata: { model: input.model, createdAt: startedAtIso } },
        );
      } catch {
        await decrementCloudAnonymousVisitorCount(input.visitorHash, { nowMs }).catch(() => {});
        await completeCloudAnonymousRequest(
          input.visitorHash,
          input.requestKey,
          "failed",
          undefined,
          ANONYMOUS_REQUEST_REPLAY_TTL_MS,
          { nowMs, metadata: { failedBeforeDispatch: true, createdAt: startedAtIso } },
        ).catch(() => {});
        throw new GenerationAdmissionError(
          "admission_unavailable",
          "The free House preview is temporarily unavailable. Try again shortly.",
          503,
        );
      }
      const attempts = textProviderAttempts(2, async (usage) => {
        latestUsage = {
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          estimatedCostMicrousd: usage.estimatedCostMicrousd,
        };
      });
      try {
        const result = await run(attempts.attempt);
        await completeCloudAnonymousRequest(
          input.visitorHash,
          input.requestKey,
          "succeeded",
          JSON.stringify(result),
          ANONYMOUS_REQUEST_REPLAY_TTL_MS,
          {
            nowMs,
            metadata: {
              model: input.model,
              promptTokens: latestUsage.promptTokens ?? null,
              completionTokens: latestUsage.completionTokens ?? null,
              estimatedCostMicrousd: latestUsage.estimatedCostMicrousd ?? null,
              createdAt: startedAtIso,
            },
          },
        ).catch(() => {});
        return result;
      } catch (error) {
        const state = attempts.uncertain ? "uncertain" : "failed";
        await completeCloudAnonymousRequest(
          input.visitorHash,
          input.requestKey,
          state,
          undefined,
          ANONYMOUS_REQUEST_REPLAY_TTL_MS,
          {
            nowMs,
            metadata: {
              model: input.model,
              promptTokens: latestUsage.promptTokens ?? null,
              completionTokens: latestUsage.completionTokens ?? null,
              estimatedCostMicrousd: latestUsage.estimatedCostMicrousd ?? null,
              createdAt: startedAtIso,
            },
          },
        ).catch(() => {});
        if (state === "failed") {
          await decrementCloudAnonymousVisitorCount(input.visitorHash, { nowMs }).catch(() => {});
        }
        throw error;
      }
    }
  }

  // PostgreSQL fallback path (local dev and Postgres-backed API tests).
  const table = schema.anonymousTextOperations;
  const globalLimit = input.hasCampaignSession
    ? resolveAnonymousCampaignLimit()
    : resolveAnonymousGlobalLimit();
  const admission = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('inference:anonymous'))`);
    const rows = await loadPayloads(tx.select().from(table).where(eq(table.visitorHash, input.visitorHash)));
    const prior = rows.find(row => row.requestKey === input.requestKey);
    if (prior) {
      if (prior.inputHash !== inputHash) throw new GenerationAdmissionError("request_conflict", "This request ID belongs to different input.");
      if (prior.state === "succeeded") return { replay: true as const, value: prior.result as T };
      if (prior.state === "failed") throw new GenerationAdmissionError("generation_failed", "The previous preview failed. You can try again later.");
      throw new GenerationAdmissionError("anonymous_signup_required", "Your free preview is already in progress. Create an account to continue.", 403);
    }
    const windowCutoffMs = nowMs - ANONYMOUS_ALLOWANCE_WINDOW_MS;
    const recentVisitorTurns = rows.filter(
      row => row.state !== "failed" && timestampMs(row.createdAt) > windowCutoffMs,
    ).length;
    if (recentVisitorTurns >= ANONYMOUS_FREE_TURN_LIMIT) {
      throw new GenerationAdmissionError(
        "anonymous_signup_required",
        `You've used your ${ANONYMOUS_FREE_TURN_LIMIT} free House messages. Create a free account to keep shaping your character and generate their image.`,
        403,
      );
    }
    const recent = await tx.execute<{ recent_count: string; retry_after: number | null }>(sql`
      SELECT
        count(*)::text AS recent_count,
        ceil(extract(epoch FROM min(created_at) + interval '1 minute' - clock_timestamp()))::int AS retry_after
      FROM anonymous_text_operations
      WHERE created_at > clock_timestamp() - interval '1 minute'
    `);
    const recentCount = Number(recent[0]?.recent_count ?? "0");
    if (recentCount >= globalLimit) {
      throw new AnonymousPoolBusyError(Math.max(1, recent[0]?.retry_after ?? 1));
    }
    if (input.humanProofDigest && input.consumeHumanProofOnce) {
      const scopedDigest = createHash("sha256").update(`anon_create:${input.humanProofDigest}`).digest("hex");
      await tx.execute(sql`DELETE FROM signup_human_proofs WHERE expires_at <= clock_timestamp()`);
      const [proof] = await tx.execute(sql`INSERT INTO signup_human_proofs (digest, expires_at)
        VALUES (${scopedDigest}, clock_timestamp() + interval '10 minutes') ON CONFLICT DO NOTHING RETURNING digest`);
      if (!proof) {
        throw new GenerationAdmissionError("human_verification_required", "Complete a fresh human verification.", 403);
      }
    }
    const id = randomUUID();
    await tx.insert(table).values(await storeFields({ id, visitorHash: input.visitorHash,
      ...(input.providerSafetyId ? { providerSafetyId: input.providerSafetyId } : {}),
      requestKey: input.requestKey, inputHash,
      model: input.model, state: "dispatched", createdAt: sql`clock_timestamp()` }, {"result":"json-gzip"}));
    return { replay: false as const, id };
  });
  if (admission.replay) return admission.value;
  const attempts = textProviderAttempts(2, async usage => {
    await db.update(table).set(usage).where(eq(table.id, admission.id));
  });
  try {
    const result = await run(attempts.attempt);
    await db.update(table).set(await storeFields({ state: "succeeded", result, completedAt: sql`clock_timestamp()` }, {"result":"json-gzip"})).where(and(eq(table.id, admission.id), eq(table.state, "dispatched")));
    return result;
  } catch (error) {
    const state = attempts.uncertain ? "uncertain" : "failed";
    await db.update(table).set(await storeFields({ state, completedAt: state === "failed" ? sql`clock_timestamp()` : null }, {"result":"json-gzip"})).where(eq(table.id, admission.id));
    throw error;
  }
}
