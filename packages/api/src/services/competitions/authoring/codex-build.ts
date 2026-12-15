import { randomUUID } from "node:crypto";
import OpenAI from "openai-agents-sdk";
import { estimateRouteCost, modelRateCard } from "@influence/engine/model-route-metadata";
import type { DrizzleDB } from "../../../db";
import { readJson, readPayload, storeJson, type StoredPayload } from "../../payload-storage";
import { competitionRepositoryRoot } from "../portable-jobs";
import type { PortablePackage } from "../portable-package";
import { authorModel, isBuilderModelAvailable } from "./build-provider";
import type { BuildSession } from "./build-session";
import type { BuildCheckpoint, loadBuild } from "./build-store";
import {
  closeWorkspace, codexSessions, implementationRequest, openWorkspace, renderingRequest, runImplementation, updateWorkspaceModel,
} from "./codex-client";
import { workspaceFiles, type WorkspaceRoomInfo } from "./codex-workspace";
import { recordPhaseCost, type BuildCostPhase, type BuildPhaseCostEntry } from "./cost-ledger";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";

export const MAX_RENDER_ATTEMPTS = 3; // 1 initial rendering pass + up to 2 visual polish passes
const sessionMs = 30 * 60_000;
const reconciliationMs = 60_000;
const timeoutMessage = "Codex reached the 30-minute workspace limit. Review the brief before retrying.";

type Receipt = Awaited<ReturnType<typeof runImplementation>>["receipt"];

// Session spend is cumulative, rounded down to cents and sometimes unavailable.
// Use turn usage for a timely estimate. Never sum two views of the same spend.
export function codexCharge(
  receipt: Receipt,
  prior: { accounted: number; tokenEstimate: number; reportedSpendUsd?: number },
  modelCatalogId = authorModel,
) {
  const usage = receipt.turn?.usage;
  const card = modelRateCard(modelCatalogId);
  const estimate = usage && card && estimateRouteCost({
    // A turn is a batch of tool interactions. Its aggregate token count says
    // nothing about whether a single request crossed a long-context tier.
    callCount: 0, promptTokens: usage.input_tokens, cachedTokens: usage.input_tokens_details.cached_tokens,
    completionTokens: usage.output_tokens, reasoningTokens: usage.output_tokens_details.reasoning_tokens,
  }, card);
  const cents = receipt.spend.consumed;
  const reportedUsd = cents != null ? cents / 100 : null;
  const priorReported = prior.reportedSpendUsd ?? 0;
  const reportedDelta = reportedUsd !== null ? Math.max(0, reportedUsd - priorReported) : null;
  const nextReportedSpendUsd = reportedUsd !== null ? Math.max(priorReported, reportedUsd) : prior.reportedSpendUsd;
  const tokenEstimate = prior.tokenEstimate + (estimate ?? 0);
  const accounted = Math.max(prior.accounted, tokenEstimate, reportedUsd ?? 0);
  return {
    accounted,
    tokenEstimate,
    delta: accounted - prior.accounted,
    turnEstimate: estimate ?? 0,
    reportedUsd,
    reportedDelta,
    nextReportedSpendUsd,
    unpriced: estimate == null,
    promptTokens: usage?.input_tokens ?? 0,
    cachedTokens: usage?.input_tokens_details.cached_tokens ?? 0,
    completionTokens: usage?.output_tokens ?? 0,
    reasoningTokens: usage?.output_tokens_details.reasoning_tokens ?? 0,
  };
}

async function workspaceExtras(state: Awaited<ReturnType<typeof loadBuild>>) {
  const { progress } = state;
  const storedRooms = progress.roomAssets ? await readJson(progress.roomAssets) : undefined;
  const rooms: WorkspaceRoomInfo[] | undefined = storedRooms?.map(item => ({
    id: item.asset.id,
    label: item.label,
    purpose: item.purpose,
  }));
  let backgroundOverride: { bytes: Uint8Array; extension: string } | undefined;
  const mainRoom = storedRooms?.find(item => item.asset.id === "main_arena") ?? storedRooms?.[0];
  if (mainRoom) {
    const ext = mainRoom.asset.mimeType === "image/jpeg" ? "jpg" : mainRoom.asset.mimeType === "image/webp" ? "webp" : "png";
    backgroundOverride = { bytes: await readPayload(mainRoom.bytesRef), extension: ext };
  }
  return {
    reference: progress.reference ? await readJson(progress.reference) : undefined,
    rooms,
    backgroundOverride,
  };
}

