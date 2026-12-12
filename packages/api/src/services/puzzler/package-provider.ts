import { and, asc, eq, sql } from "drizzle-orm";
import {
  createExactStructuredOutputArtifact, createLlmProviderRuntimesFromEnv, executeModelInvocation, gameSafetyIdentifier, ProviderExecutionCoordinator,
  type ModelInvocationMessage, type ProviderCandidateValidation,
} from "@influence/engine";
import { nativeCompetitionSchema } from "@influence/engine/competitions/provider-schema";
import { canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { CompetitionRuntimeError } from "@influence/engine/competitions/protocol";
import { schema, type DrizzleDB } from "../../db";
import { readJson } from "../payload-storage";
import { createApiProviderExecutionHooks } from "../provider-call-journal";
import { providerRequestTimeoutMs } from "../provider-request-timeout";
import { sha256StableJson } from "../stable-hash";
import { formatPuzzlerCorrection, makePuzzlerCorrection } from "./correction";
import { PuzzlerBudgetError } from "./failure";
import { retainedTurnAssistant } from "./turn-continuation";
import { readPackageBoardImage } from "./board-image";
import { consumesPuzzlerCorrection, PUZZLER_OUTPUT_ATTEMPTS } from "./provider-policy";
import { puzzlerCompactionCharacter } from "./character";
import { isPackageLookup, type PackageRun, packagePlanAtReadCount, validatePackageDecision, type PackageDecisionPlan, type PackageReadReceipt } from "./package-runtime";

interface Decision { decision: unknown; thinking: string }
interface HistoryEntry { assistant?: ModelInvocationMessage; reply: ModelInvocationMessage; revision: number }
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;

async function turnHistory(db: DrizzleDB, gameId: string, packageDigest: string, plan: PackageDecisionPlan, catalogId: string, images: boolean) {
  const calls = schema.providerLogicalCalls, attempts = schema.providerCallAttempts;
  const [queries, rows] = await Promise.all([
    db.select().from(schema.puzzlerQueries).where(and(eq(schema.puzzlerQueries.gameId, gameId), eq(schema.puzzlerQueries.slot, plan.slot))).orderBy(asc(schema.puzzlerQueries.ordinal)),
    db.select({ id: attempts.id, evidence: attempts.responseCapture, evidenceHash: attempts.responseCaptureHash, outcome: attempts.outcomeKind,
      reason: attempts.outcomeMessage, transport: attempts.transport, model: attempts.modelName, revision: attempts.contextRevision,
      accepted: calls.acceptedAttemptId, value: calls.acceptedValue, valueHash: calls.acceptedValueSha256, coordinate: calls.semanticCoordinate,
    }).from(attempts).innerJoin(calls, eq(calls.id, attempts.logicalCallId)).where(and(eq(calls.gameId, gameId), eq(calls.actorId, plan.actorId),
      eq(attempts.status, "terminal"), eq(attempts.catalogId, catalogId), sql`${calls.semanticCoordinate}->>'slot' = ${plan.slot}`)).orderBy(asc(attempts.attemptOrdinal)),
  ]);
  if (queries.length !== plan.queryCount) throw new Error("Puzzler lookup history differs from its decision plan");
  const entries: HistoryEntry[] = [];
  let priorRejections = 0, rejections = 0;
  for (let step = 0; step <= plan.queryCount; step++) {
    const inputHash = canonicalDigest(packagePlanAtReadCount(plan, step));
    const query = queries[step];
    const receipt = query && await readJson(query.receipt) as PackageReadReceipt | undefined;
    if (query && (query.ordinal !== step + 1 || query.inputHash !== inputHash || receipt?.inputHash !== inputHash)) throw new Error("Puzzler lookup receipt has a different input");
    let sawLookup = false;
    for (const row of rows.filter(item => record(item.coordinate)?.subcallOrdinal === step)) {
      const coordinate = record(row.coordinate);
      if (coordinate?.packageDigest !== packageDigest || coordinate.inputHash !== inputHash) throw new Error("Puzzler provider history differs from its frozen input");
      const rejected = consumesPuzzlerCorrection(row.outcome);
      const lookup = receipt && row.accepted === row.id && row.outcome === "usable";
      if (!rejected && !lookup) continue;
      const evidence = row.evidence && await readJson(row.evidence);
      if (evidence && sha256StableJson(evidence) !== row.evidenceHash) throw new Error("Puzzler provider evidence hash changed");
      const response = record(evidence?.response);
      const assistant = retainedTurnAssistant(response, row.transport, row.model);
      const revision = row.revision ?? 0;
      if (lookup) {
        const accepted = row.value && await readJson(row.value) as Decision | null;
        if (sawLookup || !accepted || !assistant || sha256StableJson(accepted) !== row.valueHash || canonicalDigest(accepted.decision) !== canonicalDigest(receipt.candidate)) throw new Error("Puzzler lookup lacks matching accepted provider evidence");
        sawLookup = true;
        const text = "Accepted tool result.\n" + JSON.stringify({ request: receipt.candidate, result: receipt.result, remainingReads: 1 - step });
        const preview = images && receipt.previewImage && await readPackageBoardImage(receipt.previewImage);
        entries.push({ assistant, revision, reply: { role: "user", content: text, ...(preview && { images: [preview], imageTextContext: text }) } });
      } else {
        rejections++;
        if (step < plan.queryCount) priorRejections++;
        const correction = makePuzzlerCorrection(typeof response?.text === "string" ? response.text : "", row.reason ?? "Choose a valid decision under the exact schema.");
        entries.push({ assistant, revision, reply: { role: "user", content: formatPuzzlerCorrection(correction) } });
      }
    }
    if (receipt && !sawLookup) throw new Error("Puzzler lookup receipt is missing its accepted response");
  }
  return { entries, priorRejections, rejections };
}

export async function executePackageProviderDecision(run: PackageRun, plan: PackageDecisionPlan) {
  const { db, gameId, epoch, artifact: competition, input, signal } = run;
  const seat = input.seats.find(item => item.id === plan.actorId);
  if (!seat?.providerRoute || seat.providerRoute.catalogId !== seat.model) throw new Error("Missing frozen contestant route");
  const runtimes = createLlmProviderRuntimesFromEnv([seat.providerRoute], process.env, {
    timeout: providerRequestTimeoutMs(process.env), openAIServiceTier: "auto", safetyIdentifier: gameSafetyIdentifier(gameId),
  });
  if (!runtimes?.length) throw new Error("No configured runtime for the frozen model");
  const images = runtimes.some(runtime => runtime.modelCapabilities.supportsImageInput);
  const base = createApiProviderExecutionHooks(db, { gameId, ownerEpoch: epoch, captureBeforeValidation: true });
  const call = new ProviderExecutionCoordinator({ hooks: { ...base,
    onReserve: async intent => {
      if (intent.preparedRequest.catalogId !== seat.model) throw new Error("Puzzler model route changed");
      const [cost] = await db.select().from(schema.gameCostRollups).where(and(eq(schema.gameCostRollups.gameId, gameId), eq(schema.gameCostRollups.rollupScope, "game")));
      if (((cost?.actualCostMicrousd ?? 0) + (cost?.estimatedCostMicrousd ?? 0)) / 1_000_000 >= input.maxProviderCostUsd) throw new PuzzlerBudgetError();
      await base.onReserve?.(intent);
    },
  } }).startCall({ gameId, ownerEpoch: epoch, actor: { id: seat.id, name: seat.name, role: "player" }, action: `puzzler.${plan.kind}`,
    semantic: { version: 1, kind: "puzzler_action", packageDigest: competition.packageDigest, inputHash: canonicalDigest(plan), slot: plan.slot, subcallOrdinal: plan.queryCount } });
  const readHistory = () => turnHistory(db, gameId, competition.packageDigest, plan, seat.model, images);
  let history = await readHistory();
  const exact = objectSchema({ decision: plan.schema, thinking: { type: "string", minLength: 1 } });
  const decode = (value: unknown) => {
    try { return { status: "valid" as const, value: validateValue<Decision>(exact, value, "Puzzler decision") }; }
    catch { return { status: "invalid" as const, message: "Return the exact decision and thinking fields under the supplied schema" }; }
  };
  const artifact = createExactStructuredOutputArtifact<unknown, Decision>({ action: `puzzler.${plan.kind}.${canonicalDigest(plan)}`, name: "puzzler_decision",
    schema: nativeCompetitionSchema(exact) as Record<string, unknown>, acceptedValueUsesProviderSchema: true, decodeProviderPayload: decode, decodeAcceptedValue: decode });
  const initialUser: ModelInvocationMessage = { role: "user", content: plan.context.user };
  if (images && plan.boardImage) { initialUser.images = [await readPackageBoardImage(plan.boardImage)]; initialUser.imageTextContext = plan.context.user; }
  const result = await executeModelInvocation<Decision, Decision>({ call, runtimes, maxAttempts: Math.max(1, PUZZLER_OUTPUT_ATTEMPTS - history.priorRejections), cancellationSignal: signal,
    attemptHistory: revision => history.entries.flatMap(item => {
      if (!item.assistant) return [item.reply];
      const { continuation: _continuation, ...text } = item.assistant;
      return [revision === 0 && history.entries.every(entry => entry.revision === 0) ? item.assistant : text, item.reply];
    }), onRetry: async () => { history = await readHistory(); },
    invocation: { messages: [{ role: "system", content: plan.context.system }, initialUser], appendOnly: true,
      contextSpans: plan.context.compactableHistory.map(text => ({ text, format: "json" })), ...(plan.character && { compactionCharacter: puzzlerCompactionCharacter(plan.character) }),
      result: { kind: "structured", artifact, ...(runtimes[0]?.providerProfileId === "anthropic" && { fieldBounds: "host-validated" }) }, outputTokenLimit: 4096,
      ...(runtimes.every(runtime => runtime.allowedReasoningEfforts?.includes("low")) && { reasoning: { effort: "low" } }) },
    validate: (_outcome, value) => value ? { status: "usable", value } : { status: "unusable", kind: "malformed_output", message: "Missing exact Puzzler decision" },
    validateSemantic: async (value): Promise<ProviderCandidateValidation<Decision>> => {
      if (isPackageLookup(value.decision) && history.rejections >= PUZZLER_OUTPUT_ATTEMPTS - 1) return { status: "unusable", kind: "malformed_output", message: "Choose a final game action. Lookups are closed." };
      try { await validatePackageDecision(run, plan, value.decision); return { status: "usable", value }; }
      catch (error) {
        if (error instanceof CompetitionRuntimeError && error.code !== "package_defect") return { status: "unusable", kind: "malformed_output", message: error.message };
        throw error;
      }
    },
  });
  return result.value.decision;
}
