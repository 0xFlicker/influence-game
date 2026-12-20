import { ProviderAttemptError } from "@influence/engine";
import { eq } from "drizzle-orm";
import type { DrizzleDB } from "../../../db";
import { readJson, storeJson, type StoredPayload } from "../../payload-storage";
import { canonicalDraftDigest } from "./author-contract";
import { assertCompetitionOperator } from "../../puzzler/access";
import { buildCharge, dispatchAuthorStep, isBuilderModelAvailable, type DispatchAuthorTask } from "./build-provider";
import { appendBuildActivity, readBuildRuntime, resolveEffectiveBudgetUsd } from "./build-runtime";
import type { AuthorTask } from "./author-contract";
import { builds, checkpointBuild, type BuildRow, type BuildStage, type CriticGateStatus, type loadBuild } from "./build-store";
import { recordProviderAttemptCost } from "./cost-ledger";

type State = Awaited<ReturnType<typeof loadBuild>>;
const nextStage = { design: "specifying_tests", audit: "authoring" } as const;
const costPhaseFor = { design: "planning", audit: "audit" } as const;
// Leave room for a self-correction and a correction after independent review.
// These are paid model calls, separate from Codex implementation submissions.
const callLimits = { design: 3, audit: 2 } as const;

export type CriticOutcome<T> =
  | { status: "usable"; value: T }
  | { status: "skipped_budget" }
  | { status: "unusable"; retryable: boolean; message: string };

