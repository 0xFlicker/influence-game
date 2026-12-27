import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import OpenAI from "openai-agents-sdk";
import { estimateRouteCost, modelRateCard } from "@influence/engine/model-route-metadata";
import type { DrizzleDB } from "../../../db";
import { readJson, readPayload, storeJson, type StoredPayload } from "../../payload-storage";
import { competitionRepositoryRoot } from "../portable-jobs";
import type { PortablePackage } from "../portable-package";
import { authorModel, isBuilderModelAvailable, type BuildReasoningEffort } from "./build-provider";
import {
  appendBuildActivity, readBuildActivityDoc, readBuildPendingControls, readBuildRuntime, recordBuildTrace,
  resolveEffectiveBudgetUsd, saveBuildWipSnapshot, upsertBuildRuntime, writeBuildPendingControls,
  type BuildActivityImage,
} from "./build-runtime";
import type { BuildSession } from "./build-session";
import { builds, DEFAULT_WORKSPACE_MINUTES, normalizePendingCriticRepairDigests, type BuildCheckpoint, type loadBuild } from "./build-store";
import {
  captureSessionTraces, closeWorkspace, codexSessions, HOSTED_WORKSPACE_IDLE_MINUTES, implementationRequest,
  openWorkspace, readLatestWipSnapshot, renderingRequest, runImplementation, salvageWipSnapshot,
  updateWorkspaceModel, warmContinueRequest, type CodexInputImage,
} from "./codex-client";
import { workspaceFiles, type WorkspaceRoomInfo } from "./codex-workspace";
import { presentationEditRequest, presentationWorkspaceBundle } from "../../puzzler/author-presentation";
import { recordPhaseCost, type BuildCostPhase, type BuildPhaseCostEntry } from "./cost-ledger";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";