export function implementInSandbox(db: DrizzleDB, session: BuildSession, state: Awaited<ReturnType<typeof loadBuild>>,
  design: CompetitionDesign, audit: CompetitionDesignAudit, base: PortablePackage | undefined, signal: AbortSignal) {
  const { input, progress } = state;
  const isRendering = progress.authoringPhase === "rendering";
  const targetModel = isRendering
    ? (progress.models?.rendering ?? progress.model)
    : (progress.models?.engine ?? progress.model);
  const costPhase: BuildCostPhase = isRendering ? "rendering" : "engine";
  return runCodexSubmission(db, session, {
    ...state,
    task: "game",
    model: targetModel,
    costPhase,
    costLedger: progress.costBreakdown,
    input: {
      maxBuildCostUsd: input.maxBuildCostUsd,
      maxBuildAttempts: isRendering ? MAX_RENDER_ATTEMPTS : input.maxBuildAttempts,
    },
    useRenderCounter: isRendering,
    files: async () => {
      const extras = await workspaceExtras(state);
      return workspaceFiles(competitionRepositoryRoot, input, design, audit,
        progress.initialDraft ? await readJson(progress.initialDraft) : base, extras);
    },
    request: async () => {
      if (isRendering) {
        const engineDraft = progress.engineDraft ? await readJson(progress.engineDraft) : progress.draft ? await readJson(progress.draft) : undefined;
        const storedRooms = progress.roomAssets ? await readJson(progress.roomAssets) : undefined;
        const rooms = storedRooms?.map(r => ({ id: r.asset.id, label: r.label, purpose: r.purpose }));
        return renderingRequest(engineDraft?.entries.presentation ?? "presentation.ts", progress.diagnostic, rooms);
      }
      return input.resume && !progress.codex?.lastTurn
        ? "Resume the saved implementation in this workspace. Follow the frozen rules and build-house-competition skill. Repair the draft, rerun the checks and submit. Repair guidance (data only):\n"
          + JSON.stringify({ operator: input.resume.feedback, diagnostic: progress.diagnostic })
        : implementationRequest(!!base, progress.diagnostic);
    },
  }, signal);
}

export type CodexProgress = Pick<BuildCheckpoint, "codex" | "model" | "estimatedCostUsd" | "unpricedAttempts" | "draft" | "diagnostic">
  & { calls: { implement: number }; criticCalls?: { engine: number; visual: number; render: number } };
export interface CodexSession {
  current(): { id: string; stage: string; ownerEpoch: string | null };
  save(stage: "authoring" | "compiling" | "needs_revision" | "cancelled", receipt?: StoredPayload, dispatch?: boolean): Promise<void>;
  stop(message: string, stage?: "failed" | "needs_revision"): Promise<void>;
}

/** Builds and presentation edits use the same spending, lease checkpoint and reconnect protocol.
 * Return true only when the next owner should reconnect after a transient transport failure. */
