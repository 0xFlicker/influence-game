import { competitionRoster, competitionRosterBounds } from "@influence/engine/competitions/manifest";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { assertCompetitionOperator } from "./access";
import { canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { houseCommissionSchema, type HouseCommission } from "@influence/engine/competitions/result";
import { validateCommission } from "@influence/engine/competitions/result";
import { createLlmClientFromEnv, resolveProviderManifest, type Personality, type ResolvedProviderManifestEntry } from "@influence/engine";
import { getHousePersonaDetails, HOUSE_CAST, HOUSE_PERSONA_KEYS } from "@influence/engine/house-personas";
import { houseFullBodyUrl, housePortraitUrl } from "@influence/engine/house-character-art";
import { packageDigest } from "@influence/engine/competitions/package-integrity";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import { eligibleAgentContent } from "../agent-content-eligibility";
import { isHouseModelCutoffActive, isModelRetired, modelRouteMetadata } from "@influence/engine/model-route-metadata";
import { readModelLifecycle } from "../model-lifecycle-settings";
import { readJson } from "../payload-storage";
import { currentRulesCheck, requireRulesCheck } from "../competitions/qualification/version-checks";
import { assertModelMatch, PuzzlerError, type PuzzlerSeat } from "./journal";
import { withCloudGameLaunch } from "../cloud-job-dispatcher";
import { checkGameStartAdmissionInTransaction } from "../deployment-admission";
import { createPackageMatch, loadPackageAdmission, sceneManifest, type PuzzlerReasoningEffort } from "./package-runtime";
import { readPuzzlerSceneView } from "./scene-source";
import { executionDeadline, PUZZLER_EXECUTION_WINDOW_MS } from "./execution-window";

const id = { type: "string", minLength: 1, maxLength: 200 };
const reasoningEffortSchema = { enum: ["low", "medium", "high"] };
const puzzlerSeatChoiceSchema = {
  oneOf: [
    objectSchema({ model: id, agentProfileId: id }),
    objectSchema({ model: id, housePersona: { enum: [...HOUSE_PERSONA_KEYS] } }),
  ],
};
export const createPuzzlerInputSchema = objectSchema({ requestId: id, versionDigest: id, seed: id, commission: houseCommissionSchema,
  seats: { type: "array", ...competitionRosterBounds, items: puzzlerSeatChoiceSchema },
  maxProviderCostUsd: { type: "number", exclusiveMinimum: 0 }, qualification: { type: "boolean" },
  reasoningEffort: reasoningEffortSchema,
  fallbackModel: id,
}, ["maxProviderCostUsd", "qualification", "reasoningEffort", "fallbackModel"]);
export const runPuzzlerInputSchema = objectSchema({ policy: { const: "models" } });
export type CreatePuzzlerSeatInput =
  | { model: string; agentProfileId: string }
  | { model: string; housePersona: Personality };
export interface CreatePuzzlerInput { requestId: string; versionDigest: string; seed: string; commission: HouseCommission; seats: CreatePuzzlerSeatInput[]; maxProviderCostUsd?: number; qualification?: boolean; reasoningEffort?: PuzzlerReasoningEffort; fallbackModel?: string }
export function decodePuzzlerRequest<T>(schema: object, value: unknown, label: string): T {
  try { return validateValue<T>(schema, value, label); }
  catch (error) { throw new PuzzlerError(error instanceof Error ? error.message : `Invalid ${label}`, 400); }
}
/** Audience scopes the projection only. All scopes require the same current operator permission. */
export type PuzzlerReadAudience = "combined" | "public" | "operator";
/** For authenticated operator routes. */
export async function resolvePuzzlerGame(db: DrizzleDB, key: string) {
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "puzzler"), or(eq(schema.games.id, key), eq(schema.games.slug, key))));
  if (!game) throw new PuzzlerError("Puzzler match not found", 404);
  return game;
}
/** Operational coordinates belong to the explicit operator read, not the movie picture. */
export async function readPuzzlerAudienceView(db: DrizzleDB, gameId: string, audience: PuzzlerReadAudience, sequence?: number) {
  if (sequence !== undefined && (audience !== "operator" || !Number.isSafeInteger(sequence) || sequence < 1)) throw new PuzzlerError("Use the audience-scoped replay source for historical moments", 400);
  const projection = await readPuzzlerSceneView(db, gameId, { kind: audience }, sequence);
  if (!projection) return;
  const { source, head, ...view } = projection;
  return audience === "operator" ? { ...view, source, head } : view;
}
export async function listCompetitionLibrary(db: DrizzleDB, digestPrefix?: string) {
  const rows = await db.select({
    digest: schema.competitionVersions.digest,
    competitionId: schema.competitions.id,
    slug: schema.competitions.slug,
    title: schema.competitions.title,
    version: schema.competitionVersions.version,
    status: schema.competitionVersions.status,
    createdAt: schema.competitionVersions.createdAt,
    manifest: schema.competitionVersions.manifest,
    qualification: schema.competitionVersions.qualification,
    portableSourceDigest: schema.competitionVersions.portableSourceDigest,
  }).from(schema.competitionVersions)
    .innerJoin(schema.competitions, eq(schema.competitions.id, schema.competitionVersions.competitionId))
    .where(digestPrefix ? sql`starts_with(${schema.competitionVersions.digest}, ${digestPrefix})` : undefined);
  const digests = rows.map(row => row.digest);
  const matchStatRows = digests.length > 0
    ? await db.select({
        versionDigest: schema.puzzlerMatches.versionDigest,
        status: schema.puzzlerMatches.status,
        total: sql<number>`count(*)::int`,
      })
        .from(schema.puzzlerMatches)
        .where(inArray(schema.puzzlerMatches.versionDigest, digests))
        .groupBy(schema.puzzlerMatches.versionDigest, schema.puzzlerMatches.status)
    : [];
  const statsByDigest = new Map<string, { total: number; running: number; interrupted: number; completed: number }>();
  for (const stat of matchStatRows) {
    const entry = statsByDigest.get(stat.versionDigest) ?? { total: 0, running: 0, interrupted: 0, completed: 0 };
    const count = Number(stat.total) || 0;
    entry.total += count;
    if (stat.status === "running") entry.running += count;
    else if (stat.status === "interrupted") entry.interrupted += count;
    else if (stat.status === "completed") entry.completed += count;
    statsByDigest.set(stat.versionDigest, entry);
  }
  const versions = await Promise.all(rows.map(async ({ manifest: reference, qualification, portableSourceDigest, createdAt, ...row }) => {
    const saved = await readJson(reference) as CompetitionManifest;
    if (saved.sdkVersion !== "3") return null;
    const manifest = sceneManifest(saved);
    if (packageDigest(manifest) !== row.digest) throw new Error("Competition library manifest identity mismatch");
    const { criteriaId, tiePolicyId, seatCount } = manifest.game;
    const check = await currentRulesCheck({ ...row, qualification, portableSourceDigest });
    const rooms = manifest.presentation.assets
      .filter(asset => asset.role === "background")
      .map(asset => ({
        id: asset.id,
        mimeType: asset.mimeType,
        width: asset.width,
        height: asset.height,
        provenance: asset.provenance,
        url: `/api/admin/puzzler/versions/${encodeURIComponent(row.digest)}/rooms/${encodeURIComponent(asset.id)}`,
      }));
    return {
      ...row,
      createdAt: createdAt instanceof Date ? createdAt.toISOString() : String(createdAt),
      title: manifest.title,
      playerCount: seatCount,
      criteriaId,
      tiePolicyId,
      checked: row.status === "qualified" || !!check,
      checkedOutcome: check?.commission.outcome ?? null,
      rooms,
      matchStats: statsByDigest.get(row.digest) ?? { total: 0, running: 0, interrupted: 0, completed: 0 },
    };
  }));
  return { versions: versions.filter(row => row !== null) };
}
/** Recover an accepted create before rereading mutable profile/catalog state.
 * Compare caller-owned choices, then bind the seed-derived setup and commission
 * to the original input without replacing any frozen profile content. */