export const MAX_RENDER_ATTEMPTS = 3; // 1 initial rendering pass + up to 2 visual polish passes
export const reconciliationMs = 60_000;
const timeoutMessage = "Codex reached the workspace time limit. Extend time or continue in the warm workspace.";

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
  const delta = accounted - prior.accounted;
  // A turn is only unpriced when NEITHER token usage estimation NOR provider-reported spend is available.
  const hasReportedSpend = reportedUsd !== null && (reportedDelta !== null && (reportedDelta > 0 || reportedUsd > 0 || usage == null));
  const unpriced = estimate == null && !hasReportedSpend;
  return {
    accounted,
    tokenEstimate,
    delta,
    turnEstimate: estimate ?? 0,
    reportedUsd,
    reportedDelta,
    effectiveCostUsd: delta,
    nextReportedSpendUsd,
    unpriced,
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

export async function implementInSandbox(
  db: DrizzleDB,
  session: BuildSession,
  state: Awaited<ReturnType<typeof loadBuild>>,
  design: CompetitionDesign,
  audit: CompetitionDesignAudit,
  base: PortablePackage | undefined,
  signal: AbortSignal,
) {
  const { input, progress } = state;
  const buildId = session.current().id;
  const [runtime, pendingControls] = await Promise.all([
    readBuildRuntime(db, buildId),
    readBuildPendingControls(db, buildId),
  ]);
  const isRendering = progress.authoringPhase === "rendering";
  const defaultPhaseModel = isRendering
    ? (progress.models?.rendering ?? progress.model)
    : (progress.models?.engine ?? progress.model);
  const defaultPhaseReasoning: BuildReasoningEffort = isRendering
    ? (progress.reasoning?.rendering ?? "medium")
    : (progress.reasoning?.engine ?? "medium");
  const targetModel = pendingControls?.nextModel ?? defaultPhaseModel;
  const targetReasoning = pendingControls?.nextReasoning ?? defaultPhaseReasoning;
  const costPhase: BuildCostPhase = isRendering ? "rendering" : "engine";
  const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, runtime);
  const hasWarmSession = Boolean(
    progress.codex?.lastTurn
    && (pendingControls?.steeringNote || runtime?.workspaceStatus === "warm_paused" || runtime?.workspaceStatus === "warm_timeout"),
  );
  const seedDraftRef = progress.wipDraft ?? progress.draft ?? progress.engineDraft ?? progress.initialDraft;
  const effectiveDiagnostic = progress.diagnostic ?? pendingControls?.priorDiagnostic;
  const combinedGuidance = [
    effectiveDiagnostic,
    pendingControls?.steeringNote ? `Operator guidance: ${pendingControls.steeringNote}` : undefined,
  ].filter(Boolean).join("\n\n") || undefined;
  return runCodexSubmission(db, session, {
    ...state,
    task: "game",
    trackBuildRuntime: true,
    model: targetModel,
    reasoningEffort: targetReasoning,
    maxWorkspaceMinutes: input.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES,
    costPhase,
    costLedger: progress.costBreakdown,
    input: {
      maxBuildCostUsd: effectiveBudget,
      maxBuildAttempts: isRendering
        ? MAX_RENDER_ATTEMPTS + (progress.extraAttempts ?? 0)
        : input.maxBuildAttempts + (progress.extraAttempts ?? 0),
    },
    useRenderCounter: isRendering,
    files: async () => {
      const extras = await workspaceExtras(state);
      // Always seed a freshly opened/reseeded workspace from the newest saved draft:
      // WIP salvage > latest submitted draft > Gate-1 frozen engine draft > initial resume draft > revision base.
      const seedDraft = seedDraftRef
        ? await readJson(seedDraftRef)
        : base;
      return workspaceFiles(competitionRepositoryRoot, input, design, audit, seedDraft, extras);
    },
    request: async workspaceReseeded => {
      if (!workspaceReseeded && hasWarmSession) {
        return warmContinueRequest(isRendering ? "rendering" : "engine", pendingControls?.steeringNote, effectiveDiagnostic);
      }
      if (isRendering) {
        const engineDraft = progress.engineDraft ? await readJson(progress.engineDraft) : progress.draft ? await readJson(progress.draft) : undefined;
        const storedRooms = progress.roomAssets ? await readJson(progress.roomAssets) : undefined;
        const rooms = storedRooms?.map(r => ({ id: r.asset.id, label: r.label, purpose: r.purpose }));
        return renderingRequest(engineDraft?.entries.presentation ?? "presentation.ts", combinedGuidance, rooms);
      }
      return input.resume && !progress.codex?.lastTurn
        ? "Resume the saved implementation in this workspace. Follow the frozen rules and build-house-competition skill. Repair the draft, rerun the checks and submit. Repair guidance (data only):\n"
          + JSON.stringify({ operator: input.resume.feedback, diagnostic: combinedGuidance })
        : implementationRequest(Boolean(seedDraftRef || base), combinedGuidance);
    },
    onTurnDispatched: pendingControls ? async () => {
      await writeBuildPendingControls(db, buildId, null);
    } : undefined,
  }, signal);
}