// Reservations, receipts and the next step share one fencing token. No database lock spans inference.
export function buildSession(db: DrizzleDB, claimed: BuildRow, state: State, signal: AbortSignal) {
  let row = claimed;
  const { input, progress } = state;
  progress.costBreakdown = progress.costBreakdown ?? [];
  progress.criticCalls = progress.criticCalls ?? { engine: 0, visual: 0, render: 0 };
  progress.criticStatus = progress.criticStatus ?? {};

  async function save(stage: BuildStage, evidence?: StoredPayload, dispatch = false) {
    row = await db.transaction(async tx => {
      const [current] = await tx.select({ stage: builds.stage }).from(builds).where(eq(builds.id, row.id)).for("update");
      const cancelled = current?.stage === "cancelled";
      if (dispatch && !cancelled) {
        await assertCompetitionOperator(tx, row.ownerId);
        signal.throwIfAborted();
      }
      return checkpointBuild(tx, row, cancelled ? "cancelled" : stage, progress, evidence);
    });
  }
  async function stop(message: string, stage: "failed" | "needs_revision" = "failed") {
    progress.diagnostic = message;
    await save(stage);
  }

  async function recover() {
    if (!progress.pending) return;
    // A killed process may have paid for this call. Never reuse its attempt or invent a price.
    progress.unpricedAttempts++;
    delete progress.pending;
    if (progress.criticStatus?.engine === "pending") progress.criticStatus.engine = "interrupted";
    if (progress.criticStatus?.visual === "pending") progress.criticStatus.visual = "interrupted";
    progress.diagnostic = "The previous request was interrupted before a receipt was saved.";
    await save(row.stage);
  }
  async function generate<T>(task: AuthorTask, decode: (value: unknown) => T, accept: (ref: StoredPayload<T>, value: T) => void | string) {
    const { phase } = task;
    if (progress.calls[phase] >= callLimits[phase]) {
      return stop(progress.diagnostic ?? "No build attempts left.", "needs_revision");
    }
    const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, await readBuildRuntime(db, row.id));
    if (effectiveBudget !== undefined && progress.estimatedCostUsd >= effectiveBudget) {
      return stop("Build budget reached before the next model call.", "needs_revision");
    }
    const targetModel = progress.models?.planning ?? progress.model;
    const targetReasoning = progress.reasoning?.planning ?? "medium";
    if (!await isBuilderModelAvailable(db, targetModel)) return stop("The authoring model is unavailable.");
    const attemptNum = progress.calls[phase] + 1;
    const stepLabel = phase === "design" ? `Designing rules (attempt ${attemptNum})` : `Writing independent checks (attempt ${attemptNum})`;
    await appendBuildActivity(db, row.id, [{
      id: `stage:${phase}:${attemptNum}:start`,
      at: new Date().toISOString(),
      stage: row.stage,
      phase: costPhaseFor[phase],
      kind: "stage",
      status: "in_progress",
      title: stepLabel,
      text: `Model ${targetModel} · reasoning ${targetReasoning}`,
    }], {
      liveStep: stepLabel,
      activeModel: targetModel,
      activeReasoning: targetReasoning,
      liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
    });
    let recorded = false;
    try {
      await dispatchAuthorStep({
        id: row.id, epoch: row.ownerEpoch!, task, signal, model: targetModel, reasoningEffort: targetReasoning, decode, attempt: attemptNum,
        hooks: {
          onReserve: async intent => {
            signal.throwIfAborted();
            if (intent.preparedRequest.catalogId !== targetModel || progress.pending || recorded) throw new Error("Unexpected build dispatch");
            const reservation = { ...progress, pending: intent.attemptId,
              calls: { ...progress.calls, [phase]: progress.calls[phase] + 1 } };
            row = await db.transaction(async tx => {
              await assertCompetitionOperator(tx, row.ownerId);
              signal.throwIfAborted();
              // checkpointBuild rejects a cancellation or lease change that beat this reservation.
              return checkpointBuild(tx, row, row.stage, reservation);
            });
            Object.assign(progress, reservation);
          },
          onReleaseUndispatched: async intent => {
            if (progress.pending !== intent.attemptId) throw new Error("Missing build reservation");
            progress.calls[phase]--;
            delete progress.pending;
            await save(row.stage);
          },
        },
        finish: async (record, value) => {
          if (record.attemptId !== progress.pending) throw new Error("Build receipt does not match reservation");
          const receipt = await storeJson(record);
          const cost = buildCharge(record, targetModel);
          progress.estimatedCostUsd += cost ?? 0;
          if (cost === undefined || record.accounting?.partialUsage) progress.unpricedAttempts++;
          recordProviderAttemptCost(progress.costBreakdown!, costPhaseFor[phase], targetModel, record, cost);
          delete progress.pending;
          let stage = row.stage;
          if (record.outcome.kind === "usable") {
            if (!value) throw new Error("Missing accepted build response");
            const objection = accept(await storeJson(value), value);
            if (objection) {
              progress.diagnostic = objection.slice(0, 1600);
              // A new design is only useful if we can still independently check it.
              stage = progress.calls.design < callLimits.design && progress.calls.audit < callLimits.audit
                ? "designing" : "needs_revision";
            } else {
              delete progress.diagnostic;
              stage = nextStage[phase];
            }
          } else {
            const { kind, message, retryable } = record.outcome;
            const correction = ["empty_output", "malformed_output", "undecodable_structured_output"].includes(kind);
            progress.diagnostic = correction ? message.slice(0, 1600) : "The " + phase + " request ended with " + kind + ".";
            if (!retryable && !correction && kind !== "cancellation") stage = "failed";
          }
          await save(stage, receipt);
          await appendBuildActivity(db, row.id, [{
            id: `stage:${phase}:${attemptNum}:done`,
            at: new Date().toISOString(),
            stage,
            phase: costPhaseFor[phase],
            kind: "stage",
            status: record.outcome.kind === "usable" && !progress.diagnostic ? "completed" : "failed",
            title: record.outcome.kind === "usable"
              ? (progress.diagnostic ? `${stepLabel} requested revision` : `${stepLabel} completed`)
              : `${stepLabel} failed (${record.outcome.kind})`,
            ...(progress.diagnostic ? { text: progress.diagnostic } : {}),
          }], {
            liveStep: progress.diagnostic ? `${stepLabel} needs revision` : `${stepLabel} completed`,
            liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
          });
          recorded = true;
        },
      });
    } catch (error) {
      // The coordinator reports unusable responses after the terminal hook. The saved step owns retry policy.
      if (!recorded || !(error instanceof ProviderAttemptError)) throw error;
    }
    if (!recorded) throw new Error("Build request completed without a receipt");
  }

  /**
   * Dispatch a bounded Gate 1b (Engine Code Critic) or Gate 2b (Multimodal Visual Critic)
   * call on models.validator using the same reservation, fencing, and cost-ledger protocol.
   * Persists the gate outcome atomically with the receipt (including terminal stage="failed"
   * when non-retryable or exhausted) so worker recovery never silently bypasses a gate.
   */
  async function critique<T>(
    phase: "engine_critic" | "visual_critic",
    maxPasses: number,
    task: DispatchAuthorTask,
    decode: (value: unknown) => T,
    classify: (value: T) => Extract<CriticGateStatus, "approved" | "needs_action">,
    formatPendingRepair?: (value: T) => string | undefined,
  ): Promise<CriticOutcome<T>> {
    const counterKey = phase === "engine_critic" ? "engine" : "visual";
    progress.criticStatus = progress.criticStatus ?? {};
    const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, await readBuildRuntime(db, row.id));
    if (effectiveBudget !== undefined && progress.estimatedCostUsd >= effectiveBudget) {
      progress.criticStatus[counterKey] = "skipped_budget";
      await save(row.stage);
      return { status: "skipped_budget" };
    }
    const targetModel = progress.models?.validator ?? progress.model;
    const targetReasoning = progress.reasoning?.validator ?? "medium";
    if (!await isBuilderModelAvailable(db, targetModel)) {
      const message = "The validator model is unavailable.";
      progress.criticStatus[counterKey] = "failed";
      await stop(message, "failed");
      return { status: "unusable", retryable: false, message };
    }
    const attemptNum = (progress.criticCalls?.[counterKey] ?? 0) + 1;
    const criticLabel = phase === "engine_critic" ? `Engine code critic (pass ${attemptNum})` : `Visual critic (pass ${attemptNum})`;
    await appendBuildActivity(db, row.id, [{
      id: `stage:${phase}:${attemptNum}:start`,
      at: new Date().toISOString(),
      stage: row.stage,
      phase,
      kind: "stage",
      status: "in_progress",
      title: criticLabel,
      text: `Model ${targetModel} · reasoning ${targetReasoning}`,
    }], {
      liveStep: criticLabel,
      activeModel: targetModel,
      activeReasoning: targetReasoning,
      liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
    });
    let outcome: CriticOutcome<T> = {
      status: "unusable",
      retryable: false,
      message: `The ${phase} request completed without a usable verdict.`,
    };
    let recorded = false;
    try {
      await dispatchAuthorStep({
        id: row.id,
        epoch: row.ownerEpoch!,
        task,
        signal,
        model: targetModel,
        reasoningEffort: targetReasoning,
        decode,
        attempt: attemptNum,
        hooks: {
          onReserve: async intent => {
            signal.throwIfAborted();
            if (intent.preparedRequest.catalogId !== targetModel || progress.pending || recorded) {
              throw new Error("Unexpected critic dispatch");
            }
            const nextCriticCalls = {
              engine: progress.criticCalls?.engine ?? 0,
              visual: progress.criticCalls?.visual ?? 0,
              render: progress.criticCalls?.render ?? 0,
            };
            nextCriticCalls[counterKey]++;
            const nextCriticStatus = {
              ...progress.criticStatus,
              [counterKey]: "pending" as const,
            };
            const reservation = {
              ...progress,
              pending: intent.attemptId,
              criticCalls: nextCriticCalls,
              criticStatus: nextCriticStatus,
            };
            row = await db.transaction(async tx => {
              await assertCompetitionOperator(tx, row.ownerId);
              signal.throwIfAborted();
              return checkpointBuild(tx, row, row.stage, reservation);
            });
            Object.assign(progress, reservation);
          },
          onReleaseUndispatched: async intent => {
            if (progress.pending !== intent.attemptId) throw new Error("Missing critic reservation");
            if (progress.criticCalls) progress.criticCalls[counterKey]--;
            if (progress.criticStatus?.[counterKey] === "pending") delete progress.criticStatus[counterKey];
            delete progress.pending;
            await save(row.stage);
          },
        },
        finish: async (record, value) => {
          if (record.attemptId !== progress.pending) throw new Error("Critic receipt does not match reservation");
          const receipt = await storeJson(record);
          const cost = buildCharge(record, targetModel);
          progress.estimatedCostUsd += cost ?? 0;
          if (cost === undefined || record.accounting?.partialUsage) progress.unpricedAttempts++;
          recordProviderAttemptCost(progress.costBreakdown!, phase, targetModel, record, cost);
          delete progress.pending;
          let stage = row.stage;
          if (record.outcome.kind === "usable") {
            if (!value) throw new Error("Missing accepted critic response");
            delete progress.diagnostic;
            const status = classify(value);
            progress.criticStatus![counterKey] = status;
            if (status === "needs_action") {
              const repairDiagnostic = (
                formatPendingRepair?.(value)?.trim()
                || `The ${phase} review requested repairs before passing.`
              ).slice(0, 1600);
              const canonicalDraft = progress.draft
                ? canonicalDraftDigest(await readJson(progress.draft))
                : "";
              progress.criticPendingRepair = {
                ...progress.criticPendingRepair,
                [counterKey]: {
                  draftSha256: canonicalDraft,
                  diagnostic: repairDiagnostic,
                },
              };
            } else if (progress.criticPendingRepair) {
              delete progress.criticPendingRepair[counterKey];
            }
            outcome = { status: "usable", value };
          } else {
            const { kind, message, retryable } = record.outcome;
            const correction = ["empty_output", "malformed_output", "undecodable_structured_output"].includes(kind);
            const canRetry = Boolean(retryable || correction) && kind !== "cancellation";
            const exhausted = (progress.criticCalls?.[counterKey] ?? 0) >= maxPasses;
            const detail = correction ? message.slice(0, 1600) : `The ${phase} request ended with ${kind}.`;
            progress.diagnostic = detail;
            progress.criticStatus![counterKey] = kind === "cancellation" ? "interrupted" : "failed";
            if (progress.criticPendingRepair) {
              delete progress.criticPendingRepair[counterKey];
            }
            if (kind !== "cancellation" && (!canRetry || exhausted)) {
              stage = "failed";
            }
            outcome = { status: "unusable", retryable: canRetry && !exhausted, message: detail };
          }
          await save(stage, receipt);
          await appendBuildActivity(db, row.id, [{
            id: `stage:${phase}:${attemptNum}:done`,
            at: new Date().toISOString(),
            stage,
            phase,
            kind: "stage",
            status: outcome.status === "usable" ? "completed" : "failed",
            title: outcome.status === "usable"
              ? `${criticLabel} verdict: ${progress.criticStatus![counterKey]}`
              : `${criticLabel} failed`,
            ...(progress.diagnostic ? { text: progress.diagnostic } : {}),
          }], {
            liveStep: `${criticLabel} finished`,
            liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
          });
          recorded = true;
        },
      });
    } catch (error) {
      if (!recorded || !(error instanceof ProviderAttemptError)) throw error;
    }
    if (!recorded) throw new Error("Critic request completed without a receipt");
    return outcome;
  }

  return { current: () => row, recover, generate, critique, stop, save };
}

export type BuildSession = ReturnType<typeof buildSession>;
