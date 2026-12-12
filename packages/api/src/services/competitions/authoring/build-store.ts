import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { competitionSeatCount } from "@influence/engine/competitions/manifest";
import { competitionBackgrounds, defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { outcomeRequirementSchema } from "@influence/engine/competitions/result";
import { canonicalDigest, digestSchema, objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { assertCompetitionOperator } from "../../puzzler/access";
import { decodePuzzlerRequest } from "../../puzzler/operations";
import { PuzzlerError } from "../../puzzler/journal";
import { fireAndForgetAsyncJob } from "../../cloud-job-dispatcher";
import { mapPayloadBatch, readJson, storeJson, type StoredPayload } from "../../payload-storage";
import type { PortablePackage } from "../portable-package";
import { installedPortablePackage } from "../portable-jobs";
import type { AuthorBrief, SourceDraft } from "./author-contract";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";
import type { CodexWorkspace } from "./codex-client";
import { authorModel, authorAvailable } from "./build-provider";

export const builds = schema.competitionBuilds;
export type BuildRow = typeof builds.$inferSelect;
export type BuildStage = BuildRow["stage"];
const active = ["designing", "specifying_tests", "authoring", "compiling", "checking", "interrupted"] as const;
export const activeBuild = inArray(builds.stage, [...active]);
export const claimable = and(activeBuild, or(isNull(builds.ownerEpoch), lte(builds.leaseExpiresAt, sql`now()`)));
export const lease = sql`now() + interval '120 seconds'`;

interface BuildRequest extends AuthorBrief {
  requestId: string;
  maxBuildAttempts: number;
  maxBuildCostUsd?: number;
  baseVersionDigest?: string;
}
const requestSchema = objectSchema({
  requestId: { type: "string", minLength: 1, maxLength: 120 },
  brief: { type: "string", minLength: 1, maxLength: 8000 }, seatCount: competitionSeatCount,
  outcome: outcomeRequirementSchema, backgroundId: { enum: competitionBackgrounds.map(room => room.id) },
  maxBuildAttempts: { type: "integer", minimum: 1, maximum: 3 },
  maxBuildCostUsd: { type: "number", exclusiveMinimum: 0 }, baseVersionDigest: digestSchema,
}, ["maxBuildCostUsd", "baseVersionDigest"]);

export function revisionChanges(base: PortablePackage, design: CompetitionDesign, audit: CompetitionDesignAudit) {
  const previous = new Map(base.design.rules.map(rule => [rule.id, rule.text]));
  const proposed = new Map(design.rules.map(rule => [rule.id, rule.text]));
  const rules = Array.from(new Set([...previous.keys(), ...proposed.keys()]))
    .map(id => ({ before: previous.get(id), after: proposed.get(id) }))
    .filter(change => change.before !== change.after);
  const oldCases = new Map(base.fixtures.fixtures.map(item => [item.id, canonicalDigest(item)]));
  const newCases = new Map(audit.fixtures.map(item => [item.id, canonicalDigest(item)]));
  return { rules, checks: {
    added: [...newCases.keys()].filter(id => !oldCases.has(id)),
    changed: [...newCases.keys()].filter(id => oldCases.has(id) && oldCases.get(id) !== newCases.get(id)),
    removed: [...oldCases.keys()].filter(id => !newCases.has(id)),
  } };
}

export interface BuildCheckpoint {
  changes?: ReturnType<typeof revisionChanges>;
  model: string;
  calls: { design: number; audit: number; implement: number };
  estimatedCostUsd: number;
  unpricedAttempts: number;
  pending?: string;
  diagnostic?: string;
  design?: StoredPayload<CompetitionDesign>;
  audit?: StoredPayload<CompetitionDesignAudit>;
  draft?: StoredPayload<SourceDraft>;
  codex?: CodexWorkspace;
}

export async function loadBuild(row: BuildRow) {
  const [input, progress] = await Promise.all([readJson(row.input) as Promise<BuildRequest>, readJson(row.checkpoint) as Promise<BuildCheckpoint>]);
  if (canonicalDigest(input) !== row.requestHash) throw new Error("Build inputs differ from the admitted request");
  return { input, progress };
}

async function summary(row: BuildRow) {
  const { input, progress } = await loadBuild(row);
  const design = progress.design && await readJson(progress.design);
  return { id: row.id, stage: row.stage, createdAt: row.createdAt.toISOString(), versionDigest: row.versionDigest ?? undefined,
    brief: input.brief, seatCount: input.seatCount, outcome: input.outcome, backgroundId: input.backgroundId,
    maxBuildAttempts: input.maxBuildAttempts, maxBuildCostUsd: input.maxBuildCostUsd, baseVersionDigest: input.baseVersionDigest,
    title: design?.title, rules: design?.rules.map(rule => rule.text), attempt: progress.calls.implement,
    estimatedCostUsd: progress.estimatedCostUsd, unpricedAttempts: progress.unpricedAttempts + Number(!!(progress.pending || progress.codex?.pending) && !active.some(stage => stage === row.stage)),
    diagnostic: progress.diagnostic, changes: progress.changes };
}

export async function readBuildBrief(db: DrizzleDB, digest: string) {
  const pkg = await installedPortablePackage(db, digest);
  return { seatCount: pkg.catalog.seatCount, outcome: pkg.catalog.outcome, backgroundId: pkg.catalog.backgroundId ?? defaultCompetitionBackgroundId,
    brief: pkg.brief, rules: pkg.design.rules.map(rule => rule.text) };
}

export async function listBuilds(db: DrizzleDB, ownerId: string) {
  const rows = await db.select().from(builds).where(eq(builds.ownerId, ownerId)).orderBy(desc(builds.createdAt)).limit(20);
  const recent = await mapPayloadBatch(rows, async row => {
    try { return await summary(row); }
    catch (error) {
      if (row.stage !== "failed") throw error;
      // Preserve access to the rest of the library when one failed job lost its source.
      console.error("[puzzler] failed build unavailable", row.id, error instanceof Error ? error.name : "unknown");
      return null;
    }
  });
  return { builds: recent.filter(build => build !== null), unreadable: recent.filter(build => !build).length,
    available: await authorAvailable(db), model: authorModel };
}

export async function readBuild(db: DrizzleDB, ownerId: string, id: string) {
  const [row] = await db.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId)));
  if (!row) throw new PuzzlerError("Build not found", 404);
  return summary(row);
}