export async function editPresentationInSandbox(
  db: DrizzleDB,
  session: BuildSession,
  state: Awaited<ReturnType<typeof loadBuild>>,
  signal: AbortSignal,
) {
  const { input, progress } = state;
  if (!input.presentationEdit) throw new Error("Missing presentationEdit spec");
  const buildId = session.current().id;
  const [runtime, pendingControls] = await Promise.all([
    readBuildRuntime(db, buildId),
    readBuildPendingControls(db, buildId),
  ]);
  const targetModel = pendingControls?.nextModel ?? progress.models?.rendering ?? progress.model;
  const targetReasoning: BuildReasoningEffort = pendingControls?.nextReasoning ?? progress.reasoning?.rendering ?? "medium";
  const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, runtime);
  const hasWarmSession = Boolean(
    progress.codex?.lastTurn
    && (pendingControls?.steeringNote || runtime?.workspaceStatus === "warm_paused" || runtime?.workspaceStatus === "warm_timeout" || Boolean(progress.presentationRevisionId)),
  );
  const seedDraftRef = progress.wipDraft ?? progress.draft;
  const effectiveDiagnostic = progress.diagnostic ?? pendingControls?.priorDiagnostic;

  // Build workspace bundle lazily (and reuse its multimodal input images & activity thumbnails).
  let cachedBundle: Awaited<ReturnType<typeof presentationWorkspaceBundle>> | null = null;
  const loadBundle = async () => {
    if (!cachedBundle) {
      const seedDraft = seedDraftRef ? await readJson(seedDraftRef) : undefined;
      cachedBundle = await presentationWorkspaceBundle(db, input.presentationEdit!, seedDraft);
    }
    return cachedBundle;
  };

  // Attach operator markup images on the first turn (or when reseeding a cold container).
  const isFirstTurn = !progress.codex?.lastTurn;

  return runCodexSubmission(db, session, {
    ...state,
    task: "presentation",
    trackBuildRuntime: true,
    model: targetModel,
    reasoningEffort: targetReasoning,
    maxWorkspaceMinutes: input.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES,
    costPhase: "rendering",
    costLedger: progress.costBreakdown,
    input: {
      maxBuildCostUsd: effectiveBudget,
      maxBuildAttempts: input.maxBuildAttempts + (progress.extraAttempts ?? 0),
    },
    useRenderCounter: true,
    files: async () => (await loadBundle()).files,
    inputImages: async workspaceReseeded => {
      if (!isFirstTurn && !workspaceReseeded) return undefined;
      const bundle = await loadBundle();
      return bundle.inputImages.length > 0 ? bundle.inputImages : undefined;
    },
    turnActivityImages: async workspaceReseeded => {
      if (!isFirstTurn && !workspaceReseeded) return undefined;
      const bundle = await loadBundle();
      return bundle.activityImages.length > 0 ? bundle.activityImages : undefined;
    },
    request: async workspaceReseeded => {
      if (!workspaceReseeded && hasWarmSession) {
        return warmContinueRequest("rendering", pendingControls?.steeringNote, effectiveDiagnostic);
      }
      return presentationEditRequest({
        generalFeedback: input.presentationEdit!.generalFeedback,
        annotationCount: input.presentationEdit!.annotations.length,
        hasMarkupImages: input.presentationEdit!.annotations.some(a => Boolean(a.markupImage))
          || Boolean(input.presentationEdit!.referenceImages?.length),
        steeringNote: pendingControls?.steeringNote,
      }, effectiveDiagnostic);
    },
    onTurnDispatched: pendingControls ? async () => {
      await writeBuildPendingControls(db, buildId, null);
    } : undefined,
  }, signal);
}