async function existingOperatorPuzzlerMatch(db: DrizzleDB, ownerId: string, input: CreatePuzzlerInput): Promise<{ gameId: string } | null> {
  const [previous] = await db.select({ gameId: schema.puzzlerMatches.gameId }).from(schema.puzzlerMatches)
    .where(and(eq(schema.puzzlerMatches.ownerId, ownerId), eq(schema.puzzlerMatches.requestId, input.requestId)));
  if (!previous) return null;
  const { row, input: frozen } = await loadPackageAdmission(db, previous.gameId);
  const choices = frozen.seats.map(({ model, agentProfileId, housePersona }) => (
    housePersona ? { model, housePersona } : { model, agentProfileId }
  ));
  if (input.maxProviderCostUsd !== frozen.maxProviderCostUsd ||
      input.reasoningEffort !== frozen.reasoningEffort ||
      input.fallbackModel !== frozen.fallbackModel ||
      canonicalDigest(input.seats) !== canonicalDigest(choices)) throw new PuzzlerError("Request ID has different frozen inputs");
  const initialize = { ...frozen.initialize, seed: input.seed, commission: input.commission };
  const retryInput = { ...frozen, initialize, purpose: input.qualification ? "qualification" : "play" };
  if (canonicalDigest({ versionDigest: input.versionDigest, input: retryInput }) !== row.requestHash) throw new PuzzlerError("Request ID has different frozen inputs");
  return { gameId: previous.gameId };
}

