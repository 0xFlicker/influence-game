import { and, eq } from "drizzle-orm";
import { objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { assertCompetitionOperator } from "../../puzzler/access";
import { PuzzlerError } from "../../puzzler/journal";
import { decodePuzzlerRequest } from "../../puzzler/operations";
import { schedulePuzzlerJob } from "../../cloud-job-dispatcher";
import { readJson, readPayload, storeJson } from "../../payload-storage";
import { canonicalDraftDigest } from "./author-contract";
import {
  BUILD_REASONING_EFFORTS, eligibleBuilderModels, type BuildReasoningEffort,
} from "./build-provider";
import {
  appendBuildActivity, readBuildActivityDoc, readBuildPendingControls, readBuildRuntime, readBuildTraceDoc,
  resolveEffectiveBudgetUsd, toBuildLiveSummary, upsertBuildRuntime, writeBuildPendingControls,
  type BuildActivityEntry, type BuildActivityImage,
} from "./build-runtime";
import {
  builds, DEFAULT_WORKSPACE_MINUTES, loadBuild, MAX_WORKSPACE_MINUTES, normalizePendingCriticRepairDigests, summarizeBuildRow,
} from "./build-store";
import { closeWorkspace, codexSessions, requireCodexApiKey, updateWorkspaceSpendLimit } from "./codex-client";

const activeStages = new Set(["designing", "specifying_tests", "authoring", "compiling", "checking", "interrupted"]);

const extendSchema = objectSchema({
  action: { const: "extend_time" },
  addMinutes: { type: "integer", minimum: 5, maximum: MAX_WORKSPACE_MINUTES },
});

const budgetSchema = objectSchema({
  action: { const: "update_budget" },
  maxBuildCostUsd: { oneOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "null" }] },
});

const pauseSchema = objectSchema({
  action: { const: "pause" },
});

const continueSchema = objectSchema({
  action: { const: "continue" },
  addMinutes: { type: "integer", minimum: 5, maximum: MAX_WORKSPACE_MINUTES },
  maxBuildCostUsd: { oneOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "null" }] },
  model: { type: "string", minLength: 1, maxLength: 120 },
  reasoning: { enum: [...BUILD_REASONING_EFFORTS] },
  steeringNote: { type: "string", maxLength: 4000 },
}, ["addMinutes", "maxBuildCostUsd", "model", "reasoning", "steeringNote"]);

const discardSchema = objectSchema({
  action: { const: "discard_workspace" },
});

const steerSchema = objectSchema({
  action: { enum: ["steer", "queue_steer"] },
  steeringNote: { type: "string", minLength: 1, maxLength: 4000 },
  model: { type: "string", minLength: 1, maxLength: 120 },
  reasoning: { enum: [...BUILD_REASONING_EFFORTS] },
}, ["model", "reasoning"]);

const clearQueuedSteerSchema = objectSchema({
  action: { const: "clear_queued_steer" },
});

type BuildControlBody =
  | { action: "extend_time"; addMinutes: number }
  | { action: "update_budget"; maxBuildCostUsd: number | null }
  | { action: "pause" }
  | {
      action: "steer" | "queue_steer";
      steeringNote: string;
      model?: string;
      reasoning?: BuildReasoningEffort;
    }
  | { action: "clear_queued_steer" }
  | {
      action: "continue";
      addMinutes?: number;
      maxBuildCostUsd?: number | null;
      model?: string;
      reasoning?: BuildReasoningEffort;
      steeringNote?: string;
    }
  | { action: "discard_workspace" };

