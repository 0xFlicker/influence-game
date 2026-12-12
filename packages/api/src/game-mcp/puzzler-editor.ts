import { and, eq } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { gameHref, gameReplayHref, gameResultsHref } from "@influence/engine/game-links";
import { isHouseModelCutoffActive, isModelRetired } from "@influence/engine/model-route-metadata";
import { schema, type DrizzleDB } from "../db";
import { getMcpWebBaseUrl } from "../services/mcp-oauth";
import { eligibleAgentContent } from "../services/agent-content-eligibility";
import { providerModelInventory } from "../routes/provider-models";
import { listPresentationRecordings } from "../services/puzzler/recordings";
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
    matches: matches.map(({ gameId, name, status, canRelease }) => ({
      recordingRef: shortRef("g", gameId),
      status,
      canRelease,
      watchUrl: new URL(status === "completed" ? gameReplayHref(name) : gameHref(name), origin).toString(),
      resultsUrl: status === "completed" ? new URL(gameResultsHref(name), origin).toString() : null,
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
