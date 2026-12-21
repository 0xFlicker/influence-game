import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { normalizeProviderSafetyId } from "@influence/engine/provider-safety-id";
import { isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";
import { schema, type DrizzleDB } from "../db/index.js";
import type {
  PublicIdentityModerationOutcome,
  PublicIdentityModerationSurface,
} from "../db/schema.js";
import { consumeCloudFixedWindowRateLimit } from "../lib/aws-dynamodb-rate-limits.js";
import { SCREENING_MODERATION_MODEL } from "./agent-screening-policy.js";
import {
  createAgentScreeningProvider,
  decodeScreeningResponse,
  ScreeningFailure,
  screeningResponseMetadata,
  type ScreeningProvider,
} from "./agent-screening-provider.js";

export const PUBLIC_IDENTITY_MODERATION_REJECTED_MESSAGE = "Please pick a different name.";
export const ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE =
  "Account creation failed. Name verification is temporarily unavailable — please try again shortly.";
export const PROFILE_UPDATE_MODERATION_UNAVAILABLE_MESSAGE =
  "Could not save your name. Name verification is temporarily unavailable — please try again shortly.";

const DEFAULT_MODERATION_TIMEOUT_MS = 8_000;

export type PublicIdentityModerationVerdict =
  | { status: "allowed" }
  | {
    status: "rejected";
    flaggedCategories?: string[];
    maxCategoryScore?: number | null;
    failureReason?: string | null;
  }
  | {
    status: "unavailable";
    failureReason?: string;
    httpStatus?: number | null;
  };

export interface PublicIdentityModerationInput {
  displayName: string;
  handle: string;
  safetyIdentifier?: string | null;
}

export type PublicIdentityModerator = (
  input: PublicIdentityModerationInput,
) => Promise<PublicIdentityModerationVerdict>;

export type ModerationAvailabilityCheck = () => Promise<boolean>;

export interface PublicIdentityModerationOptions {
  apiKey?: string;
  provider?: ScreeningProvider;
  timeoutMs?: number;
}

export interface RecordPublicIdentityModerationEventInput {
  userId: string | null;
  userPublicId?: string | null;
  surface: PublicIdentityModerationSurface;
  outcome: PublicIdentityModerationOutcome;
  attemptedDisplayName?: string | null;
  attemptedHandle?: string | null;
  flaggedCategories?: string[];
  maxCategoryScore?: number | null;
  failureReason?: string | null;
  httpStatus?: number | null;
  durationMs?: number;
}

function buildPublicIdentityModerationText(input: PublicIdentityModerationInput): string {
  const spacedHandle = input.handle.replace(/-/g, " ");
  const lines = [
    `Display name: ${input.displayName}`,
    `Handle: @${input.handle}`,
  ];
  if (spacedHandle !== input.handle) {
    lines.push(`Handle words: ${spacedHandle}`);
  }
  return lines.join("\n");
}

function classifyUnavailableFailure(error: unknown): string {
  if (error instanceof ScreeningFailure) return error.code;
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  if (error instanceof Error && /timeout|abort/i.test(error.name)) return "timeout";
  return "network_error";
}

let testPublicIdentityModerator: PublicIdentityModerator | null = null;

/** Test-only override used by isolated E2E harnesses; production never sets this. */
export function setPublicIdentityModeratorForTests(
  moderator: PublicIdentityModerator | null,
): void {
  testPublicIdentityModerator = moderator;
}

/**
 * Synchronously screens a player's public display name and @handle against
 * OpenAI's omni-moderation-latest endpoint. Strictly fail-closed with no local
 * blocklist and no async moderation queue fallback.
 */
export async function moderatePublicIdentity(
  input: PublicIdentityModerationInput,
  options: PublicIdentityModerationOptions = {},
): Promise<PublicIdentityModerationVerdict> {
  if (!options.provider && testPublicIdentityModerator) {
    return testPublicIdentityModerator(input);
  }
  const explicitApiKey = options.apiKey?.trim();
  const configured = Boolean(explicitApiKey) || isOpenAIAuthConfigured();
  const provider = options.provider ?? (configured ? createAgentScreeningProvider(explicitApiKey) : null);
  if (!provider) {
    return { status: "unavailable", failureReason: "missing_api_key", httpStatus: null };
  }

  const safetyId = normalizeProviderSafetyId(input.safetyIdentifier ?? undefined);
  const request: Record<string, unknown> = {
    model: SCREENING_MODERATION_MODEL,
    ...(safetyId ? { safety_identifier: safetyId } : {}),
    input: [{ type: "text", text: buildPublicIdentityModerationText(input) }],
  };

  let lastHttpStatus: number | null = null;
  try {
    const response = await provider.invoke(
      "moderation",
      request,
      AbortSignal.timeout(options.timeoutMs ?? DEFAULT_MODERATION_TIMEOUT_MS),
    );
    lastHttpStatus = response.status;
    const metadata = screeningResponseMetadata(response);
    if (metadata.refusal) {
      return {
        status: "rejected",
        flaggedCategories: [],
        maxCategoryScore: null,
        failureReason: metadata.refusal,
      };
    }
    const decoded = decodeScreeningResponse("moderation", response, {}, []) as {
      results: Array<{
        flagged: boolean;
        categories: Record<string, boolean>;
        category_scores: Record<string, number>;
      }>;
    };
    const row = decoded.results[0];
    if (!row) {
      return { status: "unavailable", failureReason: "malformed_output", httpStatus: response.status };
    }
    const flaggedCategories = Object.entries(row.categories)
      .filter(([, flagged]) => flagged)
      .map(([category]) => category)
      .sort();
    const scores = Object.values(row.category_scores).filter((score) => Number.isFinite(score));
    const maxCategoryScore = scores.length > 0 ? Math.max(...scores) : null;
    if (row.flagged || flaggedCategories.length > 0) {
      return {
        status: "rejected",
        flaggedCategories,
        maxCategoryScore,
        failureReason: null,
      };
    }
    return { status: "allowed" };
  } catch (error) {
    if (error instanceof ScreeningFailure && error.code === "refusal") {
      return {
        status: "rejected",
        flaggedCategories: [],
        maxCategoryScore: null,
        failureReason: "refusal",
      };
    }
    return {
      status: "unavailable",
      failureReason: lastHttpStatus !== null && (lastHttpStatus < 200 || lastHttpStatus >= 300)
        ? `http_${lastHttpStatus}`
        : classifyUnavailableFailure(error),
      httpStatus: lastHttpStatus,
    };
  }
}

/**
 * Verifies that the synchronous moderation endpoint is reachable and returning
 * valid responses before allowing new account creation to commit.
 */
export async function checkPublicIdentityModerationAvailable(
  options: PublicIdentityModerationOptions = {},
): Promise<boolean> {
  const verdict = await moderatePublicIdentity(
    { displayName: "Player", handle: "player" },
    options,
  );
  return verdict.status !== "unavailable";
}

export const DEFAULT_IDENTITY_MODERATION_RATE_LIMIT = {
  limit: 10,
  windowMs: 60_000,
} as const;

const AUDIT_DEDUPE_WINDOW_MS = 60_000;
const AUDIT_RETENTION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1_000;
const AUDIT_RETENTION_MAX_ROWS = 2_000;

export class PublicIdentityModerationRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly config: { limit: number; windowMs: number } = DEFAULT_IDENTITY_MODERATION_RATE_LIMIT,
    private readonly now: () => number = Date.now,
  ) {}

  async take(userId: string): Promise<number | null> {
    const now = this.now();
    const cloudResult = await consumeCloudFixedWindowRateLimit(
      { key: `identity_mod:${userId}`, limit: this.config.limit, windowMs: this.config.windowMs },
      { nowMs: now },
    );
    if (cloudResult) {
      return cloudResult.allowed ? null : cloudResult.retryAfterSeconds;
    }
    let bucket = this.buckets.get(userId);
    if (!bucket || bucket.resetAt <= now) {
      if (this.buckets.size >= 4_096) {
        for (const [key, entry] of this.buckets) {
          if (entry.resetAt <= now) this.buckets.delete(key);
        }
        if (this.buckets.size >= 4_096) {
          const oldest = this.buckets.keys().next().value;
          if (oldest !== undefined) this.buckets.delete(oldest);
        }
      }
      bucket = { count: 0, resetAt: now + this.config.windowMs };
      this.buckets.set(userId, bucket);
    }
    if (bucket.count >= this.config.limit) {
      return Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000));
    }
    bucket.count += 1;
    return null;
  }
}

