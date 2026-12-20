import { and, asc, eq } from "drizzle-orm";
import { strFromU8, zipSync } from "fflate";
import { objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { readJson, type StoredPayload } from "../../payload-storage";
import { PuzzlerError } from "../../puzzler/journal";
import { decodePuzzlerRequest } from "../../puzzler/operations";
import type { SourceDraft } from "./author-contract";
import { BUILD_REASONING_EFFORTS, type BuildRoleModels, type BuildRoleReasoning } from "./build-provider";
import { readBuildRuntime } from "./build-runtime";
import { admitBuild, buildControls, builds, loadBuild, type BuildCheckpoint, type BuildRequest } from "./build-store";
import { editableDraftFiles } from "./codex-workspace";

const events = schema.competitionBuildEvents;
const modelIdSchema = { type: "string", minLength: 1, maxLength: 120 };
const reasoningEffortSchema = { enum: [...BUILD_REASONING_EFFORTS] };
const resumeSchema = objectSchema({
  ...buildControls,
  feedback: { type: "string", maxLength: 8000 },
  models: objectSchema({
    planning: modelIdSchema,
    engine: modelIdSchema,
    rendering: modelIdSchema,
    validator: modelIdSchema,
  }),
  reasoning: objectSchema({
    planning: reasoningEffortSchema,
    engine: reasoningEffortSchema,
    rendering: reasoningEffortSchema,
    validator: reasoningEffortSchema,
  }, ["planning", "engine", "rendering", "validator"]),
}, ["maxBuildCostUsd", "maxWorkspaceMinutes", "feedback", "models", "reasoning"]);

type ResumeRequest = Pick<BuildRequest, "requestId" | "maxBuildAttempts" | "maxBuildCostUsd" | "maxWorkspaceMinutes"> & {
  feedback?: string;
  models?: BuildRoleModels;
  reasoning?: Partial<BuildRoleReasoning>;
};

interface CheckpointRecord {
  key: string;
  attempt: number;
  kind: "submission" | "wip";
  createdAt: string;
  progress: BuildCheckpoint;
  draft: StoredPayload<SourceDraft>;
}

// Compiling transitions record completed submissions; wipDraft / runtime.wipSnapshot records
// salvaged work-in-progress snapshots harvested on timeout or operator pause.
async function submissions(db: DrizzleDB, ownerId: string, id: string) {
  const [build] = await db.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId)));
  if (!build) throw new PuzzlerError("Build not found", 404);
  const [rows, runtime, loaded] = await Promise.all([
    db.select({ body: events.body, createdAt: events.createdAt }).from(events)
      .where(and(eq(events.buildId, id), eq(events.stage, "compiling"))).orderBy(asc(events.sequence)),
    readBuildRuntime(db, id),
    loadBuild(build),
  ]);
  const drafts: CheckpointRecord[] = await Promise.all(rows.map(async row => {
    const { checkpoint } = await readJson(row.body) as { checkpoint: StoredPayload<BuildCheckpoint> };
    const progress = await readJson(checkpoint);
    if (!progress.draft || !progress.design || !progress.audit) throw new Error("Incomplete saved build submission");
    const totalAttempt = progress.calls.implement + (progress.criticCalls?.render ?? 0);
    return {
      key: String(totalAttempt),
      attempt: totalAttempt,
      kind: "submission" as const,
      createdAt: row.createdAt.toISOString(),
      progress,
      draft: progress.draft,
    };
  }));
  const wipRef = (runtime?.wipSnapshot as StoredPayload<SourceDraft> | null) ?? loaded.progress.wipDraft;
  if (wipRef && loaded.progress.design && loaded.progress.audit) {
    drafts.push({
      key: "wip",
      attempt: 0,
      kind: "wip",
      createdAt: (runtime?.wipSnapshotAt ?? build.updatedAt).toISOString(),
      progress: loaded.progress,
      draft: wipRef,
    });
  }
  return { build, drafts, loaded, runtime };
}

async function submission(db: DrizzleDB, ownerId: string, id: string, attempt: string) {
  const { build, drafts, loaded, runtime } = await submissions(db, ownerId, id);
  const selected = drafts.find(draft => draft.key === attempt || (attempt !== "wip" && draft.kind === "submission" && String(draft.attempt) === attempt));
  if (!selected) throw new PuzzlerError("Saved submission not found", 404);
  return { build, selected, loaded, runtime };
}