/** Freeze the current published profile and the operator’s chosen model for each seat. */
export async function createOperatorPuzzlerMatch(db: DrizzleDB, ownerId: string, value: unknown) {
  await assertCompetitionOperator(db, ownerId);
  const input = decodePuzzlerRequest<CreatePuzzlerInput>(createPuzzlerInputSchema, value, "Puzzler creation input");
  if (input.maxProviderCostUsd !== undefined && !Number.isFinite(input.maxProviderCostUsd)) throw new PuzzlerError("A model budget must be finite", 400);
  const existing = await existingOperatorPuzzlerMatch(db, ownerId, input);
  if (existing) return existing;
  const profileIds = input.seats.flatMap(seat => ("agentProfileId" in seat ? [seat.agentProfileId] : []));
  const housePersonas = input.seats.flatMap(seat => ("housePersona" in seat ? [seat.housePersona] : []));
  if (new Set(profileIds).size !== profileIds.length || new Set(housePersonas).size !== housePersonas.length) {
    throw new PuzzlerError("Pick a different agent for each seat", 400);
  }
  const roster = competitionRoster(input.seats.length);
  try { validateCommission(input.commission, roster); }
  catch (error) { throw new PuzzlerError(error instanceof Error ? error.message : "Invalid House commission", 400); }
  const check = input.qualification ? await requireRulesCheck(db, input.versionDigest, input.commission) : null;
  const [profiles, { cutoffs }] = await Promise.all([
    profileIds.length > 0
      ? db.select().from(schema.agentProfiles).where(and(eq(schema.agentProfiles.userId, ownerId),
        inArray(schema.agentProfiles.id, profileIds), eligibleAgentContent()))
      : Promise.resolve([]),
    readModelLifecycle(db),
  ]);
  const routes = new Map<string, ResolvedProviderManifestEntry>();
  const resolveSeatModelRoute = (catalogId: string, label: string): ResolvedProviderManifestEntry => {
    let providerRoute = routes.get(catalogId);
    if (!providerRoute) {
      try { providerRoute = resolveProviderManifest([{ catalogId }])[0]; }
      catch { throw new PuzzlerError(`${label} must select an available catalog model`, 400); }
      const metadata = modelRouteMetadata(catalogId);
      if (!providerRoute || catalogId !== providerRoute.catalogId || !providerRoute.model.capabilities.supportsStructuredOutput
        || !metadata.rateCard || isModelRetired(metadata.documented)
        || isHouseModelCutoffActive(cutoffs[catalogId]) || !createLlmClientFromEnv(process.env, { providerProfileId: providerRoute.providerProfile.id, coordinated: true })) {
        throw new PuzzlerError(`${label} needs a configured model with structured output and known pricing`, 400);
      }
      routes.set(catalogId, providerRoute);
    }
    return providerRoute;
  };
  const fallbackRoute = input.fallbackModel
    ? resolveSeatModelRoute(input.fallbackModel, "Fallback model")
    : undefined;
  const seats: PuzzlerSeat[] = input.seats.map((seat, index) => {
    const playerId = roster[index]!;
    const providerRoute = resolveSeatModelRoute(seat.model, `Seat ${playerId}`);
    const fallbackFields = fallbackRoute && fallbackRoute.catalogId !== providerRoute.catalogId
      ? {
          fallbackModel: fallbackRoute.catalogId,
          providerRoutes: resolveProviderManifest([
            { catalogId: providerRoute.catalogId },
            { catalogId: fallbackRoute.catalogId, maxCallsPerGame: 1000 },
          ]),
        }
      : {};
    if ("housePersona" in seat) {
      const member = HOUSE_CAST.find(candidate => candidate.personality === seat.housePersona);
      if (!member) throw new PuzzlerError(`Seat ${playerId} references an unknown House character`, 400);
      const { personalityBlurb } = getHousePersonaDetails(member.personality);
      return {
        id: playerId,
        model: seat.model,
        agentProfileId: null,
        ownerId: null,
        housePersona: member.personality,
        name: member.name,
        avatarUrl: housePortraitUrl(member.name, member.personality),
        fullBodyReferenceUrl: houseFullBodyUrl(member.name, member.personality),
        portraitCrop: null,
        headPosition: null,
        providerRoute,
        ...fallbackFields,
        character: {
          name: member.name,
          personality: personalityBlurb,
          backstory: "",
          performanceInstructions: null,
          gender: member.gender,
        },
      };
    }
    const profile = profiles.find(item => item.id === seat.agentProfileId);
    if (!profile) throw new PuzzlerError("Choose one of your published agents for each seat", 400);
    const { name, avatarUrl, fullBodyReferenceUrl, portraitCrop, headPosition, personality, backstory, performanceInstructions, gender } = profile;
    return { ...seat, id: playerId, ownerId: profile.userId, name, avatarUrl, fullBodyReferenceUrl, portraitCrop, headPosition, providerRoute, ...fallbackFields,
      character: { name, personality, backstory: backstory ?? "", performanceInstructions, gender } };
  });
  const purpose = input.qualification ? "qualification" : "play";
  const versions = schema.competitionVersions;
  const [version] = await db.select({ manifest: versions.manifest, status: versions.status })
    .from(versions).where(eq(versions.digest, input.versionDigest));
  if (!version || (purpose === "play" && version.status !== "qualified")) throw new PuzzlerError("Select a released version to play");
  const manifest = sceneManifest(await readJson(version.manifest) as CompetitionManifest);
  const digest = packageDigest(manifest);
  if (digest !== input.versionDigest) throw new Error("Stored competition manifest identity mismatch");
  try {
    const { game } = manifest;
    const expectedSeats = game.seatCount;
    if (roster.length !== expectedSeats) throw new PuzzlerError(`This package requires ${expectedSeats} seats`, 400);
    const initialize = { roster, seed: input.seed, config: game.config, commission: input.commission };
    const gameId = await createPackageMatch(db, ownerId, input.requestId, { packageDigest: digest, manifest }, { sdk: 3, purpose, initialize, seats,
      ...(input.maxProviderCostUsd !== undefined && { maxProviderCostUsd: input.maxProviderCostUsd }),
      ...(input.reasoningEffort !== undefined && { reasoningEffort: input.reasoningEffort }),
      ...(input.fallbackModel !== undefined && { fallbackModel: input.fallbackModel }),
      ...(check && { checkDigest: check.reference.sha256 }) });
    return { gameId };
  } catch (error) {
    // Another identical create may have frozen a profile before it changed while
    // this request was hydrating. Adopt that winner under the same input checks.
    if (error instanceof PuzzlerError && error.status === 409) {
      const accepted = await existingOperatorPuzzlerMatch(db, ownerId, input);
      if (accepted) return accepted;
    }
    throw error;
  }
}
export async function startOperatorPuzzlerMatch(db: DrizzleDB, gameId: string, policy: "models", actor: string) {
  await assertCompetitionOperator(db, actor);
  if (policy !== "models") throw new PuzzlerError("Puzzler requires a model execution policy", 400);
  const { row, input } = await loadPackageAdmission(db, gameId);
  assertModelMatch(input);
  // A queued playtest may outlive its rules check. An admitted game keeps its frozen inputs on resume.
  if (row.status === "ready" && input.purpose === "qualification") {
    const { reference } = await requireRulesCheck(db, row.versionDigest, input.initialize.commission);
    if (reference.sha256 !== input.checkDigest) throw new PuzzlerError("The rules check changed. Create a new playtest.");
  }
  return withCloudGameLaunch(gameId, "exact_launch", () => db.transaction(async tx => {
    const admission = await checkGameStartAdmissionInTransaction(tx);
    if (!admission.ok) throw new PuzzlerError(admission.error, 503);
    await assertCompetitionOperator(tx, actor);
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || game.gameKind !== "puzzler") throw new PuzzlerError("Puzzler match not found", 404);
    const [match] = await tx.select({ status: schema.puzzlerMatches.status }).from(schema.puzzlerMatches)
      .where(eq(schema.puzzlerMatches.gameId, gameId)).for("update");
    if (!match) throw new PuzzlerError("Puzzler match not found", 404);
    const config = JSON.parse(game.config) as Record<string, unknown>;
    if (config.executionPolicy !== policy) throw new PuzzlerError("Resume must retain the original execution policy");
    if (match.status === "completed") return { gameId, status: "completed" as const };
    if (game.status !== "in_progress" || match.status !== "running") {
      // Only an operator may grant more time. Duplicate starts, worker handoffs and
      // resuming an interruption before expiry keep the original deadline.
      const now = Date.now();
      if (match.status === "ready" || (match.status === "interrupted" && executionDeadline(config.executionDeadlineMs) <= now)) {
        config.executionDeadlineMs = now + PUZZLER_EXECUTION_WINDOW_MS;
      }
      delete config.providerRetry;
      await tx.update(schema.games).set({ status: "in_progress",
        config: JSON.stringify(config), startedAt: game.startedAt ?? new Date(now).toISOString() }).where(eq(schema.games.id, gameId));
      await tx.update(schema.puzzlerMatches).set({ status: "running", failure: null }).where(eq(schema.puzzlerMatches.gameId, gameId));
    }
    return { gameId, status: "running" as const };
  }), result => result.status === "running");
}
