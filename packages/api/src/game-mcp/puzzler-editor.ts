import { and, eq } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { gameHref, gameReplayHref, gameResultsHref } from "@influence/engine/game-links";
import { isHouseModelCutoffActive, isModelRetired } from "@influence/engine/model-route-metadata";
import { schema, type DrizzleDB } from "../db";
import { getMcpWebBaseUrl } from "../services/mcp-oauth";
import { eligibleAgentContent } from "../services/agent-content-eligibility";
import { providerModelInventory } from "../routes/provider-models";
import { listPresentationRecordings } from "../services/puzzler/recordings";
import { readPuzzlerMatchDiagnostics } from "../services/puzzler/diagnostics";
import { PuzzlerError } from "../services/puzzler/journal";
import { listCompetitionLibrary } from "../services/puzzler/operations";
import { readPuzzlerScenePage } from "../services/puzzler/scene-source";
import { listPresentationRevisions } from "../services/puzzler/revisions";

/** Internal entity references are scoped to the current list. Player IDs remain p1 through pN. */
export const shortRef = (prefix: string, id: string) =>
  prefix +
  id
    .replace(/^sha256:/, "")
    .replaceAll("-", "")
    .slice(0, 10);
export function resolveRef<T>(rows: T[], key: (item: T) => string, ref: string): T {
  const matches = rows.filter((item) => key(item) === ref);
  if (matches.length !== 1) throw new PuzzlerError("Unknown or ambiguous reference. Read the current list again.", 404);
  return matches[0]!;
}

export async function editorLibrary(db: DrizzleDB) {
  const { versions } = await listCompetitionLibrary(db);
  return {
    versions: versions.map(({ digest, title, version, playerCount, status, checked }) => ({
      versionRef: shortRef("v", digest),
      title,
      version,
      playerCount,
      status,
      checked,
    })),
  };
}

export async function editorVersion(db: DrizzleDB, ref: string) {
  if (!/^v[0-9a-f]{10}$/.test(ref)) throw new PuzzlerError("Use a version reference from the competition library", 400);
  const { versions } = await listCompetitionLibrary(db, "sha256:" + ref.slice(1));
  return resolveRef(versions, (v) => shortRef("v", v.digest), ref);
}

export async function editorRecordings(db: DrizzleDB, versionDigest: string) {
  const { matches } = await listPresentationRecordings(db, versionDigest);
  const origin = getMcpWebBaseUrl();
  return {
    matches: matches.map(({ gameId, name, status, head, failure, failureCount, canRelease }) => ({
      recordingRef: shortRef("g", gameId),
      status,
      head,
      failure: failure ?? null,
      failureCount,
      canRelease,
      watchUrl: new URL(status === "completed" ? gameReplayHref(name) : gameHref(name), origin).toString(),
      resultsUrl: status === "completed" ? new URL(gameResultsHref(name), origin).toString() : null,
    })),
  };
}