function parseControlRequest(body: unknown): BuildControlBody {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PuzzlerError("Provide a valid build control action.", 400);
  }
  const action = (body as Record<string, unknown>).action;
  if (action === "extend_time") return decodePuzzlerRequest(extendSchema, body, "extend build time");
  if (action === "update_budget") return decodePuzzlerRequest(budgetSchema, body, "update build budget");
  if (action === "pause") return decodePuzzlerRequest(pauseSchema, body, "pause build");
  if (action === "steer" || action === "queue_steer") return decodePuzzlerRequest(steerSchema, body, "steer build");
  if (action === "clear_queued_steer") return decodePuzzlerRequest(clearQueuedSteerSchema, body, "clear queued guidance");
  if (action === "continue") return decodePuzzlerRequest(continueSchema, body, "continue build");
  if (action === "discard_workspace") return decodePuzzlerRequest(discardSchema, body, "discard workspace");
  throw new PuzzlerError("Unsupported build control action.", 400);
}

async function requireOwnedBuild(db: DrizzleDB, ownerId: string, id: string) {
  await assertCompetitionOperator(db, ownerId);
  const [row] = await db.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId)));
  if (!row) throw new PuzzlerError("Build not found", 404);
  return row;
}

export async function applyBuildControl(db: DrizzleDB, ownerId: string, id: string, rawBody: unknown) {
  const control = parseControlRequest(rawBody);
  const row = await requireOwnedBuild(db, ownerId, id);
  const { input, progress } = await loadBuild(row);
  const runtime = await readBuildRuntime(db, id);
  const now = Date.now();

  if (control.action === "extend_time") {
    if (!activeStages.has(row.stage) && row.stage !== "needs_revision") {
      throw new PuzzlerError("Time can only be extended on an active or paused build.", 409);
    }
    const baseMs = Math.max(
      now,
      runtime?.workspaceDeadlineAt?.getTime() ?? progress.codex?.deadline ?? now,
    );
    const maxAllowedMs = now + MAX_WORKSPACE_MINUTES * 60_000;
    const nextDeadline = new Date(Math.min(maxAllowedMs, baseMs + control.addMinutes * 60_000));
    await appendBuildActivity(db, id, [{
      id: `control:extend:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: "info",
      title: `Extended workspace deadline by +${control.addMinutes}m`,
      text: `New deadline: ${nextDeadline.toISOString()}`,
    }], {
      workspaceDeadlineAt: nextDeadline,
    });
    return summarizeBuildRow(db, row);
  }

  if (control.action === "update_budget") {
    if (control.maxBuildCostUsd !== null && !Number.isFinite(control.maxBuildCostUsd)) {
      throw new PuzzlerError("Invalid build budget.", 400);
    }
    const microusd = control.maxBuildCostUsd === null ? -1 : Math.round(control.maxBuildCostUsd * 1_000_000);
    const workspaceId = runtime?.workspaceId ?? progress.codex?.id;
    const sessions = workspaceId && runtime?.workspaceStatus !== "closed" && runtime?.workspaceStatus !== "expired"
      ? codexSessions() : null;
    await upsertBuildRuntime(db, id, { maxBuildCostMicrousd: microusd });
    if (workspaceId && sessions) {
      const remaining = control.maxBuildCostUsd === null
        ? null
        : Math.max(0.01, control.maxBuildCostUsd - Math.max(0, progress.estimatedCostUsd - (progress.codex?.accounted ?? 0)));
      try {
        await updateWorkspaceSpendLimit(sessions, workspaceId, remaining, AbortSignal.timeout(15_000));
      } catch {
        // Best-effort sync; worker will also enforce the updated budget on next turn.
      }
    }
    await appendBuildActivity(db, id, [{
      id: `control:budget:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: "info",
      title: control.maxBuildCostUsd === null
        ? "Removed soft build budget limit"
        : `Updated soft build budget to $${control.maxBuildCostUsd.toFixed(2)}`,
    }]);
    return summarizeBuildRow(db, row);
  }

  if (control.action === "pause") {
    if (row.stage !== "authoring") {
      throw new PuzzlerError("Only an actively authoring Codex build can be paused.", 409);
    }
    await upsertBuildRuntime(db, id, {
      pauseRequestedAt: new Date(now),
      liveStep: "Pause requested · saving snapshot",
    });
    await appendBuildActivity(db, id, [{
      id: `control:pause:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: "in_progress",
      title: "Operator requested pause · cancelling current turn and saving WIP snapshot",
    }]);
    return summarizeBuildRow(db, row);
  }

  if (control.action === "steer" || control.action === "queue_steer") {
    const trimmed = control.steeringNote.trim();
    if (!trimmed) {
      throw new PuzzlerError("Enter guidance for the agent before submitting.", 400);
    }
    if (control.action === "steer" && row.stage !== "authoring") {
      throw new PuzzlerError("Immediate steering is only available while Codex is actively authoring. Queue guidance or continue once paused.", 409);
    }
    if (control.action === "queue_steer" && !activeStages.has(row.stage)) {
      throw new PuzzlerError("Queued guidance is only available while a build is running.", 409);
    }
    if (control.model) {
      const eligible = await eligibleBuilderModels(db);
      if (!eligible.some(item => item.catalogId === control.model)) {
        throw new PuzzlerError(`Selected model (${control.model}) is not an eligible OpenAI 6+ builder model.`, 400);
      }
    }
    const immediate = control.action === "steer";
    await writeBuildPendingControls(db, id, {
      steeringNote: trimmed,
      ...(control.model ? { nextModel: control.model } : {}),
      ...(control.reasoning ? { nextReasoning: control.reasoning } : {}),
      autoContinue: immediate,
      requestedAt: new Date(now).toISOString(),
    });
    if (immediate) {
      await upsertBuildRuntime(db, id, {
        pauseRequestedAt: new Date(now),
        liveStep: "Steering requested · pivoting current turn",
      });
    }
    const detailParts = [
      ...(control.model ? [`model ${control.model}`] : []),
      ...(control.reasoning ? [`reasoning ${control.reasoning}`] : []),
    ];
    await appendBuildActivity(db, id, [{
      id: `control:${control.action}:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: immediate ? "in_progress" : "info",
      title: immediate
        ? `Operator steered session${detailParts.length ? ` (${detailParts.join(" · ")})` : ""}`
        : `Queued guidance for next turn${detailParts.length ? ` (${detailParts.join(" · ")})` : ""}`,
      text: trimmed,
    }]);
    return summarizeBuildRow(db, row);
  }

  if (control.action === "clear_queued_steer") {
    await writeBuildPendingControls(db, id, null);
    await appendBuildActivity(db, id, [{
      id: `control:clear_steer:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: "info",
      title: "Cleared queued guidance",
    }]);
    return summarizeBuildRow(db, row);
  }

  if (control.action === "discard_workspace") {
    if (activeStages.has(row.stage)) {
      throw new PuzzlerError("Pause or cancel the build before discarding its workspace.", 409);
    }
    const workspaceId = runtime?.workspaceId ?? progress.codex?.id;
    if (workspaceId) {
      requireCodexApiKey();
      await closeWorkspace(workspaceId);
    }
    if (progress.codex) {
      delete progress.codex;
      const checkpoint = await storeJson(progress);
      await db.update(builds).set({ checkpoint, updatedAt: new Date(now) }).where(eq(builds.id, id));
    }
    await upsertBuildRuntime(db, id, {
      workspaceId: null,
      workspaceStatus: "closed",
      pauseRequestedAt: null,
      liveStep: "Workspace discarded (will reseed from latest saved files on continue)",
    });
    await appendBuildActivity(db, id, [{
      id: `control:discard:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: "info",
      title: "Discarded Codex workspace · next turn will reseed from saved files",
    }]);
    const [freshRow] = await db.select().from(builds).where(eq(builds.id, id));
    return summarizeBuildRow(db, freshRow ?? row);
  }

  // action === "continue": Warm-resume (or auto-cold-reseed if container expired) a paused/timed-out build in place!
  // Presentation-edit builds also support iterative warm follow-up directly from `review_ready`.
  if (control.action !== "continue") {
    throw new PuzzlerError("Unsupported build control action.", 400);
  }
  const canContinueFromReviewReady = input.kind === "presentation_edit" && row.stage === "review_ready";
  if (!["needs_revision", "failed"].includes(row.stage) && !canContinueFromReviewReady) {
    throw new PuzzlerError("Only a paused, timed-out, or stopped build can be continued.", 409);
  }
  if (input.kind !== "presentation_edit" && (!progress.design || !progress.audit)) {
    throw new PuzzlerError("This build stopped before design/audit completed. Use Edit and retry to start a new build.", 409);
  }
  if (control.model) {
    const eligible = await eligibleBuilderModels(db);
    if (!eligible.some(item => item.catalogId === control.model)) {
      throw new PuzzlerError(`Selected model (${control.model}) is not an eligible OpenAI 6+ builder model.`, 400);
    }
  }
  const addMinutes = control.addMinutes ?? input.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES;
  const nextDeadline = new Date(now + addMinutes * 60_000);
  const nextMaxBudgetMicrousd = control.maxBuildCostUsd === undefined
    ? runtime?.maxBuildCostMicrousd ?? null
    : control.maxBuildCostUsd === null
      ? -1
      : Math.round(control.maxBuildCostUsd * 1_000_000);

  const effectiveBudget = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, { maxBuildCostMicrousd: nextMaxBudgetMicrousd });
  if (effectiveBudget !== undefined && progress.estimatedCostUsd >= effectiveBudget) {
    throw new PuzzlerError(
      `Current spend ($${progress.estimatedCostUsd.toFixed(2)}) already meets or exceeds the $${effectiveBudget.toFixed(2)} budget. Increase or remove the budget before continuing.`,
      400,
    );
  }

  requireCodexApiKey();
  // Update budget on warm session if applicable
  if (progress.codex && control.maxBuildCostUsd !== undefined) {
    const remainingForSession = control.maxBuildCostUsd === null
      ? null
      : Math.max(0.01, control.maxBuildCostUsd - Math.max(0, progress.estimatedCostUsd - progress.codex.accounted));
    try {
      await updateWorkspaceSpendLimit(codexSessions(), progress.codex.id, remainingForSession, AbortSignal.timeout(15_000));
    } catch {
      // Best-effort; runCodexSubmission will also handle expired sessions.
    }
  }

  // Grant one extra attempt allowance if exhausted, update deadline/model/reasoning cleanly, and re-enqueue!
  // Normalize any legacy raw storage-SHA pending critic repair digest before continuation, and retain
  // criticPendingRepair across continuation so resubmitting unchanged/reordered source cannot bypass a critic gate.
  await normalizePendingCriticRepairDigests(progress, { db, buildId: row.id });
  const isRendering = progress.authoringPhase === "rendering" || progress.authoringPhase === "visual_critic";
  const pendingRepairDiagnostic = isRendering
    ? progress.criticPendingRepair?.visual?.diagnostic
    : progress.criticPendingRepair?.engine?.diagnostic;
  if (progress.authoringPhase === "engine_critic") progress.authoringPhase = "engine";
  if (progress.authoringPhase === "visual_critic") progress.authoringPhase = "rendering";
  if (isRendering && progress.criticStatus?.visual === "needs_action") {
    progress.criticStatus.visual = "routed_to_repair";
    if (!progress.criticPendingRepair?.visual && progress.draft) {
      progress.criticPendingRepair = {
        ...progress.criticPendingRepair,
        visual: {
          draftSha256: canonicalDraftDigest(await readJson(progress.draft)),
          diagnostic: (progress.diagnostic ?? "The visual_critic review requested repairs before passing.").slice(0, 1600),
        },
      };
    }
  } else if (!isRendering && progress.criticStatus?.engine === "needs_action") {
    progress.criticStatus.engine = "routed_to_repair";
    if (!progress.criticPendingRepair?.engine && progress.draft) {
      progress.criticPendingRepair = {
        ...progress.criticPendingRepair,
        engine: {
          draftSha256: canonicalDraftDigest(await readJson(progress.draft)),
          diagnostic: (progress.diagnostic ?? "The engine_critic review requested repairs before passing.").slice(0, 1600),
        },
      };
    }
  }
  progress.extraAttempts = (progress.extraAttempts ?? 0) + 1;
  if (progress.codex) {
    progress.codex.deadline = nextDeadline.getTime();
    delete progress.codex.budgetReached;
    delete progress.codex.pending;
  }
  if (control.model) {
    if (progress.models) {
      if (isRendering) progress.models.rendering = control.model;
      else progress.models.engine = control.model;
    }
    if (!isRendering) progress.model = control.model;
  }
  if (control.reasoning) {
    progress.reasoning = progress.reasoning ?? { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" };
    if (isRendering) progress.reasoning.rendering = control.reasoning;
    else progress.reasoning.engine = control.reasoning;
  }
  const priorDiagnostic = progress.diagnostic ?? pendingRepairDiagnostic;
  delete progress.diagnostic;

  const checkpoint = await storeJson(progress);
  const eventBody = await storeJson({ checkpoint, evidence: undefined });
  const hasPendingControls = Boolean(control.steeringNote?.trim() || priorDiagnostic || control.model || control.reasoning);
  const storedControls = hasPendingControls
    ? await storeJson({
        ...(control.steeringNote?.trim() ? { steeringNote: control.steeringNote.trim() } : {}),
        ...(priorDiagnostic ? { priorDiagnostic } : {}),
        ...(control.model ? { nextModel: control.model } : {}),
        ...(control.reasoning ? { nextReasoning: control.reasoning } : {}),
        requestedAt: new Date(now).toISOString(),
      })
    : undefined;
  const updatedRow = await db.transaction(async tx => {
    await assertCompetitionOperator(tx, ownerId);
    const [fresh] = await tx.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId))).for("update");
    if (!fresh) throw new PuzzlerError("Build not found", 404);
    if (!["needs_revision", "failed"].includes(fresh.stage) && !(input.kind === "presentation_edit" && fresh.stage === "review_ready")) {
      throw new PuzzlerError("Build state changed while continuing.", 409);
    }
    const sequence = fresh.head + 1;
    const [saved] = await tx.update(builds).set({
      checkpoint,
      stage: "authoring",
      head: sequence,
      ownerEpoch: null,
      leaseExpiresAt: null,
      updatedAt: new Date(now),
    }).where(eq(builds.id, id)).returning();
    await tx.insert(schema.competitionBuildEvents).values({
      buildId: id,
      ownerEpoch: `operator-continue:${ownerId}`,
      sequence,
      stage: "authoring",
      body: eventBody,
    });
    // Persist updated budget, deadline, steering controls, and cleared pause flag atomically
    // in the same transaction BEFORE the build becomes claimable or wakes a worker.
    await upsertBuildRuntime(tx, id, {
      workspaceStatus: "active",
      workspaceDeadlineAt: nextDeadline,
      maxBuildCostMicrousd: nextMaxBudgetMicrousd,
      pauseRequestedAt: null,
      ...(storedControls !== undefined ? { controls: storedControls } : {}),
      ...(control.model ? { activeModel: control.model } : {}),
      ...(control.reasoning ? { activeReasoning: control.reasoning } : {}),
      liveStep: "Resuming Codex workspace",
      lastActivityAt: new Date(now),
    });
    await schedulePuzzlerJob(tx, "puzzler_build", id, true);
    return saved!;
  });

  const noteParts = [`+${addMinutes}m window`];
  if (control.model) noteParts.push(`model ${control.model}`);
  if (control.reasoning) noteParts.push(`reasoning ${control.reasoning}`);
  if (control.steeringNote?.trim()) noteParts.push("with steering note");
  await appendBuildActivity(db, id, [{
    id: `control:continue:${now}`,
    at: new Date(now).toISOString(),
    stage: "authoring",
    kind: "control",
    status: "in_progress",
    title: `Operator continued build (${noteParts.join(" · ")})`,
    ...(control.steeringNote?.trim() ? { text: control.steeringNote.trim() } : {}),
  }]);

  return summarizeBuildRow(db, updatedRow);
}

