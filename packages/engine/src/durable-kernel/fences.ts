import type {
  ContextAdaptationDirective,
  ContextAdaptationInput,
  DurablePreemptionFence,
  SoftBudgetEvaluation,
  SoftBudgetSnapshot,
  StrictStructuredDecisionContract,
  StructuredDecisionResolution,
} from "./types";

/** Base error for restart-immutable wall-clock execution window expiry. */
export class DurableExecutionWindowError extends Error {
  constructor(message = "Durable game execution reached the end of its execution window") {
    super(message);
    this.name = "DurableExecutionWindowError";
  }
}

/** Base error for optional pre-request soft provider budget thresholds. */
export class DurableSoftBudgetError extends Error {
  readonly evaluation: SoftBudgetEvaluation;

  constructor(
    evaluation: SoftBudgetEvaluation,
    message = "Durable game provider budget threshold reached",
  ) {
    super(message);
    this.name = "DurableSoftBudgetError";
    this.evaluation = evaluation;
  }
}

/** Typed error indicating owner-lease renewal failed mid-run. */
export class DurableLeaseLostError extends Error {
  readonly causeError: unknown;

  constructor(message = "Durable game owner lease lost", causeError?: unknown) {
    super(message);
    this.name = "DurableLeaseLostError";
    this.causeError = causeError;
  }
}

/** Typed error for cooperative host shutdown / SIGTERM preemption. */
export class DurableShutdownError extends Error {
  constructor(message = "Durable game host shutdown; committed progress retained") {
    super(message);
    this.name = "DurableShutdownError";
  }
}

/** Validate a persisted Unix epoch millisecond deadline. */
export function validateExecutionDeadline(
  value: unknown,
  label = "Invalid durable execution deadline",
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(label);
  }
  return value;
}

/** Return remaining wall-clock milliseconds or throw if the window expired. */
export function assertExecutionWindowRemaining(
  deadlineMs: number,
  now = Date.now(),
  createError: () => Error = () => new DurableExecutionWindowError(),
): number {
  const remaining = deadlineMs - now;
  if (remaining <= 0) {
    throw createError();
  }
  return remaining;
}

/**
 * Evaluate a pre-request soft provider budget threshold.
 * Compares recorded actual + estimated charges against `maxProviderCostUsd`
 * before sending the next request, allowing the final admitted call to cross
 * the threshold while preserving missing cost evidence separately.
 */
export function evaluateSoftBudgetThreshold(snapshot: SoftBudgetSnapshot): SoftBudgetEvaluation {
  if (!Number.isFinite(snapshot.maxProviderCostUsd) || snapshot.maxProviderCostUsd <= 0) {
    throw new Error("Soft budget threshold must be a positive finite USD amount");
  }
  const actual = Number.isFinite(snapshot.recordedActualMicrousd)
    ? Math.max(0, snapshot.recordedActualMicrousd)
    : 0;
  const estimated = Number.isFinite(snapshot.recordedEstimatedMicrousd)
    ? Math.max(0, snapshot.recordedEstimatedMicrousd)
    : 0;
  const recordedUsd = (actual + estimated) / 1_000_000;
  const remainingUsd = Math.max(0, snapshot.maxProviderCostUsd - recordedUsd);
  const missingCostEvidenceCount = Math.max(0, Math.trunc(snapshot.missingCostEvidenceCount));

  return {
    admitted: recordedUsd < snapshot.maxProviderCostUsd,
    recordedUsd,
    remainingUsd,
    missingCostEvidenceCount,
  };
}

export function assertSoftBudgetAdmitted(
  snapshot: SoftBudgetSnapshot,
  createError?: (evaluation: SoftBudgetEvaluation) => Error,
): SoftBudgetEvaluation {
  const evaluation = evaluateSoftBudgetThreshold(snapshot);
  if (!evaluation.admitted) {
    throw createError ? createError(evaluation) : new DurableSoftBudgetError(evaluation);
  }
  return evaluation;
}

/**
 * Decide how to adapt oversized context inputs without ever failing,
 * suspending, cancelling, or marking a game repair-required solely on size.
 */
