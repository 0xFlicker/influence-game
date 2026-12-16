import { and, eq } from "drizzle-orm";
import { objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { assertCompetitionOperator } from "../../puzzler/access";
import { PuzzlerError } from "../../puzzler/journal";
import { decodePuzzlerRequest } from "../../puzzler/operations";
import { schedulePuzzlerJob } from "../../cloud-job-dispatcher";
import { storeJson } from "../../payload-storage";
import {
  BUILD_REASONING_EFFORTS, eligibleBuilderModels, type BuildReasoningEffort,
} from "./build-provider";
import {
  appendBuildActivity, readBuildActivityDoc, readBuildRuntime, readBuildTraceDoc,
  resolveEffectiveBudgetUsd, toBuildLiveSummary, upsertBuildRuntime, writeBuildPendingControls,
} from "./build-runtime";
import {
  builds, DEFAULT_WORKSPACE_MINUTES, loadBuild, MAX_WORKSPACE_MINUTES, summarizeBuildRow,
} from "./build-store";
import { closeWorkspace, codexSessions, updateWorkspaceSpendLimit } from "./codex-client";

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

type BuildControlBody =
  | { action: "extend_time"; addMinutes: number }
  | { action: "update_budget"; maxBuildCostUsd: number | null }
  | { action: "pause" }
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
    await upsertBuildRuntime(db, id, { maxBuildCostMicrousd: microusd });
    const workspaceId = runtime?.workspaceId ?? progress.codex?.id;
    if (workspaceId && runtime?.workspaceStatus !== "closed" && runtime?.workspaceStatus !== "expired") {
      const remaining = control.maxBuildCostUsd === null
        ? null
        : Math.max(0.01, control.maxBuildCostUsd - Math.max(0, progress.estimatedCostUsd - (progress.codex?.accounted ?? 0)));
      try {
        await updateWorkspaceSpendLimit(codexSessions(), workspaceId, remaining, AbortSignal.timeout(15_000));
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

  if (control.action === "discard_workspace") {
    if (activeStages.has(row.stage)) {
      throw new PuzzlerError("Pause or cancel the build before discarding its workspace.", 409);
    }
    const workspaceId = runtime?.workspaceId ?? progress.codex?.id;
    if (workspaceId) {
      await closeWorkspace(workspaceId);
    }
    await upsertBuildRuntime(db, id, {
      workspaceStatus: "closed",
      pauseRequestedAt: null,
      liveStep: "Workspace discarded",
    });
    await appendBuildActivity(db, id, [{
      id: `control:discard:${now}`,
      at: new Date(now).toISOString(),
      stage: row.stage,
      kind: "control",
      status: "info",
      title: "Discarded parked Codex workspace",
    }]);
    return summarizeBuildRow(db, row);
  }

  // action === "continue": Warm-resume (or auto-cold-reseed if container expired) a paused/timed-out build in place!
  if (!["needs_revision", "failed"].includes(row.stage)) {
    throw new PuzzlerError("Only a paused, timed-out, or stopped build can be continued.", 409);
  }
  if (!progress.design || !progress.audit) {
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
  const isRendering = progress.authoringPhase === "rendering" || progress.authoringPhase === "visual_critic";
  if (progress.authoringPhase === "engine_critic") progress.authoringPhase = "engine";
  if (progress.authoringPhase === "visual_critic") progress.authoringPhase = "rendering";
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
  delete progress.diagnostic;

  const checkpoint = await storeJson(progress);
  const eventBody = await storeJson({ checkpoint, evidence: undefined });
  const updatedRow = await db.transaction(async tx => {
    await assertCompetitionOperator(tx, ownerId);
    const [fresh] = await tx.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId))).for("update");
    if (!fresh) throw new PuzzlerError("Build not found", 404);
    if (!["needs_revision", "failed"].includes(fresh.stage)) {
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
    await schedulePuzzlerJob(tx, "puzzler_build", id, true);
    return saved!;
  });

  if (control.steeringNote?.trim() || control.model || control.reasoning) {
    await writeBuildPendingControls(db, id, {
      ...(control.steeringNote?.trim() ? { steeringNote: control.steeringNote.trim() } : {}),
      ...(control.model ? { nextModel: control.model } : {}),
      ...(control.reasoning ? { nextReasoning: control.reasoning } : {}),
      requestedAt: new Date(now).toISOString(),
    });
  }

  await upsertBuildRuntime(db, id, {
    workspaceStatus: "active",
    workspaceDeadlineAt: nextDeadline,
    maxBuildCostMicrousd: nextMaxBudgetMicrousd,
    pauseRequestedAt: null,
    ...(control.model ? { activeModel: control.model } : {}),
    ...(control.reasoning ? { activeReasoning: control.reasoning } : {}),
    liveStep: "Resuming Codex workspace",
    lastActivityAt: new Date(now),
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

export async function readBuildActivity(db: DrizzleDB, ownerId: string, id: string) {
  await requireOwnedBuild(db, ownerId, id);
  const [doc, runtime] = await Promise.all([
    readBuildActivityDoc(db, id),
    readBuildRuntime(db, id),
  ]);
  return {
    buildId: id,
    updatedAt: doc.updatedAt,
    entries: doc.entries,
    live: toBuildLiveSummary(runtime),
  };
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
