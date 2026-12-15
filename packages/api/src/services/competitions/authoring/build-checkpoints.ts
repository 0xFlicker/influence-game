import { and, asc, eq } from "drizzle-orm";
import { strFromU8, zipSync } from "fflate";
import { objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { readJson, type StoredPayload } from "../../payload-storage";
import { PuzzlerError } from "../../puzzler/journal";
import { decodePuzzlerRequest } from "../../puzzler/operations";
import { admitBuild, buildControls, builds, loadBuild, type BuildCheckpoint, type BuildRequest } from "./build-store";
import { editableDraftFiles } from "./codex-workspace";

const events = schema.competitionBuildEvents;
const resumeSchema = objectSchema({
  ...buildControls, feedback: { type: "string", maxLength: 8000 },
}, ["maxBuildCostUsd", "feedback"]);
type ResumeRequest = Pick<BuildRequest, "requestId" | "maxBuildAttempts" | "maxBuildCostUsd"> & { feedback?: string };

// Only a compiling transition records a fresh submission. Other checkpoints can
// repeat a draft whilst checking it or carry a provider receipt and no draft.
async function submissions(db: DrizzleDB, ownerId: string, id: string) {
  const [build] = await db.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId)));
  if (!build) throw new PuzzlerError("Build not found", 404);
  const rows = await db.select({body: events.body, createdAt: events.createdAt}).from(events)
    .where(and(eq(events.buildId, id), eq(events.stage, "compiling"))).orderBy(asc(events.sequence));
  const drafts = await Promise.all(rows.map(async row => {
    const { checkpoint } = await readJson(row.body) as { checkpoint: StoredPayload<BuildCheckpoint> };
    const progress = await readJson(checkpoint);
    if (!progress.draft || !progress.design || !progress.audit) throw new Error("Incomplete saved build submission");
    const totalAttempt = progress.calls.implement + (progress.criticCalls?.render ?? 0);
    return { attempt: totalAttempt, createdAt: row.createdAt.toISOString(), progress, draft: progress.draft };
  }));
  return { build, drafts };
}

async function submission(db: DrizzleDB, ownerId: string, id: string, attempt: string) {
  const { build, drafts } = await submissions(db, ownerId, id);
  const selected = drafts.find(draft => String(draft.attempt) === attempt);
  if (!selected) throw new PuzzlerError("Saved submission not found", 404);
  return { build, selected };
}

function textFiles(files: Record<string, Uint8Array>) {
  return Object.entries(files).map(([path, bytes]) => ({ path, content: strFromU8(bytes) }));
}

export async function listBuildCheckpoints(db: DrizzleDB, ownerId: string, id: string) {
  const { drafts } = await submissions(db, ownerId, id);
  const files = await Promise.all(drafts.map(async ({ draft }) => textFiles(editableDraftFiles(await readJson(draft)))));
  let previous = new Map<string,string>();
  const checkpoints = drafts.map(({ attempt, createdAt }, index) => {
    const current = new Map(files[index]!.map(({path, content}) => [path, content]));
    const names = Array.from(current.keys());
    const changes = {
      added: names.filter(path => !previous.has(path)),
      changed: names.filter(path => previous.has(path) && previous.get(path) !== current.get(path)),
      removed: Array.from(previous.keys()).filter(path => !current.has(path)),
    };
    previous = current;
    return { attempt, createdAt, files: names, changes };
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
  const { feedback, ...controls } = decodePuzzlerRequest<ResumeRequest>(resumeSchema, body, "build repair");
  const { build, selected } = await submission(db, ownerId, id, attempt);
  if (!["failed", "needs_revision", "cancelled"].includes(build.stage)) {
    throw new PuzzlerError("Only a stopped or unsuccessful build can be resumed.");
  }
  const { input, progress } = await loadBuild(build);
  // Link a new paid job to this exact submission. Never reuse the old workspace,
  // spend ledger, in-flight reservations, or operator-selected checks.
  return admitBuild(db, ownerId, {
    ...controls, brief: input.brief, seatCount: input.seatCount, backgroundId: input.backgroundId, outcome: input.outcome,
    ...(input.baseVersionDigest && { baseVersionDigest: input.baseVersionDigest }),
    ...(input.referenceVersionDigest && { referenceVersionDigest: input.referenceVersionDigest }),
    ...(input.models && { models: input.models }),
    resume: { buildId: build.id, attempt: selected.attempt, ...(feedback && { feedback }) },
  }, {
    initialDraft: selected.draft, reference: selected.progress.reference, changes: selected.progress.changes,
    design: selected.progress.design, audit: selected.progress.audit,
    diagnostic: selected.attempt === progress.calls.implement + (progress.criticCalls?.render ?? 0) ? progress.diagnostic : undefined,
  });
}