export type CodexProgress = Pick<BuildCheckpoint, "codex" | "model" | "estimatedCostUsd" | "unpricedAttempts" | "draft" | "wipDraft" | "diagnostic">
  & Partial<Pick<BuildCheckpoint, "extraAttempts" | "authoringPhase" | "models" | "reasoning">>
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
  trackBuildRuntime?: boolean;
  input: { maxBuildCostUsd?: number; maxBuildAttempts: number };
  progress: CodexProgress;
  model?: string;
  reasoningEffort?: BuildReasoningEffort;
  maxWorkspaceMinutes?: number;
  costPhase?: BuildCostPhase;
  costLedger?: BuildPhaseCostEntry[];
  useRenderCounter?: boolean;
  files: () => ReturnType<typeof workspaceFiles>;
  inputImages?: (workspaceReseeded?: boolean) => Promise<readonly CodexInputImage[] | undefined>;
  turnActivityImages?: (workspaceReseeded?: boolean) => Promise<readonly BuildActivityImage[] | undefined>;
  request: (workspaceReseeded?: boolean) => string | Promise<string>;
  onTurnDispatched?: () => Promise<void>;
}, signal: AbortSignal) {
  const { input, progress } = state;
  const buildId = session.current().id;
  const trackRuntime = Boolean(state.trackBuildRuntime);
  const targetModel = state.model ?? progress.model;
  const targetReasoning: BuildReasoningEffort = state.reasoningEffort ?? "medium";
  const workspaceMs = (state.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES) * 60_000;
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
    if (progress.codex?.budgetReached || (remaining !== undefined && remaining <= 0)) {
      return session.stop("Build budget reached before Codex submission.", "needs_revision");
    }
  }
  if (!cancelling && !await isBuilderModelAvailable(db, targetModel)) return session.stop("The authoring model is unavailable.");
  const client = codexSessions();

  // If a warm workspace exists, verify it hasn't expired before dispatching a new turn.
  if (progress.codex && !progress.codex.pending && !cancelling && trackRuntime) {
    try {
      await client.retrieve(progress.codex.id, { signal });
    } catch (error) {
      if (error instanceof OpenAI.NotFoundError) {
        const expiredId = progress.codex.id;
        delete progress.codex;
        await appendBuildActivity(db, buildId, [{
          id: `workspace:expired:${Date.now()}`,
          at: new Date().toISOString(),
          stage: "authoring",
          phase: state.costPhase,
          kind: "control",
          status: "info",
          title: "Previous workspace expired; reseeding fresh workspace",
          text: `Hosted session ${expiredId} expired. Opening a fresh container from the latest saved files.`,
        }], {
          workspaceStatus: "expired",
          liveStep: "Reseeding fresh workspace",
        });
      } else {
        throw error;
      }
    }
  }

  let workspaceReseeded = false;
  if (!progress.codex) {
    workspaceReseeded = true;
    const existingRuntime = trackRuntime ? await readBuildRuntime(db, buildId) : null;
    const existingDeadlineMs = existingRuntime?.workspaceDeadlineAt?.getTime();
    const effectiveWindowMs = existingDeadlineMs && existingDeadlineMs > Date.now()
      ? existingDeadlineMs - Date.now()
      : workspaceMs;
    if (trackRuntime) {
      await appendBuildActivity(db, buildId, [{
        id: `workspace:open:${Date.now()}`,
        at: new Date().toISOString(),
        stage: "authoring",
        phase: state.costPhase,
        kind: "stage",
        status: "in_progress",
        title: `Starting Codex sandbox (${Math.max(1, Math.round(effectiveWindowMs / 60_000))}m window)`,
        text: `Model ${targetModel} · reasoning ${targetReasoning}`,
      }], {
        liveStep: "Starting Codex sandbox",
        activeModel: targetModel,
        activeReasoning: targetReasoning,
        liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
      });
    }
    const files = await state.files();
    signal.throwIfAborted();
    const id = await openWorkspace(client, buildId, files, remaining, signal, state.task, targetModel, targetReasoning);
    const deadlineMs = existingDeadlineMs && existingDeadlineMs > Date.now()
      ? existingDeadlineMs
      : Date.now() + workspaceMs;
    progress.codex = {
      id,
      deadline: deadlineMs,
      accounted: 0,
      tokenEstimate: 0,
      activeModel: targetModel,
      activeReasoning: targetReasoning,
    };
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
    if (trackRuntime) {
      await upsertBuildRuntime(db, buildId, {
        workspaceId: id,
        workspaceStatus: "active",
        workspaceDeadlineAt: new Date(deadlineMs),
        workspaceExpiresAt: new Date(Date.now() + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
        pauseRequestedAt: null,
        activeModel: targetModel,
        activeReasoning: targetReasoning,
        liveStep: state.costPhase === "rendering" ? "Presentation polish in Codex" : "Engine implementation in Codex",
        lastActivityAt: new Date(),
      });
    }
  }

  const workspace = progress.codex;
  if (trackRuntime) {
    const runtime = await readBuildRuntime(db, buildId);
    if (runtime?.workspaceDeadlineAt && runtime.workspaceDeadlineAt.getTime() > workspace.deadline) {
      workspace.deadline = runtime.workspaceDeadlineAt.getTime();
    }
  }
  if (!workspace.pending && workspace.deadline <= Date.now()) {
    return session.stop(timeoutMessage, "needs_revision");
  }
  if (!workspace.pending) {
    // Host-orchestrated Option B: switch model, reasoning effort, or budget on the same warm /workspace container.
    if (!cancelling && (workspace.activeModel !== targetModel || workspace.activeReasoning !== targetReasoning)) {
      await updateWorkspaceModel(client, workspace.id, targetModel, signal, targetReasoning, remaining);
      workspace.activeModel = targetModel;
      workspace.activeReasoning = targetReasoning;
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
    if (state.onTurnDispatched) {
      await state.onTurnDispatched();
    }
    if (trackRuntime) {
      const turnImages = state.turnActivityImages ? await state.turnActivityImages(workspaceReseeded) : undefined;
      await appendBuildActivity(db, buildId, [{
        id: `turn:start:${workspace.pending}`,
        at: new Date().toISOString(),
        stage: "authoring",
        phase: state.costPhase,
        kind: "stage",
        status: "in_progress",
        title: state.costPhase === "rendering"
          ? `Dispatched rendering turn (pass ${progress.criticCalls?.render ?? 1})`
          : `Dispatched engine turn (attempt ${progress.calls.implement})`,
        text: `Model ${targetModel} · reasoning ${targetReasoning}`,
        ...(turnImages && turnImages.length > 0 ? { images: [...turnImages] } : {}),
      }], {
        workspaceId: workspace.id,
        workspaceStatus: "active",
        workspaceDeadlineAt: new Date(workspace.deadline),
        workspaceExpiresAt: new Date(Date.now() + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
        activeModel: targetModel,
        activeReasoning: targetReasoning,
        liveStep: state.costPhase === "rendering" ? "Codex polishing presentation" : "Codex implementing game",
      });
    }
  }

  const baseCostBeforeWorkspace = Math.max(0, progress.estimatedCostUsd - workspace.accounted);
  const initialActivityDoc = trackRuntime ? await readBuildActivityDoc(db, buildId) : undefined;
  let lastProgressFlushAt = 0;
  let highWaterLiveTotalUsd = progress.estimatedCostUsd;

  // For presentation feedback (non-build-runtime), preserve the bounded AbortSignal.timeout.
  // For full builds (trackRuntime = true), live DB-backed deadlines allow live "+15m/+30m" extension without aborting!
  const timeout = trackRuntime ? undefined : AbortSignal.timeout(Math.max(0, workspace.deadline - Date.now()) + reconciliationMs);
  const runSignal = timeout ? AbortSignal.any([signal, timeout]) : signal;
  let submission: Awaited<ReturnType<typeof runImplementation>>;
  try {
    const promptText = await state.request(workspaceReseeded);
    const turnInputImages = state.inputImages ? await state.inputImages(workspaceReseeded) : undefined;
    submission = await runImplementation(
      client,
      workspace,
      promptText,
      runSignal,
      cancelling,
      trackRuntime
        ? {
            stage: "authoring",
            phase: state.costPhase,
            initialItemCursor: initialActivityDoc?.lastCodexItemId,
            ...(turnInputImages && turnInputImages.length > 0 ? { inputImages: turnInputImages } : {}),
            streamEvents: true,
            checkControls: async () => {
              const [runtime, [buildRow]] = await Promise.all([
                readBuildRuntime(db, buildId),
                db.select({ stage: builds.stage }).from(builds).where(eq(builds.id, buildId)),
              ]);
              const deadlineMs = runtime?.workspaceDeadlineAt
                ? runtime.workspaceDeadlineAt.getTime()
                : workspace.deadline;
              return {
                deadlineMs,
                pauseRequested: Boolean(runtime?.pauseRequestedAt),
                cancelling: buildRow?.stage === "interrupted" || buildRow?.stage === "cancelled",
              };
            },
            onProgress: async update => {
              const now = Date.now();
              const hasNewEntries = update.entries.length > 0;
              if (!hasNewEntries && now - lastProgressFlushAt < 10_000) return;
              lastProgressFlushAt = now;
              const hasSpendSample = update.spendConsumedCents !== undefined && update.spendConsumedCents !== null;
              if (hasSpendSample) {
                const liveReportedUsd = update.spendConsumedCents! / 100;
                highWaterLiveTotalUsd = Math.max(
                  highWaterLiveTotalUsd,
                  baseCostBeforeWorkspace + Math.max(workspace.accounted, liveReportedUsd),
                );
              }
              const lastCmd = [...update.entries].reverse().find(item => item.kind === "command");
              const liveStep = lastCmd
                ? (lastCmd.status === "in_progress" ? `Running: ${lastCmd.title}` : `Ran: ${lastCmd.title}`)
                : undefined;
              await appendBuildActivity(db, buildId, update.entries, {
                ...(liveStep ? { liveStep } : {}),
                ...(lastCmd?.command ? { liveLastCommand: lastCmd.command } : {}),
                ...(update.lastCodexItemId ? { lastCodexItemId: update.lastCodexItemId } : {}),
                ...(hasSpendSample ? { liveSpendMicrousd: Math.round(highWaterLiveTotalUsd * 1_000_000) } : {}),
                ...(update.usage ? { liveTokens: update.usage } : {}),
                workspaceExpiresAt: new Date(now + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
              });
            },
          }
        : undefined,
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OpenAI.NotFoundError) {
      progress.diagnostic = "The Codex workspace expired before the result could be saved.";
      if (trackRuntime) {
        await upsertBuildRuntime(db, buildId, { workspaceStatus: "expired", liveStep: "Workspace expired" });
      }
      return session.save(cancelling ? "cancelled" : "needs_revision");
    }
    // The original idempotency key and turn cursor are still durable. A
    // replacement owner reattaches without consuming another submission.
    if (timeout?.aborted || error instanceof OpenAI.APIConnectionError || (error instanceof OpenAI.APIError &&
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
  const paused = "paused" in submission && Boolean(submission.paused);
  const timedOut = "timedOut" in submission && Boolean(submission.timedOut);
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
      effectiveCostUsd: charge.effectiveCostUsd,
      unpricedCalls: charge.unpriced ? 1 : 0,
    });
  }
  delete workspace.pending;
  if (receipt.turn) workspace.lastTurn = receipt.turn.id;

  // Harvest WIP snapshot on pause/timeout (or check for an existing milestone snapshot when no draft was submitted)
  let salvagedWip = false;
  if (trackRuntime && !cancelling && !draft) {
    if (paused || timedOut) {
      await appendBuildActivity(db, buildId, [{
        id: `salvage:start:${Date.now()}`,
        at: new Date().toISOString(),
        stage: "authoring",
        phase: state.costPhase,
        kind: "snapshot",
        status: "in_progress",
        title: "Saving work-in-progress snapshot before parking workspace",
      }], {
        liveStep: "Saving WIP snapshot",
      });
      const salvage = await salvageWipSnapshot(client, workspace.id, workspace.lastTurn, `salvage-${buildId}-${Date.now()}`, signal);
      if (salvage.turnId) workspace.lastTurn = salvage.turnId;
      if (salvage.spendConsumedCents != null) {
        const salvageReportedUsd = salvage.spendConsumedCents / 100;
        const extraDelta = Math.max(0, salvageReportedUsd - workspace.accounted);
        if (extraDelta > 0) {
          workspace.accounted += extraDelta;
          workspace.reportedSpendUsd = Math.max(workspace.reportedSpendUsd ?? 0, salvageReportedUsd);
          progress.estimatedCostUsd += extraDelta;
          if (state.costLedger) {
            recordPhaseCost(state.costLedger, {
              phase: state.costPhase ?? "engine",
              model: targetModel,
              calls: 0,
              reportedSpendUsd: extraDelta,
              effectiveCostUsd: extraDelta,
            });
          }
        }
      }
      if (salvage.draft) {
        const storedWip = await saveBuildWipSnapshot(db, buildId, salvage.draft);
        progress.wipDraft = storedWip;
        salvagedWip = true;
      }
      await appendBuildActivity(db, buildId, [{
        id: `salvage:done:${Date.now()}`,
        at: new Date().toISOString(),
        stage: "needs_revision",
        phase: state.costPhase,
        kind: "snapshot",
        status: salvagedWip ? "completed" : "incomplete",
        title: salvagedWip
          ? "Saved recoverable WIP snapshot (workspace kept warm)"
          : "No WIP snapshot published; workspace kept warm for continuation",
      }], {
        workspaceStatus: paused ? "warm_paused" : "warm_timeout",
        workspaceExpiresAt: new Date(Date.now() + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
        liveStep: paused ? "Paused · workspace warm" : "Timed out · workspace warm",
        liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
      });
      await upsertBuildRuntime(db, buildId, { pauseRequestedAt: null });
    } else {
      const existingWip = await readLatestWipSnapshot(client, workspace.id, signal);
      if (existingWip) {
        progress.wipDraft = await saveBuildWipSnapshot(db, buildId, existingWip);
        salvagedWip = true;
      }
    }
  }

  // Capture OTLP trace + turn receipt into private object storage for operator debugging
  if (trackRuntime) {
    const traces = await captureSessionTraces(client, workspace.id, signal);
    await recordBuildTrace(db, buildId, {
      sessionId: workspace.id,
      traces,
      receipt: {
        turnId: receipt.turn?.id,
        phase: state.costPhase ?? "engine",
        capturedAt: new Date().toISOString(),
        model: receipt.model,
        status: receipt.turn?.status ?? receipt.status,
        spendConsumedCents: receipt.spend?.consumed ?? null,
        usage: receipt.turn?.usage ?? receipt.usage,
      },
    });
  }

  const nextAttempts = state.useRenderCounter ? (progress.criticCalls?.render ?? 0) : progress.calls.implement;
  if (cancelling) {
    delete progress.diagnostic;
    if (trackRuntime) {
      await upsertBuildRuntime(db, buildId, { workspaceStatus: "closed", pauseRequestedAt: null, liveStep: "Cancelled" });
    }
    await session.save("cancelled", evidence);
  } else if (draft) {
    await normalizePendingCriticRepairDigests(progress, { db, buildId });
    progress.draft = await storeJson(draft);
    delete progress.wipDraft;
    delete progress.diagnostic;
    if (trackRuntime) {
      await appendBuildActivity(db, buildId, [{
        id: `turn:submitted:${receipt.turn?.id ?? Date.now()}`,
        at: new Date().toISOString(),
        stage: "compiling",
        phase: state.costPhase,
        kind: "stage",
        status: "completed",
        title: `Draft submitted (${draft.sourceFiles.length} source files)`,
      }], {
        liveStep: "Compiling submitted draft",
        liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
        workspaceExpiresAt: new Date(Date.now() + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
      });
    }
    await session.save("compiling", evidence);
  } else if (stop) {
    if (trackRuntime && paused) {
      const pending = await readBuildPendingControls(db, buildId);
      if (pending?.autoContinue) {
        progress.extraAttempts = (progress.extraAttempts ?? 0) + 1;
        const isRenderingPhase = progress.authoringPhase === "rendering" || progress.authoringPhase === "visual_critic";
        if (pending.nextModel) {
          if (progress.models) {
            if (isRenderingPhase) progress.models.rendering = pending.nextModel;
            else progress.models.engine = pending.nextModel;
          }
          if (!isRenderingPhase) progress.model = pending.nextModel;
        }
        if (pending.nextReasoning) {
          progress.reasoning = progress.reasoning ?? { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" };
          if (isRenderingPhase) progress.reasoning.rendering = pending.nextReasoning;
          else progress.reasoning.engine = pending.nextReasoning;
        }
        delete progress.diagnostic;
        await upsertBuildRuntime(db, buildId, {
          workspaceStatus: "active",
          pauseRequestedAt: null,
          workspaceExpiresAt: new Date(Date.now() + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
          ...(pending.nextModel ? { activeModel: pending.nextModel } : {}),
          ...(pending.nextReasoning ? { activeReasoning: pending.nextReasoning } : {}),
          liveStep: "Applying operator steering",
          liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
        });
        await session.save("authoring", evidence);
        return;
      }
    }
    const wipSuffix = salvagedWip ? " A recoverable WIP snapshot was saved." : "";
    progress.diagnostic = stop + wipSuffix;
    if (trackRuntime && !paused && !timedOut) {
      await upsertBuildRuntime(db, buildId, {
        workspaceStatus: "warm_paused",
        workspaceExpiresAt: new Date(Date.now() + HOSTED_WORKSPACE_IDLE_MINUTES * 60_000),
        liveStep: "Stopped · workspace warm",
        liveSpendMicrousd: Math.round(progress.estimatedCostUsd * 1_000_000),
      });
    }
    await session.save("needs_revision", evidence);
  } else {
    progress.diagnostic = diagnostic ?? "No submission was returned.";
    await session.save(nextAttempts < input.maxBuildAttempts ? "authoring" : "needs_revision", evidence);
  }
}
