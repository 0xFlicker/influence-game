import {
  Phase,
  ProviderAttemptError,
  ProviderExecutionCoordinator,
  createProviderAdapter,
  createLlmClientFromEnv,
  executeModelInvocation,
  gameReadyCatalogEntries,
  modelCatalogEntryById,
  lmStudioTimeoutMs,
  withLocalTaskBudget,
  type LlmClientConfig,
  type ProviderAttemptOutcome,
  type ProviderAttemptRecord,
  type LlmProviderRuntime,
  type ModelInvocation,
  type ProviderProfileId,
} from "@influence/engine";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  acquireProviderHealthProbe,
  DEFAULT_PROVIDER_HEALTH_POLICY,
  completeProviderHealthProbe,
  listProviderHealth,
  type ProviderHealthProbeLease,
  type ProviderHealthStatus,
} from "./provider-health.js";

const PROVIDER_PROBE_TIMEOUT_MS = 20_000;
const PROVIDER_PROBE_INTERVAL_MS = 15_000;

export interface ProviderHealthProbeTarget {
  scopeKey: string;
  providerProfileId: ProviderProfileId;
  catalogId: string;
  modelId: string;
}

export interface ProviderHealthProbeResult {
  target: ProviderHealthProbeTarget;
  outcome: ProviderAttemptOutcome;
  status: ProviderHealthStatus;
}

export interface ProviderHealthProbeObservation {
  outcome: ProviderAttemptOutcome;
  evidence?: ProviderAttemptRecord;
}

export interface ProviderHealthProbeDependencies {
  signal?: AbortSignal;
  runProbe?: (
    target: ProviderHealthProbeTarget,
    lease: ProviderHealthProbeLease,
  ) => Promise<ProviderAttemptOutcome | ProviderHealthProbeObservation>;
  env?: NodeJS.ProcessEnv;
  createClientFromEnv?: (
    env: NodeJS.ProcessEnv,
    options: Parameters<typeof createLlmClientFromEnv>[1],
  ) => LlmClientConfig | null;
}

export async function executeProviderHealthProbe(
  db: DrizzleDB,
  input: {
    scopeKey: string;
    owner: string;
    allowBeforeCooldown: boolean;
  },
  dependencies: ProviderHealthProbeDependencies = {},
): Promise<ProviderHealthProbeResult> {
  dependencies.signal?.throwIfAborted();
  const target = await resolveProviderHealthProbeTarget(db, input.scopeKey);
  const env = dependencies.env ?? process.env;
  const lease = await acquireProviderHealthProbe(db, input, target.providerProfileId === "lm-studio"
    ? { ...DEFAULT_PROVIDER_HEALTH_POLICY, probeLeaseMs: lmStudioTimeoutMs(env) + 10_000 }
    : DEFAULT_PROVIDER_HEALTH_POLICY);
  const runProbe = dependencies.runProbe
    ?? ((candidate, currentLease) => runLiveProviderHealthProbe(
      candidate,
      currentLease,
      env,
      dependencies.createClientFromEnv ?? createLlmClientFromEnv,
      dependencies.signal,
    ));
  let observation: ProviderHealthProbeObservation;
  try {
    observation = normalizeProbeObservation(await runProbe(target, lease));
  } catch (error) {
    observation = {
      outcome: {
        kind: dependencies.signal?.aborted ? "cancellation" : "service_error",
        message: error instanceof Error ? error.message : "Provider health probe failed",
        retryable: !dependencies.signal?.aborted,
      },
    };
  }
  const status = await completeProviderHealthProbe(db, { ...lease, ...observation });
  // Settle only after durable private evidence was persisted with probe status.
  if (observation.evidence && !dependencies.runProbe) await withLocalTaskBudget({}, env).onTerminal?.(observation.evidence);
  return { target, outcome: observation.outcome, status };
}