export function evaluateContextAdaptation(
  input: ContextAdaptationInput,
): ContextAdaptationDirective | null {
  const safeMax = Math.max(1, Math.trunc(input.maxInputTokens));
  const safeEst = Math.max(0, Math.trunc(input.estimatedTokens));
  const overBudget = safeEst > safeMax;
  if (!overBudget && !input.providerContextLimitHit) {
    return null;
  }

  const reason = input.providerContextLimitHit
    ? ("provider_context_limit" as const)
    : ("input_size_budget" as const);
  const targetTokens = Math.max(1, Math.floor(safeMax * 0.8));

  if (input.hasLargerContextRoute) {
    return {
      strategy: "route_larger_context",
      reason,
      targetTokens,
      preserveCanonicalAuthority: true,
      neverFailOnSizeAlone: true,
    };
  }
  if (input.allowSummarization && (input.providerContextLimitHit || safeEst > safeMax * 1.5)) {
    return {
      strategy: "summarize",
      reason,
      targetTokens,
      preserveCanonicalAuthority: true,
      neverFailOnSizeAlone: true,
    };
  }
  return {
    strategy: "compact",
    reason,
    targetTokens,
    preserveCanonicalAuthority: true,
    neverFailOnSizeAlone: true,
  };
}

/**
 * Shared strict single-JSON-value unwrapper.
 * May unwrap at most one complete JSON object/array from Markdown fences or
 * surrounding text; never repairs syntax, picks among multiple candidates,
 * invents fields, or accepts plain prose as a structured decision.
 */
function scanTopLevelJsonCandidates(
  source: string,
):
  | { readonly ok: true; readonly slices: readonly string[] }
  | { readonly ok: false; readonly code: "malformed_json"; readonly reason: string } {
  const slices: string[] = [];
  const stack: Array<"{" | "["> = [];
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (stack.length > 0) {
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{" || ch === "[") {
        stack.push(ch);
      } else if (ch === "}" || ch === "]") {
        const expected = ch === "}" ? "{" : "[";
        if (stack[stack.length - 1] !== expected) {
          return {
            ok: false,
            code: "malformed_json",
            reason: "Mismatched JSON closing delimiter",
          };
        }
        stack.pop();
        if (stack.length === 0 && start >= 0) {
          slices.push(source.slice(start, i + 1));
          start = -1;
        }
      }
    } else {
      if (ch === "{" || ch === "[") {
        start = i;
        stack.push(ch);
      } else if (ch === "}" || ch === "]") {
        return {
          ok: false,
          code: "malformed_json",
          reason: "Unmatched closing JSON delimiter",
        };
      }
    }
  }

  if (inString || stack.length > 0) {
    return {
      ok: false,
      code: "malformed_json",
      reason: "Unclosed JSON object or array",
    };
  }
  return { ok: true, slices };
}

export function decodeStrictSingleJsonValue(
  raw: unknown,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: "non_json" | "malformed_json" | "ambiguous_json"; readonly reason: string } {
  if (raw !== null && typeof raw === "object") {
    return { ok: true, value: raw };
  }
  if (typeof raw !== "string") {
    return { ok: false, code: "non_json", reason: "Model response was not a JSON string or object" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: "non_json", reason: "Model response was empty" };
  }

  // Exact JSON check first: valid JSON scalars (including quoted arrays/objects like `"[1,2]"`)
  // MUST be rejected immediately rather than falling through to prose candidate extraction.
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object") {
      return { ok: true, value: parsed };
    }
    return { ok: false, code: "non_json", reason: "Decoded JSON was a scalar, not an object or array" };
  } catch {
    // Fall through to strict scanner to unwrap at most one object/array from surrounding prose/fences.
  }

  // Check fenced JSON blocks without discarding competing candidates outside the fence.
  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fenceMatches.length > 1) {
    return { ok: false, code: "ambiguous_json", reason: "Multiple fenced JSON blocks found" };
  }

  let candidateSlices: readonly string[];
  if (fenceMatches.length === 1) {
    const match = fenceMatches[0]!;
    const matchIndex = match.index ?? 0;
    const beforeFence = trimmed.slice(0, matchIndex);
    const insideFence = match[1]!.trim();
    const afterFence = trimmed.slice(matchIndex + match[0].length);

    const beforeScan = scanTopLevelJsonCandidates(beforeFence);
    if (!beforeScan.ok) return beforeScan;
    const afterScan = scanTopLevelJsonCandidates(afterFence);
    if (!afterScan.ok) return afterScan;
    if (beforeScan.slices.length > 0 || afterScan.slices.length > 0) {
      return {
        ok: false,
        code: "ambiguous_json",
        reason: "Competing JSON candidate found outside fenced block",
      };
    }

    // Reject fenced JSON scalars (e.g. ```json\n"[1,2]"\n```) before scanning inside strings.
    try {
      const parsedInside: unknown = JSON.parse(insideFence);
      if (parsedInside !== null && typeof parsedInside === "object") {
        return { ok: true, value: parsedInside };
      }
      return { ok: false, code: "non_json", reason: "Decoded fenced JSON was a scalar, not an object or array" };
    } catch {
      // Fall through to strict scanner inside fence.
    }

    const insideScan = scanTopLevelJsonCandidates(insideFence);
    if (!insideScan.ok) return insideScan;
    candidateSlices = insideScan.slices;
  } else {
    const scanned = scanTopLevelJsonCandidates(trimmed);
    if (!scanned.ok) return scanned;
    candidateSlices = scanned.slices;
  }

  if (candidateSlices.length === 0) {
    return { ok: false, code: "non_json", reason: "No JSON object or array found in response" };
  }
  if (candidateSlices.length > 1) {
    return { ok: false, code: "ambiguous_json", reason: "Multiple JSON objects or arrays found in response" };
  }

  try {
    const parsed: unknown = JSON.parse(candidateSlices[0]!);
    if (parsed !== null && typeof parsed === "object") {
      return { ok: true, value: parsed };
    }
    return { ok: false, code: "non_json", reason: "Decoded JSON was not an object or array" };
  } catch {
    return { ok: false, code: "malformed_json", reason: "Candidate JSON failed strict parsing" };
  }
}

