import {
  createExactStructuredOutputArtifact, createLlmProviderRuntimesFromEnv, executeModelInvocation,
  gameSafetyIdentifier, MODEL_CATALOG, ProviderExecutionCoordinator, resolveProviderManifest, withLocalTaskBudget,
  type ModelInvocationMessage, type ProviderAttemptRecord, type ProviderExecutionHooks,
} from "@influence/engine";
import { isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";

export type AuthorInvocationImage = NonNullable<ModelInvocationMessage["images"]>[number];
import {
  estimateRouteCost, isHouseModelCutoffActive, isModelRetired, modelRateCard, modelRouteMetadata,
  type ModelRateCard,
} from "@influence/engine/model-route-metadata";
import type { DrizzleDB } from "../../../db";
import { readModelLifecycle } from "../../model-lifecycle-settings";
import { providerRequestTimeoutMs } from "../../provider-request-timeout";

export const authorModel = "openai:gpt-6.1-terra";
const OPENAI_SIX_PLUS_PATTERN = /^gpt-(?:[6-9]|\d{2,})(?:\.|-|$)/;

export const BUILD_REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type BuildReasoningEffort = (typeof BUILD_REASONING_EFFORTS)[number];

export interface BuildRoleModels {
  planning: string;
  engine: string;
  rendering: string;
  validator: string;
}

export interface BuildRoleReasoning {
  planning: BuildReasoningEffort;
  engine: BuildReasoningEffort;
  rendering: BuildReasoningEffort;
  validator: BuildReasoningEffort;
}

export function defaultBuilderReasoning(): BuildRoleReasoning {
  return {
    planning: "medium",
    engine: "medium",
    rendering: "medium",
    validator: "medium",
  };
}

export function normalizeBuilderReasoning(partial?: Partial<BuildRoleReasoning>): BuildRoleReasoning {
  const defaults = defaultBuilderReasoning();
  return {
    planning: partial?.planning ?? defaults.planning,
    engine: partial?.engine ?? defaults.engine,
    rendering: partial?.rendering ?? defaults.rendering,
    validator: partial?.validator ?? defaults.validator,
  };
}

export interface EligibleBuilderModel {
  catalogId: string;
  modelId: string;
  displayName: string;
  providerProfileId: "openai";
  rateCard: ModelRateCard;
  supportsImageInput: boolean;
}

export function isEligibleOpenAiSixPlusModelId(modelId: string): boolean {
  return OPENAI_SIX_PLUS_PATTERN.test(modelId);
}

/**
 * Filter the House model catalog to applicable OpenAI 6+ tier models only:
 * providerProfileId === "openai", major version >= 6, configured API key,
 * structured output support, rateCard present, not retired, and not cut off.
 */
export async function eligibleBuilderModels(
  db: Pick<DrizzleDB, "select">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EligibleBuilderModel[]> {
  if (!isOpenAIAuthConfigured(env)) return [];
  const lifecycle = await readModelLifecycle(db);
  const eligible: EligibleBuilderModel[] = [];
  for (const entry of MODEL_CATALOG) {
    if (entry.providerProfileId !== "openai") continue;
    if (!isEligibleOpenAiSixPlusModelId(entry.modelId)) continue;
    if (!entry.capabilities.supportsStructuredOutput) continue;
    const metadata = modelRouteMetadata(entry.id);
    if (!metadata.rateCard) continue;
    if (isModelRetired(metadata.documented)) continue;
    if (isHouseModelCutoffActive(lifecycle.cutoffs[entry.id])) continue;
    eligible.push({
      catalogId: entry.id,
      modelId: entry.modelId,
      displayName: entry.displayName,
      providerProfileId: "openai",
      rateCard: metadata.rateCard,
      supportsImageInput: entry.capabilities.supportsImageInput,
    });
  }
  return eligible;
}

function pickPreferredModel(eligible: readonly EligibleBuilderModel[], preferred: readonly string[], requireVision = false): string {
  for (const catalogId of preferred) {
    const match = eligible.find(item => item.catalogId === catalogId && (!requireVision || item.supportsImageInput));
    if (match) return match.catalogId;
  }
  if (requireVision) {
    const vision = eligible.find(item => item.supportsImageInput);
    if (vision) return vision.catalogId;
  }
  return eligible[0]!.catalogId;
}

export function defaultBuilderModels(eligible: readonly EligibleBuilderModel[]): BuildRoleModels | null {
  if (!eligible.length) return null;
  return {
    planning: pickPreferredModel(eligible, ["openai:gpt-6.1-terra", "openai:gpt-6.2-sol", "openai:gpt-6.1-sol"]),
    engine: pickPreferredModel(eligible, ["openai:gpt-6.1-terra", "openai:gpt-6.2-astra", "openai:gpt-6.3-astra"]),
    rendering: pickPreferredModel(eligible, ["openai:gpt-6.3-astra", "openai:gpt-6.2-astra", "openai:gpt-6.1-terra"]),
    validator: pickPreferredModel(eligible, ["openai:gpt-6.2-sol", "openai:gpt-6.2-astra", "openai:gpt-6.1-terra"], true),
  };
}

export function pickSessionNamingModel(eligible: readonly EligibleBuilderModel[], fallback?: string): string | null {
  if (!eligible.length) return fallback ?? null;
  const preferred = pickPreferredModel(eligible, ["openai:gpt-6-luna", "openai:gpt-6.1-sol", "openai:gpt-6.1-terra"]);
  return preferred ?? fallback ?? eligible[0]!.catalogId;
}

export async function isBuilderModelAvailable(
  db: Pick<DrizzleDB, "select">,
  catalogId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const models = await eligibleBuilderModels(db, env);
  return models.some(model => model.catalogId === catalogId);
}

export async function authorAvailable(db: DrizzleDB) {
  return (await eligibleBuilderModels(db)).length > 0;
}

export function buildCharge({ accounting }: Pick<ProviderAttemptRecord, "accounting">, catalogId = authorModel) {
  if (accounting?.actualCostMicrousd !== undefined) return accounting.actualCostMicrousd / 1_000_000;
  const usage = accounting?.usage;
  const card = modelRateCard(catalogId, accounting?.effectiveServiceTier);
  if (!card || usage?.promptTokens === undefined || usage.completionTokens === undefined) return undefined;
  return estimateRouteCost(usage, card);
}

export interface DispatchAuthorTask {
  phase: string;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  images?: readonly AuthorInvocationImage[];
  imageTextContext?: string;
}

/** One paid dispatch per persisted reservation. Build receipts belong to the build, never to a game. */
export async function dispatchAuthorStep<T>(args: {
  id: string; epoch: string; attempt: number; task: DispatchAuthorTask; signal: AbortSignal;
  model?: string;
  reasoningEffort?: BuildReasoningEffort;
  outputTokenLimit?: number;
  decode: (value: unknown) => T; hooks: Pick<ProviderExecutionHooks, "onReserve" | "onReleaseUndispatched">;
  finish: (record: ProviderAttemptRecord, value: T | undefined) => Promise<void>;
}) {
  const { id, epoch, attempt, task, signal } = args;
  const catalogId = args.model ?? authorModel;
  const reasoningEffort: BuildReasoningEffort = args.reasoningEffort ?? "medium";
  const action = "puzzler.build." + task.phase;
  const runtimes = createLlmProviderRuntimesFromEnv(resolveProviderManifest([{catalogId, reasoningPolicy: reasoningEffort}]), process.env, {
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
  const metadata = modelRouteMetadata(catalogId);
  const attachImages = Boolean(task.images?.length && metadata.documented?.inputImages);
  await executeModelInvocation<T, T>({call, runtimes, maxAttempts: 1, cancellationSignal: signal,
    invocation: {
      messages: [
        { role: "system", content: task.system },
        {
          role: "user",
          content: task.user,
          ...(attachImages ? { images: task.images } : {}),
          ...(task.imageTextContext ? { imageTextContext: task.imageTextContext } : {}),
        },
      ],
      result: {kind: "structured", artifact}, outputTokenLimit: args.outputTokenLimit ?? 32768, reasoning: { effort: reasoningEffort },
    },
    validate: (_outcome, value) => {
      if (!value) return {status: "unusable", kind: "malformed_output", message: "Missing authoring result"};
      accepted = value;
      return {status: "usable", value};
    },
  });
}

const sessionTitleSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title"],
  properties: {
    title: { type: "string", minLength: 2, maxLength: 60 },
  },
};

/**
 * Lightweight, best-effort inference step to assign a crisp 2–5 word session title
 * instead of displaying a raw truncated prompt snippet in the builder dropdown.
 */
export async function inferBuildSessionTitle(args: {
  id: string;
  epoch: string;
  brief: string;
  seatCount: number;
  baseTitle?: string;
  model: string;
  signal: AbortSignal;
}): Promise<{ title: string; record: ProviderAttemptRecord; costUsd?: number } | null> {
  const { id, epoch, brief, seatCount, baseTitle, model, signal } = args;
  let capturedRecord: ProviderAttemptRecord | undefined;
  let capturedTitle: string | undefined;
  try {
    await dispatchAuthorStep<{ title: string }>({
      id,
      epoch,
      attempt: 1,
      model,
      reasoningEffort: "low",
      outputTokenLimit: 512,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      task: {
        phase: "naming",
        system: "You name Puzzler game-authoring sessions for an operator dashboard. Return a concise, distinctive 2–5 word Title Case name (no quotes, no trailing punctuation, max 50 characters) summarizing the game concept or revision. Never echo raw instructions verbatim.",
        user: JSON.stringify({
          seatCount,
          ...(baseTitle ? { revisingGame: baseTitle } : {}),
          brief: brief.slice(0, 1500),
        }),
        schema: sessionTitleSchema,
      },
      decode: payload => {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("Expected object with title");
        }
        const raw = (payload as Record<string, unknown>).title;
        if (typeof raw !== "string") throw new Error("Expected string title");
        const clean = raw.replace(/[\r\n]+/g, " ").replace(/^["'“”]+|["'“”]+$/g, "").trim().slice(0, 60);
        if (clean.length < 2) throw new Error("Title too short");
        return { title: clean };
      },
      hooks: {
        onReserve: async () => {},
        onReleaseUndispatched: async () => {},
      },
      finish: async (record, value) => {
        capturedRecord = record;
        if (value?.title) capturedTitle = value.title;
      },
    });
  } catch {
    return null;
  }
  if (!capturedTitle || !capturedRecord) return null;
  return {
    title: capturedTitle,
    record: capturedRecord,
    costUsd: buildCharge(capturedRecord, model),
  };
}