function textFiles(files: Record<string, Uint8Array>) {
  return Object.entries(files).map(([path, bytes]) => ({ path, content: strFromU8(bytes) }));
}

export async function listBuildCheckpoints(db: DrizzleDB, ownerId: string, id: string) {
  const { drafts } = await submissions(db, ownerId, id);
  const files = await Promise.all(drafts.map(async ({ draft }) => textFiles(editableDraftFiles(await readJson(draft)))));
  let previous = new Map<string, string>();
  const checkpoints = drafts.map(({ key, attempt, kind, createdAt }, index) => {
    const current = new Map(files[index]!.map(({ path, content }) => [path, content]));
    const names = Array.from(current.keys());
    const changes = {
      added: names.filter(path => !previous.has(path)),
      changed: names.filter(path => previous.has(path) && previous.get(path) !== current.get(path)),
      removed: Array.from(previous.keys()).filter(path => !current.has(path)),
    };
    previous = current;
    return { key, attempt, kind, createdAt, files: names, changes };
  });
  return { checkpoints };
}

async function submissionFiles(db: DrizzleDB, ownerId: string, id: string, attempt: string) {
  const { selected } = await submission(db, ownerId, id, attempt);
  return editableDraftFiles(await readJson(selected.draft));
}

export async function readBuildDraft(db: DrizzleDB, ownerId: string, id: string, attempt: string) {
  return { files: textFiles(await submissionFiles(db, ownerId, id, attempt)) };
}

export async function downloadBuildDraft(db: DrizzleDB, ownerId: string, id: string, attempt: string) {
  return zipSync(await submissionFiles(db, ownerId, id, attempt), { level: 1, mtime: new Date(2000, 0, 1) });
}

export async function resumeBuild(db: DrizzleDB, ownerId: string, id: string, attempt: string, body: unknown) {
  const { feedback, models, reasoning, ...controls } = decodePuzzlerRequest<ResumeRequest>(resumeSchema, body, "build repair");
  const { build, selected, loaded, runtime } = await submission(db, ownerId, id, attempt);
  if (!["failed", "needs_revision", "cancelled"].includes(build.stage)) {
    throw new PuzzlerError("Only a stopped or unsuccessful build can be resumed.");
  }
  const { input, progress } = loaded;
  const resolvedModels = models ?? progress.models ?? input.models;
  const resolvedReasoning = reasoning ?? progress.reasoning ?? input.reasoning;
  const resolvedRooms = selected.progress.roomAssets ?? progress.roomAssets;
  const resolvedRoomAttempted = selected.progress.roomGenerationAttempted ?? progress.roomGenerationAttempted;
  const resolvedSessionTitle = runtime?.sessionTitle ?? progress.sessionTitle ?? selected.progress.sessionTitle;
  const resolvedWorkspaceMinutes = controls.maxWorkspaceMinutes ?? input.maxWorkspaceMinutes;
  // Link a new paid job to this exact submission or WIP snapshot. Preserves frozen rules,
  // independent checks, and generated custom House room assets without regenerating them.
  return admitBuild(db, ownerId, {
    ...controls,
    ...(resolvedWorkspaceMinutes !== undefined && { maxWorkspaceMinutes: resolvedWorkspaceMinutes }),
    brief: input.brief, seatCount: input.seatCount, backgroundId: input.backgroundId, outcome: input.outcome,
    ...(input.baseVersionDigest && { baseVersionDigest: input.baseVersionDigest }),
    ...(input.referenceVersionDigest && { referenceVersionDigest: input.referenceVersionDigest }),
    ...(resolvedModels && { models: resolvedModels }),
    ...(resolvedReasoning && { reasoning: resolvedReasoning }),
    resume: {
      buildId: build.id,
      attempt: selected.attempt,
      kind: selected.kind,
      ...(feedback && { feedback }),
    },
  }, {
    initialDraft: selected.draft,
    reference: selected.progress.reference ?? progress.reference,
    changes: selected.progress.changes ?? progress.changes,
    design: selected.progress.design,
    audit: selected.progress.audit,
    ...(resolvedRooms ? { roomAssets: resolvedRooms } : {}),
    ...(resolvedRoomAttempted !== undefined ? { roomGenerationAttempted: resolvedRoomAttempted } : {}),
    ...(resolvedSessionTitle ? { sessionTitle: resolvedSessionTitle } : {}),
    diagnostic: selected.kind === "wip" || selected.attempt === progress.calls.implement + (progress.criticCalls?.render ?? 0)
      ? progress.diagnostic
      : undefined,
  });
}