/**
 * Evaluate a raw model output against a `StrictStructuredDecisionContract`.
 * Enforces strict single-JSON decoding, rejects empty `{}` unless accepted by
 * validator after explicit check, and applies bounded retries before invoking
 * an explicit rules-legal fallback or failing closed.
 */
export function evaluateStructuredDecision<TOutput, TFallbackContext = unknown>(
  contract: StrictStructuredDecisionContract<TOutput, TFallbackContext>,
  rawOutput: unknown,
  attempt: number,
  maxAttempts: number,
  fallbackContext?: TFallbackContext,
): StructuredDecisionResolution<TOutput> {
  const decoded = decodeStrictSingleJsonValue(rawOutput);
  let failureCode:
    | "non_json"
    | "malformed_json"
    | "ambiguous_json"
    | "empty_object"
    | "schema_mismatch"
    | "rules_illegal";
  let failureReason: string;
  let retryable = true;

  if (!decoded.ok) {
    failureCode = decoded.code;
    failureReason = decoded.reason;
  } else {
    const isEmptyObject =
      !Array.isArray(decoded.value) &&
      Object.keys(decoded.value as Record<string, unknown>).length === 0;
    const validated = contract.validate(decoded.value);
    if (validated.ok) {
      return { status: "accepted", value: validated.value };
    }
    failureCode = isEmptyObject && validated.code === "schema_mismatch" ? "empty_object" : validated.code;
    failureReason = validated.reason;
    retryable = validated.retryable;
  }

  if (retryable && attempt < maxAttempts) {
    return {
      status: "retry",
      code: failureCode,
      reason: failureReason,
      attempt,
      maxAttempts,
    };
  }

  if (contract.onMalformed === "retry_then_fallback" && contract.legalFallback) {
    return {
      status: "fallback",
      value: contract.legalFallback(fallbackContext as TFallbackContext),
      code: failureCode,
      reason: failureReason,
    };
  }

  return {
    status: "failed",
    code: failureCode,
    reason: failureReason,
  };
}

/** Build a standard `DurablePreemptionFence` backed by an `AbortController` and lease state. */
export function createDurablePreemptionFence(options: {
  signal: AbortSignal;
  getLeaseError: () => unknown;
  isShutdownReason?: (reason: unknown) => boolean;
  isTimeoutReason?: (reason: unknown) => boolean;
}): DurablePreemptionFence {
  const isShutdownReason =
    options.isShutdownReason ?? ((reason: unknown) => reason instanceof DurableShutdownError);
  const isTimeoutReason =
    options.isTimeoutReason ?? ((reason: unknown) => reason instanceof DurableExecutionWindowError);

  return {
    signal: options.signal,
    isShutdown: () => options.signal.aborted && isShutdownReason(options.signal.reason),
    isTimeout: () => options.signal.aborted && isTimeoutReason(options.signal.reason),
    isLeaseLost: () => options.getLeaseError() !== undefined && options.getLeaseError() !== null,
    leaseError: () => options.getLeaseError(),
    throwIfFenced: () => {
      if (options.signal.aborted) {
        options.signal.throwIfAborted();
      }
      const leaseErr = options.getLeaseError();
      if (leaseErr !== undefined && leaseErr !== null) {
        throw leaseErr instanceof Error
          ? leaseErr
          : new DurableLeaseLostError(String(leaseErr), leaseErr);
      }
    },
  };
}
