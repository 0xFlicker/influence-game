import { randomUUID } from "node:crypto";
import { normalizeProviderSafetyId } from "@influence/engine/provider-safety-id";
import { schema, type DrizzleDB } from "../db/index.js";
import type {
  PublicIdentityModerationOutcome,
  PublicIdentityModerationSurface,
} from "../db/schema.js";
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

/**
 * Synchronously screens a player's public display name and @handle against
 * OpenAI's omni-moderation-latest endpoint. Strictly fail-closed with no local
 * blocklist and no async moderation queue fallback.
 */
export async function moderatePublicIdentity(
  input: PublicIdentityModerationInput,
  options: PublicIdentityModerationOptions = {},
): Promise<PublicIdentityModerationVerdict> {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY?.trim();
  const provider = options.provider ?? (apiKey ? createAgentScreeningProvider(apiKey) : null);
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

/**
 * Emits a structured CloudWatch log and best-effort persists an append-only
 * admin audit row for rejected name/handle attempts and moderation outages.
 * Never throws so fail-closed 422/503 responses are never masked by audit I/O.
 */
export async function recordPublicIdentityModerationEvent(
  db: Pick<DrizzleDB, "insert">,
  event: RecordPublicIdentityModerationEventInput,
): Promise<void> {
  const flaggedCategories = [...new Set(event.flaggedCategories ?? [])].slice(0, 24);
  const maxCategoryScore = typeof event.maxCategoryScore === "number" && Number.isFinite(event.maxCategoryScore)
    ? Math.max(0, Math.min(1, event.maxCategoryScore))
    : null;
  const failureReason = event.failureReason?.trim().slice(0, 120) || null;
  const attemptedDisplayName = event.attemptedDisplayName?.trim().slice(0, 80) || null;
  const attemptedHandle = event.attemptedHandle?.trim().slice(0, 40) || null;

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

  try {
    await db.insert(schema.publicIdentityModerationEvents).values({
      id: randomUUID(),
      userId: event.userId,
      surface: event.surface,
      outcome: event.outcome,
      attemptedDisplayName,
      attemptedHandle,
      flaggedCategories,
      maxCategoryScore,
      failureReason,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[identity-moderation] Failed to persist audit event", {
      surface: event.surface,
      outcome: event.outcome,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