async function fallbackRoomActivityImages(row: Awaited<ReturnType<typeof requireOwnedBuild>>): Promise<BuildActivityImage[]> {
  try {
    const { progress } = await loadBuild(row);
    if (!progress.roomAssets) return [];
    const storedRooms = await readJson(progress.roomAssets);
    return storedRooms.map((room, idx) => ({
      id: `room-${room.asset.id}-${idx}`,
      label: room.label,
      caption: room.purpose,
      viewport: "desktop" as const,
      width: room.asset.width,
      height: room.asset.height,
      mimeType: room.asset.mimeType,
      ref: room.bytesRef,
    }));
  } catch {
    return [];
  }
}

function serializeActivityEntry(buildId: string, entry: BuildActivityEntry) {
  const { images, ...rest } = entry;
  return {
    ...rest,
    ...(images && images.length > 0
      ? {
          images: images.map(img => ({
            id: img.id,
            label: img.label,
            ...(img.caption ? { caption: img.caption } : {}),
            ...(img.viewport ? { viewport: img.viewport } : {}),
            ...(img.width ? { width: img.width } : {}),
            ...(img.height ? { height: img.height } : {}),
            url: `/api/admin/puzzler/builds/${encodeURIComponent(buildId)}/images/${encodeURIComponent(img.id)}`,
          })),
        }
      : {}),
  };
}