export interface RecordPublicIdentityModerationEventOptions {
  dedupeWindowMs?: number;
  maxRetainedRows?: number;
  nowMs?: number;
}

/**
 * Emits a structured CloudWatch log and best-effort persists an append-only
 * admin audit row for rejected name/handle attempts and moderation outages.
 *
 * Coalesces repeated identical rejections per account and repeated outages per
 * surface/reason within a rolling window (serialized via PostgreSQL advisory
 * lock) and enforces bounded retention so bursts cannot grow storage or logs
 * unboundedly. Never throws so fail-closed 422/503 responses are preserved.
 */
export async function recordPublicIdentityModerationEvent(
  db: Pick<DrizzleDB, "transaction">,
  event: RecordPublicIdentityModerationEventInput,
  options: RecordPublicIdentityModerationEventOptions = {},
): Promise<{ recorded: boolean }> {
  const flaggedCategories = [...new Set(event.flaggedCategories ?? [])].slice(0, 24);
  const maxCategoryScore = typeof event.maxCategoryScore === "number" && Number.isFinite(event.maxCategoryScore)
    ? Math.max(0, Math.min(1, event.maxCategoryScore))
    : null;
  const failureReason = event.failureReason?.trim().slice(0, 120) || null;
  const attemptedDisplayName = event.attemptedDisplayName?.trim().slice(0, 80) || null;
  const attemptedHandle = event.attemptedHandle?.trim().slice(0, 40) || null;
  const nowMs = options.nowMs ?? Date.now();
  const dedupeWindowMs = options.dedupeWindowMs ?? AUDIT_DEDUPE_WINDOW_MS;
  const maxRetainedRows = options.maxRetainedRows ?? AUDIT_RETENTION_MAX_ROWS;
  const nowIso = new Date(nowMs).toISOString();
  const dedupeCutoffIso = new Date(nowMs - dedupeWindowMs).toISOString();
  const retentionCutoffIso = new Date(nowMs - AUDIT_RETENTION_MAX_AGE_MS).toISOString();

  const dedupeKey = event.outcome === "unavailable"
    ? `influence:id-mod-audit:unavailable:${event.surface}:${failureReason ?? ""}`
    : `influence:id-mod-audit:rejected:${event.userId ?? "anon"}:${event.surface}:${attemptedDisplayName ?? ""}:${attemptedHandle ?? ""}`;

  let recorded = false;
  try {
    recorded = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${dedupeKey}, 0))`);

      const existing = event.outcome === "unavailable"
        ? await tx.execute<{ id: string }>(sql`
            SELECT id FROM public_identity_moderation_events
            WHERE surface = ${event.surface}
              AND outcome = 'unavailable'
              AND failure_reason IS NOT DISTINCT FROM ${failureReason}
              AND created_at >= ${dedupeCutoffIso}
            LIMIT 1
          `)
        : await tx.execute<{ id: string }>(sql`
            SELECT id FROM public_identity_moderation_events
            WHERE user_id IS NOT DISTINCT FROM ${event.userId}
              AND surface = ${event.surface}
              AND outcome = 'rejected'
              AND attempted_display_name IS NOT DISTINCT FROM ${attemptedDisplayName}
              AND attempted_handle IS NOT DISTINCT FROM ${attemptedHandle}
              AND created_at >= ${dedupeCutoffIso}
            LIMIT 1
          `);

      if (existing.length > 0) {
        return false;
      }

      await tx.insert(schema.publicIdentityModerationEvents).values({
        id: randomUUID(),
        userId: event.userId,
        surface: event.surface,
        outcome: event.outcome,
        attemptedDisplayName,
        attemptedHandle,
        flaggedCategories,
        maxCategoryScore,
        failureReason,
        createdAt: nowIso,
      });

      const pruneLock = await tx.execute<{ locked: boolean }>(sql`
        SELECT pg_try_advisory_xact_lock(hashtextextended('influence:id-mod-audit:prune', 0)) AS locked
      `);
      if (pruneLock[0]?.locked) {
        await tx.execute(sql`
          DELETE FROM public_identity_moderation_events
          WHERE created_at < ${retentionCutoffIso}
        `);
        if (maxRetainedRows > 0) {
          await tx.execute(sql`
            DELETE FROM public_identity_moderation_events
            WHERE id IN (
              SELECT id FROM public_identity_moderation_events
              ORDER BY created_at DESC, id DESC
              OFFSET ${maxRetainedRows}
            )
          `);
        }
      }
      return true;
    });
  } catch (error) {
    console.error("[identity-moderation] Failed to persist audit event", {
      surface: event.surface,
      outcome: event.outcome,
      message: error instanceof Error ? error.message : String(error),
    });
    // Still emit one structured CloudWatch log when DB persistence fails.
    recorded = true;
  }

  if (recorded) {
    console.warn(
      "[identity-moderation]",
      JSON.stringify({
        surface: event.surface,
        outcome: event.outcome,
        userPublicId: event.userPublicId ?? null,
        flaggedCategories,
        maxCategoryScore: maxCategoryScore !== null ? Number(maxCategoryScore.toFixed(4)) : null,
        failureReason,
        httpStatus: event.httpStatus ?? null,
        durationMs: event.durationMs !== undefined ? Math.max(0, Math.round(event.durationMs)) : null,
      }),
    );
  }
  return { recorded };
}