export async function createBuild(db: DrizzleDB, ownerId: string, body: unknown) {
  const input = decodePuzzlerRequest<BuildRequest>(requestSchema, body, "game idea");
  if (!input.brief.trim()) throw new PuzzlerError("Describe the game or change you want.", 400);
  if (input.outcome.kind === "selection" && input.outcome.count > input.seatCount) throw new PuzzlerError("Selection exceeds the number of players.", 400);
  if (input.maxBuildCostUsd !== undefined && !Number.isFinite(input.maxBuildCostUsd)) throw new PuzzlerError("Invalid build budget.", 400);
  const requestHash = canonicalDigest(input);
  const identity = and(eq(builds.ownerId, ownerId), eq(builds.requestId, input.requestId));
  let [row] = await db.select().from(builds).where(identity);
  if (!row) {
    if (!await authorAvailable(db)) throw new PuzzlerError("The authoring model is unavailable in this environment.", 503);
    if (input.baseVersionDigest) await readBuildBrief(db, input.baseVersionDigest);
    const checkpoint = await storeJson<BuildCheckpoint>({ model: authorModel, calls: { design: 0, audit: 0, implement: 0 },
      estimatedCostUsd: 0, unpricedAttempts: 0 });
    const reference = await storeJson(input);
    row = await db.transaction(async tx => {
      await assertCompetitionOperator(tx, ownerId);
      await tx.insert(builds).values({ id: randomBytes(10).toString("hex"), ownerId, requestId: input.requestId,
        requestHash, stage: "designing", input: reference, checkpoint }).onConflictDoNothing();
      return (await tx.select().from(builds).where(identity))[0];
    });
  }
  if (!row || row.requestHash !== requestHash) throw new PuzzlerError("That build request was already used for another idea.");
  if (active.some(stage => stage === row.stage)) fireAndForgetAsyncJob("puzzler_build", row.id);
  return summary(row);
}

export async function cancelBuild(db: DrizzleDB, ownerId: string, id: string) {
  const row = await db.transaction(async tx => {
    await assertCompetitionOperator(tx, ownerId);
    const [job] = await tx.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId))).for("update");
    if (!job) throw new PuzzlerError("Build not found", 404);
    if (job.stage === "interrupted" || !active.some(s => s === job.stage)) return job;
    // Fence the current owner immediately. A durable cleanup claim reconciles
    // the paid turn even when the original container has already gone away.
    const cleanup = !!(await loadBuild(job)).progress.codex;
    const [saved] = await tx.update(builds).set({
      stage: cleanup ? "interrupted" : "cancelled", updatedAt: new Date(),
      ...(cleanup && { ownerEpoch: null, leaseExpiresAt: null }),
    }).where(eq(builds.id, id)).returning();
    return saved!;
  });
  if (row.stage === "interrupted") fireAndForgetAsyncJob("puzzler_build", id);
  return summary(row);
}

export type BuildTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
export function owned(row: BuildRow) {
  return and(eq(builds.id, row.id), eq(builds.ownerEpoch, row.ownerEpoch!), gt(builds.leaseExpiresAt, sql`now()`));
}

/** Keep each revision of the checkpoint reachable, including failed source and provider receipts. */
export async function checkpointBuild(tx: BuildTx, row: BuildRow, stage: BuildStage, progress: BuildCheckpoint,
  evidence?: StoredPayload, versionDigest?: string) {
  const checkpoint = await storeJson(progress);
  const ref = await storeJson({ checkpoint, evidence });
  const sequence = row.head + 1;
  const terminal = !active.some(s => s === stage);
  const [saved] = await tx.update(builds).set({
    checkpoint, stage, head: sequence, versionDigest, updatedAt: new Date(),
    ...(terminal && { ownerEpoch: null, leaseExpiresAt: null }),
  }).where(and(owned(row), eq(builds.head, row.head), stage === "cancelled" ? eq(builds.stage, row.stage === "interrupted" ? "interrupted" : "cancelled") : activeBuild)).returning();
  if (!saved) throw new Error("Build changed while accepting this step");
  await tx.insert(schema.competitionBuildEvents).values({ buildId: row.id, ownerEpoch: row.ownerEpoch!, sequence, stage, body: ref });
  return saved;
}