export async function readBuildActivity(db: DrizzleDB, ownerId: string, id: string) {
  const row = await requireOwnedBuild(db, ownerId, id);
  const [doc, runtime, pending] = await Promise.all([
    readBuildActivityDoc(db, id),
    readBuildRuntime(db, id),
    readBuildPendingControls(db, id),
  ]);
  const hasAnyRoomImages = doc.entries.some(entry => entry.id === "stage:rooms:done" && entry.images && entry.images.length > 0);
  const fallbackRooms = !hasAnyRoomImages ? await fallbackRoomActivityImages(row) : [];
  const hydrated = doc.entries.map(entry => {
    if (entry.id === "stage:rooms:done" && (!entry.images || entry.images.length === 0) && fallbackRooms.length > 0) {
      return { ...entry, images: fallbackRooms };
    }
    return entry;
  });
  return {
    buildId: id,
    updatedAt: doc.updatedAt,
    entries: hydrated.map(entry => serializeActivityEntry(id, entry)),
    live: toBuildLiveSummary(runtime),
    queuedSteering: pending ?? null,
  };
}

export async function readBuildImage(db: DrizzleDB, ownerId: string, buildId: string, imageId: string): Promise<{ bytes: Buffer; mimeType: string }> {
  const row = await requireOwnedBuild(db, ownerId, buildId);
  const doc = await readBuildActivityDoc(db, buildId);
  let target: BuildActivityImage | undefined;
  for (const entry of doc.entries) {
    const found = entry.images?.find(img => img.id === imageId);
    if (found) {
      target = found;
      break;
    }
  }
  if (!target) {
    const fallbackRooms = await fallbackRoomActivityImages(row);
    target = fallbackRooms.find(img => img.id === imageId);
  }
  if (!target) throw new PuzzlerError("Build image not found", 404);
  const bytes = await readPayload(target.ref);
  return { bytes, mimeType: target.mimeType ?? "image/png" };
}

export async function readBuildTrace(db: DrizzleDB, ownerId: string, id: string) {
  await requireOwnedBuild(db, ownerId, id);
  const trace = await readBuildTraceDoc(db, id);
  return trace ?? {
    version: 1 as const,
    updatedAt: new Date().toISOString(),
    traces: [],
    receipts: [],
  };
}