export async function probeDueTransientProviderHealth(
  db: DrizzleDB,
  dependencies: ProviderHealthProbeDependencies = {},
): Promise<{ attempted: number; closed: number; remainedOpen: number; skipped: number }> {
  const now = Date.now();
  const due = (await listProviderHealth(db)).filter((status) => (
    status.state === "open"
    && isTransientReason(status.reason)
    && status.cooldownUntil !== null
    && Date.parse(status.cooldownUntil) <= now
  ));
  let closed = 0;
  let remainedOpen = 0;
  let skipped = 0;
  await Promise.all(due.map(async status => {
    try {
      const result = await executeProviderHealthProbe(db, {
        scopeKey: status.scopeKey,
        owner: "provider-health-runtime",
        allowBeforeCooldown: false,
      }, dependencies);
      if (result.status.state === "closed") closed += 1;
      else remainedOpen += 1;
    } catch {
      // Lease contention, a newer revision, or a concurrent operator probe is
      // expected; the durable scope remains authoritative and retryable.
      skipped += 1;
    }
  }));
  return { attempted: due.length, closed, remainedOpen, skipped };
}

export async function startProviderHealthProbeRuntime(
  db: DrizzleDB,
  options: ProviderHealthProbeDependencies & { intervalMs?: number } = {},
): Promise<{ runOnce: () => ReturnType<typeof probeDueTransientProviderHealth>; stop: () => void }> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let inFlight: ReturnType<typeof probeDueTransientProviderHealth> | null = null;
  const runOnce = () => {
    if (inFlight) return inFlight;
    const current = probeDueTransientProviderHealth(db, { ...options, signal });
    inFlight = current;
    void current.then(
      () => { if (inFlight === current) inFlight = null; },
      () => { if (inFlight === current) inFlight = null; },
    );
    return current;
  };
  const reportFailure = (error: unknown) => console.error("[provider-health] Probe sweep failed", error);
  // A local probe can take an hour; it must not block worker startup.
  void runOnce().catch(reportFailure);
  const timer = setInterval(() => {
    void runOnce().catch(reportFailure);
  }, options.intervalMs ?? PROVIDER_PROBE_INTERVAL_MS);
  timer.unref();
  return { runOnce, stop: () => { clearInterval(timer); controller.abort(); } };
}

async function resolveProviderHealthProbeTarget(
  db: DrizzleDB,
  scopeKey: string,
): Promise<ProviderHealthProbeTarget> {
  const health = (await db.select().from(schema.providerHealthStates)
    .where(eq(schema.providerHealthStates.scopeKey, scopeKey)))[0];
  if (!health) throw new Error("Provider health scope was not found");
  const lastAttempt = health.lastAttemptId
    ? (await db.select({
        catalogId: schema.providerCallAttempts.catalogId,
        modelId: schema.providerCallAttempts.modelName,
      }).from(schema.providerCallAttempts)
        .where(eq(schema.providerCallAttempts.id, health.lastAttemptId)))[0]
    : undefined;
  const catalogId = health.catalogId
    ?? lastAttempt?.catalogId
    ?? gameReadyCatalogEntries().find(
      (entry) => entry.providerProfileId === health.providerProfileId,
    )?.id;
  if (!catalogId) throw new Error(`No probe model is available for ${health.providerProfileId}`);
  const catalog = modelCatalogEntryById(catalogId);
  if (!catalog || catalog.providerProfileId !== health.providerProfileId) {
    throw new Error(`Provider health probe model ${catalogId} is unavailable`);
  }
  return {
    scopeKey,
    providerProfileId: catalog.providerProfileId,
    catalogId,
    modelId: lastAttempt?.modelId ?? catalog.modelId,
  };
}