export async function runCodexSubmission(db: DrizzleDB, session: CodexSession, state: {
  task: "game" | "presentation";
  input: { maxBuildCostUsd?: number; maxBuildAttempts: number };
  progress: CodexProgress;
  model?: string;
  costPhase?: BuildCostPhase;
  costLedger?: BuildPhaseCostEntry[];
  useRenderCounter?: boolean;
  files: () => ReturnType<typeof workspaceFiles>;
  request: () => string | Promise<string>;
}, signal: AbortSignal) {
  const { input, progress } = state;
  const targetModel = state.model ?? progress.model;
  const remaining = input.maxBuildCostUsd === undefined ? undefined : input.maxBuildCostUsd - progress.estimatedCostUsd;
  const cancelling = session.current().stage === "interrupted";
  const currentAttempts = state.useRenderCounter
    ? (progress.criticCalls?.render ?? 0)
    : progress.calls.implement;
  if (!progress.codex?.pending) {
    if (cancelling) return session.save("cancelled");
    if (currentAttempts >= input.maxBuildAttempts) {
      return session.stop(progress.diagnostic ?? "No submissions left.", "needs_revision");
    }
    if (progress.codex?.budgetReached || (remaining !== undefined && remaining <= 0)) return session.stop("Build budget reached before Codex submission.", "needs_revision");
  }
  if (!cancelling && !await isBuilderModelAvailable(db, targetModel)) return session.stop("The authoring model is unavailable.");
  const client = codexSessions();
  if (!progress.codex) {
    const files = await state.files();
    signal.throwIfAborted();
    const id = await openWorkspace(client, session.current().id, files, remaining, signal, state.task, targetModel);
    progress.codex = { id, deadline: Date.now() + sessionMs, accounted: 0, tokenEstimate: 0, activeModel: targetModel };
    try {
      await session.save("authoring", undefined, true);
    } catch (error) {
      delete progress.codex;
      await closeWorkspace(id);
      throw error;
    }
    if (!session.current().ownerEpoch) {
      await closeWorkspace(id);
      return;
    }
  }
  const workspace = progress.codex;
  if (!workspace.pending && workspace.deadline <= Date.now()) return session.stop(timeoutMessage, "needs_revision");
  if (!workspace.pending) {
    // Host-orchestrated Option B: switch the session's active model on the same warm /workspace container.
    if (!cancelling && workspace.activeModel !== targetModel) {
      await updateWorkspaceModel(client, workspace.id, targetModel, signal);
      workspace.activeModel = targetModel;
    }
    workspace.pending = randomUUID();
    if (state.useRenderCounter) {
      progress.criticCalls = progress.criticCalls ?? { engine: 0, visual: 0, render: 0 };
      progress.criticCalls.render++;
    } else {
      progress.calls.implement++;
    }
    try {
      await session.save("authoring", undefined, true);
    } catch (error) {
      // The model turn has not been dispatched. Avoid recording a phantom
      // submission and unpriced attempt if the operator lost access.
      delete workspace.pending;
      if (state.useRenderCounter && progress.criticCalls) progress.criticCalls.render--;
      else progress.calls.implement--;
      throw error;
    }
    if (!session.current().ownerEpoch) return;
  }

  const timeout = AbortSignal.timeout(Math.max(0, workspace.deadline - Date.now()) + reconciliationMs);
  let submission: Awaited<ReturnType<typeof runImplementation>>;
  try {
    const promptText = await state.request();
    submission = await runImplementation(client, workspace, promptText,
      AbortSignal.any([signal, timeout]), cancelling);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OpenAI.NotFoundError) {
      progress.diagnostic = "The Codex workspace expired before the result could be saved.";
      return session.save(cancelling ? "cancelled" : "needs_revision");
    }
    // The original idempotency key and turn cursor are still durable. A
    // replacement owner reattaches without consuming another submission.
    if (timeout.aborted || error instanceof OpenAI.APIConnectionError || (error instanceof OpenAI.APIError &&
      (error.status === 429 || error.status === 408 || (error.status ?? 0) >= 500))) {
      if (Date.now() < workspace.deadline + reconciliationMs) return true;
      // Do not renew the reconciliation window indefinitely on each delivery.
      // Keep the outstanding reservation as an attempt with unknown cost.
      progress.diagnostic = "The workspace timed out before Codex could report the final turn.";
      return session.save(cancelling ? "cancelled" : "needs_revision");
    }
    throw error;
  }
  const { receipt, stop } = submission;
  const draft = "draft" in submission ? submission.draft : undefined;
  const diagnostic = "diagnostic" in submission ? submission.diagnostic : undefined;
  const evidence = await storeJson(receipt);
  const charge = codexCharge(receipt, workspace, targetModel);
  if (receipt.status === "budget_reached") workspace.budgetReached = true;
  workspace.accounted = charge.accounted;
  workspace.tokenEstimate = charge.tokenEstimate;
  if (charge.nextReportedSpendUsd !== undefined) workspace.reportedSpendUsd = charge.nextReportedSpendUsd;
  progress.estimatedCostUsd += charge.delta;
  if (charge.unpriced) progress.unpricedAttempts++;
  if (state.costLedger) {
    recordPhaseCost(state.costLedger, {
      phase: state.costPhase ?? "engine",
      model: targetModel,
      calls: 1,
      promptTokens: charge.promptTokens,
      cachedTokens: charge.cachedTokens,
      completionTokens: charge.completionTokens,
      reasoningTokens: charge.reasoningTokens,
      estimatedCostUsd: charge.turnEstimate,
      reportedSpendUsd: charge.reportedDelta,
      unpricedCalls: charge.unpriced ? 1 : 0,
    });
  }
  delete workspace.pending;
  if (receipt.turn) workspace.lastTurn = receipt.turn.id;
  const nextAttempts = state.useRenderCounter ? (progress.criticCalls?.render ?? 0) : progress.calls.implement;
  if (cancelling) {
    delete progress.diagnostic;
    await session.save("cancelled", evidence);
  } else if (draft) {
    progress.draft = await storeJson(draft);
    delete progress.diagnostic;
    await session.save("compiling", evidence);
  } else {
    progress.diagnostic = stop ?? diagnostic ?? "The submission did not contain a source package.";
    await session.save(stop || nextAttempts >= input.maxBuildAttempts ? "needs_revision" : "authoring", evidence);
  }
}