export async function editorDiagnostics(db: DrizzleDB, gameId: string) {
  const diag = await readPuzzlerMatchDiagnostics(db, gameId);
  return {
    status: diag.status,
    gameStatus: diag.gameStatus,
    head: diag.head,
    failure: diag.failure,
    purpose: diag.purpose,
    startedAt: diag.startedAt,
    endedAt: diag.endedAt,
    maxProviderCostUsd: diag.maxProviderCostUsd,
    admissionError: diag.admissionError,
    cost: diag.cost,
    failures: diag.failures.map((item) => {
      const detail: Record<string, unknown> = {};
      if (item.error?.code) detail.code = item.error.code;
      if (item.error?.status !== undefined) detail.status = item.error.status;
      if (item.error?.privateDiagnostics !== undefined) detail.privateDiagnostics = item.error.privateDiagnostics;
      if (item.error?.providerAttempt !== undefined) detail.providerAttempt = item.error.providerAttempt;
      if (item.evidenceError) detail.evidenceError = item.evidenceError;
      return {
        createdAt: item.createdAt,
        sourceHead: item.sourceHead,
        reason: item.reason,
        stage: item.context?.stage ?? null,
        slot: item.context?.slot ?? null,
        actorId: item.context?.actorId ?? null,
        errorName: item.error?.name ?? null,
        errorMessage: item.error?.message ?? null,
        causeMessage: item.error?.cause?.message ?? null,
        detailJson: Object.keys(detail).length > 0 ? JSON.stringify(detail).slice(0, 4000) : null,
        evidenceUnavailable: item.evidenceUnavailable,
      };
    }),
    runOwners: diag.runOwners.map((owner) => ({
      status: owner.status,
      processId: owner.processId,
      acquiredAt: owner.acquiredAt,
      closedAt: owner.closedAt,
      lastPersistedEventSequence: owner.lastPersistedEventSequence,
      failureReason: owner.failureReason,
    })),
    providerAttempts: diag.providerAttempts.map((attempt) => ({
      actorId: attempt.actorId,
      action: attempt.action,
      slot: attempt.slot,
      attemptOrdinal: attempt.attemptOrdinal,
      status: attempt.status,
      catalogId: attempt.catalogId,
      modelName: attempt.modelName,
      outcomeKind: attempt.outcomeKind,
      outcomeMessage: attempt.outcomeMessage,
      disposition: attempt.disposition,
      startedAt: attempt.startedAt,
      completedAt: attempt.completedAt,
    })),
  };
}

export async function editorRecording(db: DrizzleDB, versionDigest: string, ref: string) {
  const { matches } = await listPresentationRecordings(db, versionDigest);
  return resolveRef(matches, (m) => shortRef("g", m.gameId), ref);
}

export function reviewKey(gameId: string, revision: string, generation: number, sourceDigest: string) {
  return shortRef("e", canonicalDigest({ gameId, revision, generation, sourceDigest }));
}

export async function editorPreview(
  db: DrizzleDB,
  gameId: string,
  revision: string,
  momentId?: string,
  audience: "combined" | "public" = "combined",
) {
  const index = await listPresentationRevisions(db, gameId);
  const current = await readPuzzlerScenePage(db, gameId, { kind: audience }, index.active);
  const proposed =
    revision === index.active ? current : await readPuzzlerScenePage(db, gameId, { kind: audience }, revision);
  if (!current || !proposed) return { status: "preparing" as const };
  const selected = momentId ? proposed.moments.find((m) => m.id === momentId) : proposed.moments[0];
  if (!selected) throw new PuzzlerError("Unknown moment in this recording", 404);
  const previous = new Map(current.moments.map((m) => [m.id, m]));
  const before = previous.get(selected.id);
  if (!before) throw new PuzzlerError("Presentation lost the accepted moment");
  const moments = proposed.moments.map((m) => ({
    id: m.id,
    title: m.scene.title,
    kind: m.scene.kind,
    changed: canonicalDigest(m) !== canonicalDigest(previous.get(m.id)),
  }));
  const search = new URLSearchParams({ moment: selected.id, revision: proposed.sourceDigest, audience });
  return {
    status: "ready" as const,
    generation: index.generation,
    publishedRevision: index.active,
    revision,
    audience,
    moments,
    before,
    proposed: selected,
    review: reviewKey(gameId, revision, index.generation, proposed.sourceDigest),
    previewUrl: new URL(`/admin/puzzler/editor/${gameId}?${search}`, getMcpWebBaseUrl()).toString(),
  };
}

export async function castChoices(db: DrizzleDB, userId: string) {
  const profiles = schema.agentProfiles;
  return db
    .select({ id: profiles.id, name: profiles.name })
    .from(profiles)
    .where(and(eq(profiles.userId, userId), eligibleAgentContent()));
}

export async function modelChoices(db: DrizzleDB) {
  const { models, cutoffs } = await providerModelInventory(process.env, true, undefined, db);
  return models
    .filter(
      (m) =>
        m.configured &&
        m.available !== false &&
        m.metadata?.rateCard &&
        !isModelRetired(m.metadata.documented) &&
        !isHouseModelCutoffActive(cutoffs?.[m.catalogId]) &&
        m.providerProfileId !== "lm-studio" &&
        m.providerProfileId !== "custom-openai-compatible",
    )
    .map((m) => m.catalogId);
}
