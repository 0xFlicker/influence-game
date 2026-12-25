import { asc, desc, eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { loadPayloads, readJson } from "./payload-storage.js";
import {
  SCREENING_LUNA_MODEL,
  SCREENING_MODERATION_MODEL,
  SCREENING_POLICY_VERSION,
} from "./agent-screening-policy.js";
import { safeScreeningErrorCode, safeScreeningHttpStatus, screeningResponseMetadata } from "./agent-screening-provider.js";

const LEGACY_OIDC_SUMMARY_RE = /^OpenAI OIDC token exchange failed \(HTTP (\d{3})(?:: ([A-Za-z0-9_.:-]{1,64}))?\)$/;

function parseLegacyOidcSummary(raw: unknown): { httpStatus: number | null; providerCode: string | null } {
  if (typeof raw !== "string") return { httpStatus: null, providerCode: null };
  const match = LEGACY_OIDC_SUMMARY_RE.exec(raw.trim());
  if (!match) return { httpStatus: null, providerCode: null };
  return {
    httpStatus: safeScreeningHttpStatus(Number(match[1])),
    providerCode: safeScreeningErrorCode(match[2]),
  };
}

const ATTEMPT_TERMINAL_FAILURE_CODES = new Set([
  "provider_auth_failed",
  "transport_uncertain",
  "authentication",
  "configuration",
  "context_overflow",
  "request_error",
  "refusal",
  "rate_limit",
  "provider_timeout",
  "transport_timeout",
  "service_error",
  "retries_exhausted",
]);
const RETRYABLE_ATTEMPT_FAILURE_CODES = new Set([
  "rate_limit",
  "provider_timeout",
  "transport_timeout",
  "service_error",
  "retries_exhausted",
]);

/** Caller must authorize the exact review/route before reading its assessment. */
export async function readAgentScreening(db: DrizzleDB, revisionId: string) {
  const rows = await loadPayloads(
    db
      .select()
      .from(schema.agentScreenings)
      .where(eq(schema.agentScreenings.contentRevisionId, revisionId))
      .orderBy(
        desc(schema.agentScreenings.createdAt),
        desc(schema.agentScreenings.id),
      ),
  );
  const job =
    rows.find((row) => row.policyVersion === SCREENING_POLICY_VERSION) ??
    rows[0];
  if (!job) return null;
  const attempts = await db
    .select()
    .from(schema.agentScreeningAttempts)
    .where(eq(schema.agentScreeningAttempts.screeningId, job.id))
    .orderBy(
      asc(schema.agentScreeningAttempts.createdAt),
      asc(schema.agentScreeningAttempts.ordinal),
    );
  const moderation = attempts.find(
    (attempt) =>
      attempt.stage === "moderation" && attempt.outcome === "accepted",
  );
  const operations = await Promise.all(
    attempts.map(async (attempt) => {
      const envelope = attempt.response
        ? await readJson(attempt.response)
        : null;
      const evidence = envelope?.evidence as
        | {
            status?: unknown;
            body?: unknown;
            transportError?: unknown;
            errorStatus?: unknown;
            errorCode?: unknown;
          }
        | undefined;
      const metadata =
        typeof evidence?.status === "number" &&
        typeof evidence.body === "string"
          ? screeningResponseMetadata({
              status: evidence.status,
              body: evidence.body,
            })
          : (() => {
              const parsedLegacy = parseLegacyOidcSummary(evidence?.transportError);
              return {
                httpStatus: safeScreeningHttpStatus(evidence?.errorStatus) ?? parsedLegacy.httpStatus,
                providerCode: safeScreeningErrorCode(evidence?.errorCode) ?? parsedLegacy.providerCode,
                refusal: null,
              };
            })();
      return {
        stage: attempt.stage,
        ordinal: attempt.ordinal,
        outcome: attempt.outcome,
        ...metadata,
      };
    }),
  );
  let safetySignals: {
    model: string;
    flagged: boolean;
    categories: Record<string, boolean>;
    scores: Record<string, number>;
  } | null = null;
  if (moderation?.response) {
    const envelope = await readJson(moderation.response);
    const evidence = envelope.evidence as { body: string };
    const response = JSON.parse(evidence.body) as {
      model: string;
      results: {
        flagged: boolean;
        categories: Record<string, boolean>;
        category_scores: Record<string, number>;
      }[];
    };
    const result = response.results[0]!;
    safetySignals = {
      model: response.model,
      flagged: result.flagged,
      categories: result.categories,
      scores: result.category_scores,
    };
  }
  const stageOrder = { moderation: 0, luna: 1, luna_collusion: 2 } as const;
  const orderedAttempts = [...attempts].sort((a, b) => {
    const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    const stageDiff = stageOrder[a.stage] - stageOrder[b.stage];
    if (stageDiff !== 0) return stageDiff;
    return a.ordinal - b.ordinal;
  });
  const recordedModels = await Promise.all(
    orderedAttempts.map(async (attempt) => {
      const envelope = await readJson(attempt.request);
      const evidence =
        envelope?.evidence && typeof envelope.evidence === "object"
          ? (envelope.evidence as { model?: unknown })
          : null;
      if (typeof evidence?.model === "string") return evidence.model;
      return typeof envelope?.model === "string" ? envelope.model : null;
    }),
  );
  const distinctModels = [
    ...new Set(
      recordedModels.filter((model): model is string => model !== null),
    ),
  ];
  const operationByAttemptId = new Map(
    attempts.map((attempt, index) => [attempt.id, operations[index]!]),
  );
  let failureHttpStatus: number | null = null;
  let failureProviderCode: string | null = null;
  if (
    job.status === "incomplete"
    && job.failureCode !== null
    && ATTEMPT_TERMINAL_FAILURE_CODES.has(job.failureCode)
    && orderedAttempts.length > 0
  ) {
    const terminalOperation = operationByAttemptId.get(
      orderedAttempts[orderedAttempts.length - 1]!.id,
    );
    const terminalMatchesFailure = terminalOperation !== undefined && (
      terminalOperation.outcome === "failed"
      || (
        terminalOperation.outcome === "retryable"
        && RETRYABLE_ATTEMPT_FAILURE_CODES.has(job.failureCode)
        && terminalOperation.ordinal >= 3
      )
    );
    if (terminalMatchesFailure) {
      failureHttpStatus = terminalOperation.httpStatus;
      failureProviderCode = terminalOperation.providerCode;
    }
  }
  return {
    id: job.id,
    mode:
      job.policyVersion === SCREENING_POLICY_VERSION
        ? ("enforced" as const)
        : ("historical" as const),
    status: job.status,
    policyVersion: job.policyVersion,
    models:
      distinctModels.length > 0
        ? distinctModels
        : job.policyVersion === SCREENING_POLICY_VERSION
          ? [SCREENING_MODERATION_MODEL, SCREENING_LUNA_MODEL]
          : [],
    recommendation: job.recommendation,
    result: job.result,
    safetySignals,
    failureCode: job.failureCode,
    failureHttpStatus,
    failureProviderCode,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    assessmentScope: operations.some(
      (operation) => operation.stage === "luna_collusion",
    )
      ? ("collusion_only" as const)
      : ("full" as const),
    safetyRefused: operations.some((operation) => operation.refusal !== null),
    attempts: operations,
  };
}