async function runLiveProviderHealthProbe(
  target: ProviderHealthProbeTarget,
  lease: ProviderHealthProbeLease,
  env: NodeJS.ProcessEnv,
  createClient: NonNullable<ProviderHealthProbeDependencies["createClientFromEnv"]>,
  signal?: AbortSignal,
): Promise<ProviderHealthProbeObservation> {
  const invocation: ModelInvocation = {
    messages: [{ role: "user", content: "Reply with OK." }],
    result: { kind: "text" },
    // Thinking models need room for reasoning before their visible OK.
    outputTokenLimit: ["meta-muse", "lm-studio", "anthropic", "google"].includes(target.providerProfileId) ? 2_048 : 16,
  };
  const config = createClient(env, {
    providerProfileId: target.providerProfileId,
    maxRetries: 0,
    timeout: target.providerProfileId === "lm-studio" ? lmStudioTimeoutMs(env) : PROVIDER_PROBE_TIMEOUT_MS,
    flexProcessing: false,
  });
  if (!config) {
    const outcome = {
      kind: "configuration",
      message: `Provider credentials are unavailable for ${target.providerProfileId}`,
      retryable: false,
    } as const;
    return {
      outcome,
      evidence: syntheticProbeEvidence(target, lease, invocation, outcome),
    };
  }
  const catalog = modelCatalogEntryById(target.catalogId);
  if (!catalog) throw new Error(`Provider health probe model ${target.catalogId} is unavailable`);
  const runtime: LlmProviderRuntime = {
    ...(target.providerProfileId === "lm-studio" && { localRequestTimeoutMs: lmStudioTimeoutMs(env) }),
    adapter: createProviderAdapter(target.providerProfileId, config.client),
    catalogId: target.catalogId,
    providerProfileId: target.providerProfileId,
    modelId: target.modelId,
    modelCapabilities: catalog.capabilities,
    reasoningPolicy: catalog.defaultReasoningPolicy,
    ...(config.openAIReasoningSummary && {
      openAIReasoningSummary: config.openAIReasoningSummary,
    }),
    ...(config.openAIServiceTier && {
      openAIServiceTier: config.openAIServiceTier,
    }),
    ...(config.googleServiceTier && {
      googleServiceTier: config.googleServiceTier,
    }),
    position: 0,
    role: "primary",
  };
  let evidence: ProviderAttemptRecord | undefined;
  const budget = withLocalTaskBudget({}, env);
  const call = new ProviderExecutionCoordinator({
    hooks: {
      onReserve: budget.onReserve,
      onTerminal: (record) => { evidence = record; },
    },
  }).startCall({
    gameId: `provider-health:${target.scopeKey}`,
    actor: { id: lease.owner, name: lease.owner, role: "system" },
    action: "provider_health_probe",
    phase: Phase.LOBBY,
    semantic: {
      version: 1,
      kind: "provider_health",
      providerProfileId: target.providerProfileId,
      revision: lease.revision,
    },
  });
  try {
    await executeModelInvocation({
      call,
      cancellationSignal: signal,
      runtimes: [runtime],
      invocation,
      maxAttempts: 1,
      validate: (response) => response.text?.trim()
        ? { status: "usable" as const, value: response }
        : {
            status: "unusable" as const,
            kind: "empty_output" as const,
            message: "Provider health probe returned no text",
            retryable: false,
          },
    });
    return { outcome: { kind: "usable" }, ...(evidence && { evidence }) };
  } catch (error) {
    if (error instanceof ProviderAttemptError) {
      return { outcome: error.outcome, evidence: evidence ?? error.record };
    }
    throw error;
  }
}

function normalizeProbeObservation(
  value: ProviderAttemptOutcome | ProviderHealthProbeObservation,
): ProviderHealthProbeObservation {
  return "outcome" in value ? value : { outcome: value };
}

function syntheticProbeEvidence(
  target: ProviderHealthProbeTarget,
  lease: ProviderHealthProbeLease,
  invocation: ModelInvocation,
  outcome: Exclude<ProviderAttemptOutcome, { kind: "usable" }>,
): ProviderAttemptRecord {
  const timestamp = new Date().toISOString();
  const preparedRequest = {
    transport: `${target.providerProfileId}.configuration`,
    providerProfileId: target.providerProfileId,
    catalogId: target.catalogId,
    model: target.modelId,
    body: invocation,
  };
  return {
    coordinate: {
      gameId: `provider-health:${target.scopeKey}`,
      actor: { id: lease.owner, name: lease.owner, role: "system" },
      action: "provider_health_probe",
      phase: Phase.LOBBY,
      semantic: {
        version: 1,
        kind: "provider_health",
        providerProfileId: target.providerProfileId,
        revision: lease.revision,
      },
    },
    attemptOrdinal: 1,
    attemptId: randomUUID(),
    preparedRequest,
    rawRequest: preparedRequest,
    startedAt: timestamp,
    completedAt: timestamp,
    latencyMs: 0,
    outcome,
    disposition: "exhausted",
    rawResponse: { body: { error: outcome.message } },
  };
}

function isTransientReason(reason: ProviderHealthStatus["reason"]): boolean {
  return reason === "service_error"
    || reason === "transport_timeout"
    || reason === "transport_error";
}
