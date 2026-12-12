import {
  createExactStructuredOutputArtifact, createLlmProviderRuntimesFromEnv, executeModelInvocation,
  gameSafetyIdentifier, ProviderExecutionCoordinator, resolveProviderManifest, withLocalTaskBudget,
  type ProviderAttemptRecord, type ProviderExecutionHooks,
} from "@influence/engine";
import {
  estimateRouteCost, isHouseModelCutoffActive, isModelRetired, modelRateCard, modelRouteMetadata,
} from "@influence/engine/model-route-metadata";
import type { DrizzleDB } from "../../../db";
import { readModelLifecycle } from "../../model-lifecycle-settings";
import { providerRequestTimeoutMs } from "../../provider-request-timeout";
import type { AuthorTask } from "./author-contract";

export const authorModel = "openai:gpt-6.1-terra";
export async function authorAvailable(db: DrizzleDB) {
  const metadata = modelRouteMetadata(authorModel);
  return !!process.env.OPENAI_API_KEY && !!metadata.rateCard && !isModelRetired(metadata.documented)
    && !isHouseModelCutoffActive((await readModelLifecycle(db)).cutoffs[authorModel]);
}

export function buildCharge({ accounting }: Pick<ProviderAttemptRecord, "accounting">) {
  if (accounting?.actualCostMicrousd !== undefined) return accounting.actualCostMicrousd / 1_000_000;
  const usage = accounting?.usage;
  const card = modelRateCard(authorModel, accounting?.effectiveServiceTier);
  if (!card || usage?.promptTokens === undefined || usage.completionTokens === undefined) return undefined;
  return estimateRouteCost(usage, card);
}

/** One paid dispatch per persisted reservation. Build receipts belong to the build, never to a game. */
export async function dispatchAuthorStep<T>(args: {
  id: string; epoch: string; attempt: number; task: AuthorTask; signal: AbortSignal;
  decode: (value: unknown) => T; hooks: Pick<ProviderExecutionHooks, "onReserve" | "onReleaseUndispatched">;
  finish: (record: ProviderAttemptRecord, value: T | undefined) => Promise<void>;
}) {
  const { id, epoch, attempt, task, signal } = args;
  const action = "puzzler.build." + task.phase;
  const runtimes = createLlmProviderRuntimesFromEnv(resolveProviderManifest([{catalogId: authorModel, reasoningPolicy: "medium"}]), process.env, {
    timeout: providerRequestTimeoutMs(process.env), openAIServiceTier: "auto", safetyIdentifier: gameSafetyIdentifier(id),
  });
  if (!runtimes?.length) throw new Error("No configured authoring model");
  let accepted: T | undefined;
  const decode = (payload: unknown) => {
    try { return { status: "valid" as const, value: args.decode(payload) }; }
    catch (error) { return { status: "invalid" as const, message: error instanceof Error ? error.message : "Invalid authoring response" }; }
  };
  const artifact = createExactStructuredOutputArtifact<unknown, T>({action, name: "puzzler_" + task.phase, schema: task.schema,
    acceptedValueUsesProviderSchema: true, decodeProviderPayload: decode, decodeAcceptedValue: decode });
  const call = new ProviderExecutionCoordinator({ hooks: withLocalTaskBudget({
    ...args.hooks, onTerminal: record => args.finish(record, record.outcome.kind === "usable" ? accepted : undefined),
  }) }).startCall({gameId: "puzzler-build:" + id, ownerEpoch: epoch, actor: {name: "Puzzler builder", role: "system"},
    action, semantic: {version: 1, kind: "puzzler_build", buildId: id, attempt} });
  await executeModelInvocation<T, T>({call, runtimes, maxAttempts: 1, cancellationSignal: signal,
    invocation: {messages: [{role: "system", content: task.system}, {role: "user", content: task.user}],
      result: {kind: "structured", artifact}, outputTokenLimit: 32768, reasoning: { effort: "medium" }},
    validate: (_outcome, value) => {
      if (!value) return {status: "unusable", kind: "malformed_output", message: "Missing authoring result"};
      accepted = value;
      return {status: "usable", value};
    },
  });
}
