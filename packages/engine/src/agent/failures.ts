import type { AgentResponse } from "../game-runner.types";
import { ProviderAttemptError, ProviderDeferredError, ProviderUnavailableError } from "../provider-execution";

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function logProviderFailureOrError(message: string, error: unknown): void {
  if (error instanceof ProviderDeferredError) error = error.failure;
  if (error instanceof ProviderUnavailableError) {
    console.error(message, {
      type: "provider_unavailable",
      outcome: error.outcome.kind,
      ...(error instanceof ProviderAttemptError && {
        retryable: error.outcome.retryable,
        disposition: error.record.disposition,
      }),
    });
    return;
  }
  console.error(message, error);
}

export function providerAbsentResponse(error: ProviderUnavailableError): AgentResponse {
  return {
    thinking: "",
    message: "",
    providerAbsence: {
      kind: "provider_exhausted",
      outcome: error.outcome.kind,
    },
  };
}
