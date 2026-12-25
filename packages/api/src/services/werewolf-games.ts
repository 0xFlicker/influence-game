import {werewolfHouseNarrationInput, werewolfHouseNarrationArtifact, houseNarrationCoordinate, type WerewolfHousePart} from "@influence/engine/werewolf/house-narration";
import { providerRetryPending } from "./provider-game-retry.js";
import {freezeLiveVoices} from "./audio-voices.js";
import { houseFullBodyUrl, housePortraitUrl } from "@influence/engine/house-character-art";
import { audioReadySequence } from "./audio-frontier.js";
import { creationModelRouting, sealRosterModelRouting } from "./game-model-routing.js";
import { settleFrontierSeatsOnGameCompleted } from "./frontier-seat-billing.js";
import {
  buildFrozenCrossGameMemoryBySeat,
  dispatchAgentMemoryCompactionWakeups,
  enqueueAgentMemoryCompactionsInTransaction,
} from "./agent-memory.js";
import { readJson, loadPayloads } from "./payload-storage.js";
import type { WerewolfHouseCharacter } from "../db/werewolf-schema.js";
import { queueEpisodeCopy } from "./episode-presentation.js";
import { forecastRetrospectiveBudget } from "@influence/engine/retrospective-budget";
import { ensureWaitingPostgameMediaRow } from "./postgame-media-coordinator.js";
import { purgeGameMemoryIndex } from "./game-memory-index.js";
import { queueHouseCuts } from "./house-cut-queue.js";
import { enqueueDiscordAnnouncement } from "./discord-announcement-jobs.js";
import {
  enqueueWerewolfCompletionNotificationsInTransaction,
  maybeEnqueueThreeGameReviewReminders,
} from "./browser-notifications.js";
import { syncUsersShellStateForGameBestEffort } from "./shell-state-sync.js";
import { insertRetrospectiveInput } from "./game-retrospective-inputs.js";
import { parseGameVisibility } from "@influence/engine/game-visibility";
import { enabledGameKinds } from "@influence/engine/game-availability";
import { randomUUID } from "node:crypto";
import { withCloudGameLaunch } from "./cloud-job-dispatcher.js";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { getHousePersonaDetails, pickHouseCast, restoreHouseCast, HouseCastCapacityError, HOUSE_PERSONA_KEYS, assertRetrospectiveInputBinding, materializeRetrospectiveContext, providerLogicalCallId } from "@influence/engine";
import type { ProviderLogicalCallCoordinate } from "@influence/engine";
import { nextWerewolfStep, werewolfEvent, applyWerewolfEvent, resolveWerewolfStrategy, werewolfActionPlans, observeWerewolf, projectWerewolfView, replayWerewolf, startWerewolf, werewolfConfig, WEREWOLF_PRESETS, werewolfExecutionFinished, compileWerewolfRetrospective } from "@influence/engine/werewolf";
import type { WerewolfAudience, WerewolfEvent, WerewolfPlayer, WerewolfPreset, WerewolfStore, WerewolfVoteProgress } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { checkGameStartAdmissionInTransaction, checkRecoveryAdmissionInTransaction } from "./deployment-admission.js";
import { hasEligibleAgentContent } from "./agent-content-eligibility.js";
import { decodeContentSnapshot } from "./agent-content-submissions.js";
import { generateUniqueSlug } from "../lib/slug.js";
import { sha256StableJson } from "./stable-hash.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { registerWatchableGameBestEffort } from "./watch-tracking.js";

type Tx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
export class WerewolfGameError extends Error {
  constructor(message: string, public readonly status: 400 | 402 | 403 | 404 | 409 | 503 = 409) { super(message); }
}

export async function readWerewolfEvents(db: Pick<DrizzleDB, "select">, gameId: string): Promise<WerewolfEvent[]> {
  const rows = await db.select().from(schema.werewolfEvents).where(eq(schema.werewolfEvents.gameId, gameId)).orderBy(asc(schema.werewolfEvents.sequence));
  for (const row of rows) {
    if (row.event.gameId !== row.gameId || row.event.sequence !== row.sequence) throw new Error("Corrupt Werewolf event envelope");
  }
  return rows.map(row => row.event);
}

function narrationBindings(event: WerewolfEvent,audience: WerewolfAudience): Array<{id:string;part?:WerewolfHousePart}> {
  const refs = event.houseNarrationCallIds?.[audience];
  if (!refs) return [];
  if (typeof refs === "string") return [{id:refs}];
  return Object.entries(refs).map(([part,id]) => {
    if (!["scene","hunt","protect","investigate","snipe"].includes(part) || typeof id !== "string" || !id) throw new Error("Invalid Werewolf House narration reference");
    return {id,part:part as WerewolfHousePart};
  });
}

/** Presentation-only hydration. Gameplay recovery never reads narration bodies. */
export async function readWerewolfNarratedEvents(db: Pick<DrizzleDB, "select">, gameId: string, requestedAudience?: WerewolfAudience): Promise<WerewolfEvent[]> {
  const events = await readWerewolfEvents(db, gameId);
  const audiences = requestedAudience ? [requestedAudience] : ["mystery", "omniscient"] as const;
  const ids = events.flatMap(event => audiences.flatMap(audience => narrationBindings(event,audience).map(binding=>binding.id)));
  if (!ids.length) return events;
  const calls = await db.select({id: schema.providerLogicalCalls.id, gameId: schema.providerLogicalCalls.gameId, acceptedValue: schema.providerLogicalCalls.acceptedValue, hash: schema.providerLogicalCalls.acceptedValueSha256})
    .from(schema.providerLogicalCalls).where(and(eq(schema.providerLogicalCalls.gameId, gameId), inArray(schema.providerLogicalCalls.id, ids)));
  const callsById = new Map(calls.map(row => [row.id, row]));
  const bindings = events.flatMap((event,index) => audiences.flatMap(audience => narrationBindings(event,audience).map(({id,part}) => {
    const input = werewolfHouseNarrationInput(events.slice(0,index+1),audience,part);
    if (!input || providerLogicalCallId(gameId,houseNarrationCoordinate(gameId,event.sequence,audience,input.day,part)) !== id) throw new Error("Invalid Werewolf House narration binding");
    const call = callsById.get(id);
    if (!call?.acceptedValue) throw new Error("Missing accepted Werewolf House narration");
    return {event,audience,input,ref:call.acceptedValue,hash:call.hash};
  })));
  const copies = await Promise.all(bindings.map(async ({input,ref,hash}) => {
    const copy = await readJson(ref);
    if (sha256StableJson(copy) !== hash) throw new Error("Corrupt Werewolf House narration hash");
    const decoded = werewolfHouseNarrationArtifact(input.requestedParts).decodeAcceptedValue(copy);
    if (decoded.status !== "valid") throw new Error("Corrupt Werewolf House narration");
    return decoded.value;
  }));
  bindings.forEach(({event,audience},index) => {event.houseNarration = {...event.houseNarration,[audience]:{...event.houseNarration?.[audience],...copies[index]!}};});
  return events;
}

export function normalizeWerewolfCasting(input: { personaPool?: unknown; fillStrategy?: unknown }): { personaPool: typeof HOUSE_PERSONA_KEYS; fillStrategy: "balanced" | "random" } {
  const all = HOUSE_PERSONA_KEYS;
  const pool = input.personaPool ?? all;
  if (!Array.isArray(pool) || pool.length < 2 || pool.some(key => !all.includes(key)) || new Set(pool).size !== pool.length) throw new WerewolfGameError("Choose at least two distinct archetypes", 400);
  const fillStrategy = input.fillStrategy ?? "balanced";
  if (fillStrategy !== "balanced" && fillStrategy !== "random") throw new WerewolfGameError("Choose balanced or random casting", 400);
  return { personaPool: pool as typeof all, fillStrategy };
}

export async function freezeWerewolfRoster(tx: Tx, seats: Array<{ id: string; agentProfileId: string | null; houseCharacter?: WerewolfHouseCharacter | null }>, count: number, casting = normalizeWerewolfCasting({})): Promise<WerewolfPlayer[]> {
  if (seats.length > count) throw new WerewolfGameError("The village exceeds its seat limit.");
  const profiles = seats.length ? await tx.select().from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, seats.flatMap(seat => seat.agentProfileId ? [seat.agentProfileId] : []))).orderBy(asc(schema.agentProfiles.id)).for("update") : [];
  if (profiles.length !== seats.filter(seat => seat.agentProfileId).length) throw new WerewolfGameError("A cast member is no longer available. Remove them before starting.");
  const frozenCrossGameMemoryBySeat = await buildFrozenCrossGameMemoryBySeat(tx, {
    gameKind: "werewolf",
    seats,
  });
  const players: WerewolfPlayer[] = [];
  for (const seat of seats) {
    if (seat.houseCharacter) continue;
    const profile = profiles.find((p) => p.id === seat.agentProfileId)!;
    if (!hasEligibleAgentContent(profile)) throw new WerewolfGameError("A selected character is archived or awaiting review", 409);
    const [revision] = profile.contentRevisionId ? await loadPayloads(tx.select().from(schema.agentContentRevisions).where(eq(schema.agentContentRevisions.id, profile.contentRevisionId))) : [];
    if (profile.contentRevisionId && !revision) throw new Error("Missing approved character revision");
    const character = revision ? decodeContentSnapshot(revision.snapshot, profile) : profile;
    const crossGameMemory = frozenCrossGameMemoryBySeat.get(seat.id);
    players.push({ id: seat.id, agentProfileId: profile.id, contentRevisionId: profile.contentRevisionId,
      name: character.name, gender: character.gender, personality: character.personality, backstory: character.backstory ?? "",
      strategy: resolveWerewolfStrategy(character.werewolfStrategyStyle, character.personaKey),
      ...(crossGameMemory ? { crossGameMemory } : {}),
      avatarUrl: character.avatarUrl, personaKey: character.personaKey });
  }
  const houseSeats = seats.filter(seat => seat.houseCharacter);
  try {
    const identities = restoreHouseCast(houseSeats.map(seat => seat.houseCharacter!.personaKey), players.map(player => player.name), casting.personaPool);
    for (const [index, seat] of houseSeats.entries()) {
      const identity = identities[index]!, details = getHousePersonaDetails(identity.personality);
      players.push({ id: seat.id, name: identity.name, gender: identity.gender, personality: details.personalityBlurb,
        backstory: "", strategy: resolveWerewolfStrategy(null, identity.personality), avatarUrl: housePortraitUrl(identity.name, identity.personality),
        fullBodyReferenceUrl: houseFullBodyUrl(identity.name, identity.personality), personaKey: identity.personality });
    }
  } catch (error) {
    if (error instanceof HouseCastCapacityError) throw new WerewolfGameError(error.message);
    throw error;
  }
  if (new Set(players.map(player => player.name.trim().toLowerCase())).size !== players.length) throw new WerewolfGameError("Two cast members now share a name. Rename or remove one before starting.");
  const bySeat = new Map(players.map(player => [player.id, player]));
  return [...seats.map(seat => bySeat.get(seat.id)!), ...createWerewolfHousePlayers(players, count - players.length, casting)];
}

/** Persist these identities during Fill AI; assigning roles remains a Start operation. */
export function createWerewolfHousePlayers(existing: Array<Pick<WerewolfPlayer, "name" | "personaKey">>, count: number, casting = normalizeWerewolfCasting({})): WerewolfPlayer[] {
  try {
    return pickHouseCast(count, { excludeNames: existing.map(player => player.name), excludeArchetypes: existing.flatMap(player => player.personaKey ? [player.personaKey] : []),
      personaPool: casting.personaPool, fillStrategy: casting.fillStrategy }).map(identity => ({ id: randomUUID(), name: identity.name, gender: identity.gender,
        personality: getHousePersonaDetails(identity.personality).personalityBlurb, backstory: "", strategy: resolveWerewolfStrategy(null, identity.personality), avatarUrl: housePortraitUrl(identity.name, identity.personality),
        fullBodyReferenceUrl: houseFullBodyUrl(identity.name, identity.personality), personaKey: identity.personality }));
  } catch (error) {
    if (error instanceof HouseCastCapacityError) throw new WerewolfGameError(error.message);
    throw error;
  }
}

/** Starting is one transaction: freeze character + selected game strategy, roles, and model policy. */
export async function createWerewolfGame(db: DrizzleDB, userId: string, input: {
  audioMode?: boolean; visibility?: unknown; preset: WerewolfPreset; agentProfileIds: string[]; providerManifest?: unknown; modelRouting?: unknown; maxDays?: number; setup?: import("@influence/engine/werewolf/types").WerewolfSetup;
}) {
  if (input.audioMode !== undefined && typeof input.audioMode !== "boolean") throw new WerewolfGameError("Audio Mode must be on or off", 400);
  let visibility;
  try { visibility = parseGameVisibility(input.visibility); } catch { throw new WerewolfGameError("Game visibility must be public or unlisted", 400); }
  if (!enabledGameKinds().includes("werewolf")) throw new WerewolfGameError("Werewolf creation is unavailable.", 403);
  if (!Object.hasOwn(WEREWOLF_PRESETS, input.preset)) throw new WerewolfGameError("Choose one_wolf or two_wolves", 400);
  let rules: ReturnType<typeof werewolfConfig>;
  try { rules = werewolfConfig(input.preset, input.maxDays ?? 10, input.setup); }
  catch (error) { throw new WerewolfGameError(error instanceof Error ? error.message : "Invalid village configuration", 400); }
  const count = rules.setup?.playerCount ?? WEREWOLF_PRESETS[input.preset].players;
  if (!Array.isArray(input.agentProfileIds) || input.agentProfileIds.some((id) => typeof id !== "string")
    || new Set(input.agentProfileIds).size !== input.agentProfileIds.length || input.agentProfileIds.length > count) {
    throw new WerewolfGameError("Choose distinct owned characters within the seat limit", 400);
  }
  const modelRouting = await creationModelRouting(
    db,
    userId,
    { modelRouting: input.modelRouting, providerManifest: input.providerManifest },
    { gameKind: "werewolf" },
  );
  const providerManifest = modelRouting.defaultManifest;
  const gameId = randomUUID();
  const slug = await generateUniqueSlug(async (candidate) => (await db.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.slug, candidate))).length > 0);
  await withCloudGameLaunch(gameId, "werewolf_create", () => db.transaction(async (tx) => {
    const admission = await checkGameStartAdmissionInTransaction(tx);
    if (!admission.ok) throw new WerewolfGameError(admission.error, 503);
    const profiles = input.agentProfileIds.length ? await tx.select().from(schema.agentProfiles)
      .where(and(inArray(schema.agentProfiles.id, input.agentProfileIds), eq(schema.agentProfiles.userId, userId))).orderBy(asc(schema.agentProfiles.id)).for("update") : [];
    if (profiles.length !== input.agentProfileIds.length) throw new WerewolfGameError("A selected character is unavailable", 403);
    const players = await freezeWerewolfRoster(tx, input.agentProfileIds.map(agentProfileId => ({ id: randomUUID(), agentProfileId })), count);
    const sealedConfig = await sealRosterModelRouting(
      tx,
      { modelRouting },
      players.map(player => ({ id: player.id, agentProfileId: player.agentProfileId,
        modelPreference: profiles.find(profile => profile.id === player.agentProfileId)?.modelPreference ?? "default" })),
      false,
      {
        gameId,
        gameKind: "werewolf",
        playerCount: players.length,
        fallbackUnfundedSeats: false,
      },
    );
    const initial = startWerewolf(gameId, players, rules, randomUUID());
    await tx.insert(schema.games).values({ id: gameId, slug, gameKind: "werewolf", gameKernel: null,
      createdById: userId, status: "in_progress", trackType: "custom", minPlayers: count, maxPlayers: count,
      startedAt: new Date().toISOString(), config: JSON.stringify({ ...sealedConfig, houseNarrationVersion: 1, audioMode: input.audioMode ?? false, retrospectiveForecast: forecastRetrospectiveBudget("werewolf", count, providerManifest), serviceTier: "flex", visibility, rulesVersion: rules.rulesVersion, preset: input.preset, ...(rules.setup ? { setup: rules.setup } : {}) }) });
    // Immediate creation has the same enrollment evidence as a lobby start.
    await tx.insert(schema.werewolfLobbySeats).values(players.map(({ id, agentProfileId, contentRevisionId: _revision, ...houseCharacter }) => ({
      id, gameId, agentProfileId: agentProfileId ?? null,
      modelPreference: profiles.find(profile => profile.id === agentProfileId)?.modelPreference ?? "default",
      houseCharacter: agentProfileId ? null : houseCharacter,
    })));
    await tx.insert(schema.werewolfEvents).values({ gameId, sequence: initial.sequence, event: initial });
    await enqueueDiscordAnnouncement(tx, gameId, "start");
    if (input.audioMode === true) await freezeLiveVoices(tx,gameId);
    await queueEpisodeCopy(tx, gameId);
  }));
  await registerWatchableGameBestEffort(gameId, "werewolf");
  return { id: gameId, slug };
}

export async function claimWerewolfGame(db: DrizzleDB, gameId: string, processId?: string) {
  return db.transaction(async (tx) => {
    const admission = await checkRecoveryAdmissionInTransaction(tx);
    if (!admission.ok) return { ok: false as const, error: admission.error };
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("no key update");
    if (!game || game.gameKind !== "werewolf" || (game.status !== "in_progress" || providerRetryPending(game.config))) return { ok: false as const, error: "Game is not running" };
    const [owner] = await tx.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active"))).for("no key update");
    const now = new Date();
    if (owner && (!owner.expiresAt || new Date(owner.expiresAt) > now)) return { ok: false as const, error: "A worker already owns this game" };
    let state;
    try {
      state = replayWerewolf(await readWerewolfEvents(tx, gameId));
      if (werewolfExecutionFinished(state) && JSON.parse(game.config).audioMode !== true) throw new Error("Completed Werewolf has an active catalog status");
    } catch (error) {
      await tx.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, gameId));
      if (owner) await tx.update(schema.gameRunOwners).set({ status: "revoked", revokedAt: now.toISOString(), failureReason: "werewolf_log_invalid" }).where(eq(schema.gameRunOwners.id, owner.id));
      console.error(`[werewolf] Cannot recover ${gameId}`, error);
      return { ok: false as const, error: "Werewolf event history needs repair" };
    }
    if (owner) await tx.update(schema.gameRunOwners).set({ status: "expired", closedAt: now.toISOString() }).where(eq(schema.gameRunOwners.id, owner.id));
    const ownerEpoch = randomUUID();
    await tx.insert(schema.gameRunOwners).values({ id: randomUUID(), gameId, ownerEpoch, processId: processId ?? String(process.pid),
      expiresAt: new Date(now.getTime() + 600_000).toISOString(), lastPersistedEventSequence: state.sequence });
    return { ok: true as const, claim: { ownerEpoch, executionState: null } };
  });
}

export async function lockWerewolfOwner(tx: Tx, gameId: string, ownerEpoch: string) {
  const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("no key update");
  const [owner] = await tx.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.ownerEpoch, ownerEpoch))).for("no key update");
  if (!game || game.gameKind !== "werewolf" || game.status !== "in_progress" || !owner || owner.status !== "active"
    || !owner.expiresAt || new Date(owner.expiresAt).getTime() <= Date.now()) throw new Error("Werewolf owner is stale");
  return owner;
}

export function createWerewolfStore(db: DrizzleDB, gameId: string, ownerEpoch: string, deferCompletion = false): WerewolfStore {
  return {
    read: () => readWerewolfEvents(db, gameId),
    readRetrospectiveInput: async () => (await loadPayloads(db.select().from(schema.gameRetrospectiveInputs)
      .where(eq(schema.gameRetrospectiveInputs.gameId, gameId))))[0]?.input ?? null,
    prepareRetrospective: (state, context) => db.transaction(async tx => {
      await lockWerewolfOwner(tx, gameId, ownerEpoch);
      const committed = replayWerewolf(await readWerewolfEvents(tx, gameId));
      const expected = await readWerewolfRetrospectiveContext(tx, gameId, committed);
      if (state.sequence !== committed.sequence || sha256StableJson(expected) !== sha256StableJson(context)) throw new Error("Werewolf retrospective frontier changed");
      const sequence = committed.sequence + 1, observationHash = sha256StableJson(expected);
      const [prior] = await tx.select().from(schema.werewolfTurns).where(and(eq(schema.werewolfTurns.gameId, gameId), eq(schema.werewolfTurns.sequence, sequence)));
      if (prior) {
        if (prior.observationHash !== observationHash || sha256StableJson(prior.request) !== sha256StableJson(expected.request)) throw new Error("Werewolf retrospective plan changed");
      } else await tx.insert(schema.werewolfTurns).values({ gameId, sequence, request: expected.request, observationHash });
    }),
    prepare: (state, request, sequence = state.sequence + 1) => db.transaction(async (tx) => {
      await lockWerewolfOwner(tx, gameId, ownerEpoch);
      const committed = replayWerewolf(await readWerewolfEvents(tx, gameId));
      const plan = werewolfActionPlans(committed).find((entry) => entry.sequence === sequence);
      if (state.sequence !== committed.sequence || !plan || sha256StableJson(plan.request) !== sha256StableJson(request)) throw new Error("Werewolf action frontier changed");
      const observationHash = sha256StableJson(observeWerewolf(committed, request.actorId));
      const [prior] = await tx.select().from(schema.werewolfTurns).where(and(eq(schema.werewolfTurns.gameId, gameId), eq(schema.werewolfTurns.sequence, sequence)));
      if (prior) {
        if (prior.observationHash !== observationHash || sha256StableJson(prior.request) !== sha256StableJson(request)) throw new Error("Werewolf planned observation changed");
      } else await tx.insert(schema.werewolfTurns).values({ gameId, sequence, request, observationHash });
    }),
    append: (event, retrospectiveInput) => db.transaction(async (tx) => {
      const owner = await lockWerewolfOwner(tx, gameId, ownerEpoch);
      const state = replayWerewolf(await readWerewolfEvents(tx, gameId));
      const next = applyWerewolfEvent(state, event);
      if (event.type === "werewolf.retrospective_started") {
        if (!retrospectiveInput) throw new Error("Werewolf retrospective start requires its frozen input");
        const source = compileWerewolfRetrospective(await readWerewolfEvents(tx, gameId));
        assertRetrospectiveInputBinding(source.input, event.payload);
        await insertRetrospectiveInput(tx, retrospectiveInput, event.payload);
      } else if (retrospectiveInput) throw new Error("Werewolf retrospective input requires its start event");
      if (event.type === "werewolf.retrospective_statement_recorded") {
        const context = await readWerewolfRetrospectiveContext(tx, gameId, state);
        const [turn] = await tx.select().from(schema.werewolfTurns).where(and(eq(schema.werewolfTurns.gameId, gameId), eq(schema.werewolfTurns.sequence, event.sequence)));
        if (!turn || sha256StableJson(turn.request) !== sha256StableJson(context.request)
          || turn.observationHash !== sha256StableJson(context)
          || event.payload.providerLogicalCallId !== providerLogicalCallId(gameId, {
            actor: { id: context.self.id, name: context.self.name, role: "player" }, action: "retrospective-statement", round: state.day,
            semantic: { version: 1, kind: "werewolf_action", eventSequence: event.sequence },
          })) throw new Error("Werewolf retrospective statement was not planned");
      }
      if (event.type === "werewolf.action_accepted") {
        const [turn] = await tx.select().from(schema.werewolfTurns).where(and(eq(schema.werewolfTurns.gameId, gameId), eq(schema.werewolfTurns.sequence, event.sequence)));
        const { decision: _decision, fallback: _fallback, ...request } = event.payload;
        if (!turn || sha256StableJson(turn.request) !== sha256StableJson(request)
          || turn.observationHash !== sha256StableJson(observeWerewolf(state, event.payload.actorId))) throw new Error("Werewolf action was not planned");
      }
      for (const audience of ["mystery", "omniscient"] as const) for (const {id,part} of narrationBindings(event,audience)) {
        const input = werewolfHouseNarrationInput([...(await readWerewolfEvents(tx,gameId)),event],audience,part);
        if (!input || id !== providerLogicalCallId(gameId,houseNarrationCoordinate(gameId,event.sequence,audience,input.day,part))) throw new Error("Invalid Werewolf narration acceptance binding");
        const [call] = await tx.select({acceptedAt:schema.providerLogicalCalls.acceptedAt}).from(schema.providerLogicalCalls)
          .where(and(eq(schema.providerLogicalCalls.id,id),eq(schema.providerLogicalCalls.gameId,gameId)));
        if (!call?.acceptedAt) throw new Error("Werewolf narration has not been accepted");
      }
      const {houseNarration: _presentation, ...storedEvent} = event;
      await tx.insert(schema.werewolfEvents).values({ gameId, sequence: event.sequence, event: storedEvent });
      await tx.update(schema.gameRunOwners).set({ lastPersistedEventSequence: event.sequence,
        ...(werewolfExecutionFinished(next) && !deferCompletion ? { status: "closed" as const, closedAt: new Date().toISOString() } : {}) }).where(eq(schema.gameRunOwners.id, owner.id));
      let completed = false;
      let completedOwnerUserIds: string[] = [];
      let compactionJobIds: string[] = [];
      if (werewolfExecutionFinished(next) && !deferCompletion) {
        await tx.update(schema.games).set({ status: "completed", endedAt: new Date().toISOString() }).where(eq(schema.games.id, gameId));
        await settleFrontierSeatsOnGameCompleted(tx, { gameId, gameKind: "werewolf" });
        compactionJobIds = await enqueueAgentMemoryCompactionsInTransaction(tx, { gameId, gameKind: "werewolf" });
        await purgeGameMemoryIndex(tx, gameId);
        await enqueueDiscordAnnouncement(tx, gameId, "finish");
        const notificationHook = await enqueueWerewolfCompletionNotificationsInTransaction(tx, {
          gameId,
          players: next.players,
          winnerIds: next.outcome?.winnerIds ?? [],
        });
        completedOwnerUserIds = notificationHook.ownerUserIds;
        await queueHouseCuts(tx, gameId);
        await ensureWaitingPostgameMediaRow(tx, gameId);
        completed = true;
      }
      return { completed, completedOwnerUserIds, compactionJobIds };
    }).then(async ({ completed, completedOwnerUserIds, compactionJobIds }) => {
      if (completed) {
        if (compactionJobIds.length > 0) {
          dispatchAgentMemoryCompactionWakeups(compactionJobIds);
        }
        await refreshPublicProjectionsBestEffort(db, { kind: "game_completed", gameId });
        await syncUsersShellStateForGameBestEffort(db, gameId, {
          nextActions: true,
          ownerLearning: true,
          ...(completedOwnerUserIds.length > 0 ? { knownOwnerUserIds: completedOwnerUserIds } : {}),
        });
        if (completedOwnerUserIds.length > 0) {
          await maybeEnqueueThreeGameReviewReminders(db, {
            gameId,
            gameKind: "werewolf",
            ownerUserIds: completedOwnerUserIds,
          });
        }
      }
    }),
  };
}

/** Completion follows the final required audio boundary, including process recovery. */
export async function completeWerewolfAudioGame(db:DrizzleDB,gameId:string,ownerEpoch:string) {
  const { completedOwnerUserIds, compactionJobIds } = await db.transaction(async tx => {
    const owner = await lockWerewolfOwner(tx,gameId,ownerEpoch);
    const state = replayWerewolf(await readWerewolfEvents(tx,gameId));
    const [track] = await tx.select().from(schema.gameAudioTracks).where(and(eq(schema.gameAudioTracks.gameId,gameId),eq(schema.gameAudioTracks.mode,"live"),eq(schema.gameAudioTracks.active,true))).for("update");
    if (!werewolfExecutionFinished(state) || track?.status !== "ready" || track.readyEventSequence < state.sequence) throw new Error("Werewolf completion requires its final accepted audio");
    const now = new Date().toISOString();
    await tx.update(schema.gameRunOwners).set({status:"closed",closedAt:now}).where(eq(schema.gameRunOwners.id,owner.id));
    await tx.update(schema.games).set({status:"completed",endedAt:now}).where(eq(schema.games.id,gameId));
    await settleFrontierSeatsOnGameCompleted(tx, { gameId, gameKind: "werewolf" });
    const jobIds = await enqueueAgentMemoryCompactionsInTransaction(tx, { gameId, gameKind: "werewolf" });
    await purgeGameMemoryIndex(tx,gameId);
    await enqueueDiscordAnnouncement(tx, gameId, "finish");
    const notificationHook = await enqueueWerewolfCompletionNotificationsInTransaction(tx, {
      gameId,
      players: state.players,
      winnerIds: state.outcome?.winnerIds ?? [],
    });
    await queueHouseCuts(tx,gameId);
    await ensureWaitingPostgameMediaRow(tx,gameId);
    return { completedOwnerUserIds: notificationHook.ownerUserIds, compactionJobIds: jobIds };
  });
  if (compactionJobIds.length > 0) {
    dispatchAgentMemoryCompactionWakeups(compactionJobIds);
  }
  await refreshPublicProjectionsBestEffort(db, { kind: "game_completed", gameId });
  await syncUsersShellStateForGameBestEffort(db, gameId, {
    nextActions: true,
    ownerLearning: true,
    ...(completedOwnerUserIds.length > 0 ? { knownOwnerUserIds: completedOwnerUserIds } : {}),
  });
  if (completedOwnerUserIds.length > 0) {
    await maybeEnqueueThreeGameReviewReminders(db, {
      gameId,
      gameKind: "werewolf",
      ownerUserIds: completedOwnerUserIds,
    });
  }
}

async function readWerewolfRetrospectiveContext(db: Pick<DrizzleDB, "select">, gameId: string, state: ReturnType<typeof replayWerewolf>) {
  if (!state.retrospective || werewolfExecutionFinished(state)) throw new Error("Werewolf retrospective is not accepting statements");
  const source = compileWerewolfRetrospective(await readWerewolfEvents(db, gameId));
  const [row] = await loadPayloads(db.select().from(schema.gameRetrospectiveInputs).where(eq(schema.gameRetrospectiveInputs.gameId, gameId)));
  if (!row) throw new Error("Werewolf retrospective has no frozen input");
  assertRetrospectiveInputBinding(source.input, state.retrospective.definition);
  assertRetrospectiveInputBinding(row.input, state.retrospective.definition);
  return materializeRetrospectiveContext({ input: row.input, definition: state.retrospective.definition, speakers: source.speakers }, state.retrospective);
}

/** Called within the shared provider journal's owner-fenced transaction. */
export async function assertWerewolfProviderTurn(tx: Tx, gameId: string, coordinate: ProviderLogicalCallCoordinate) {
  if (coordinate.semantic.kind !== "werewolf_action") return;
  const sequence = coordinate.semantic.eventSequence;
  const [game] = await tx.select({ gameKind: schema.games.gameKind, status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
  if (game?.gameKind !== "werewolf" || game.status !== "in_progress") throw new Error("Werewolf is not running");
  const [turn] = await tx.select().from(schema.werewolfTurns).where(and(eq(schema.werewolfTurns.gameId, gameId), eq(schema.werewolfTurns.sequence, sequence)));
  const state = replayWerewolf(await readWerewolfEvents(tx, gameId));
  if (coordinate.action.startsWith("werewolf.house-summary.")) {
    const [audience,part,...extra] = coordinate.action.slice("werewolf.house-summary.".length).split(".");
    if (extra.length || part !== undefined && !["scene","hunt","protect","investigate","snipe"].includes(part)) throw new Error("Invalid Werewolf House summary part");
    const history = await readWerewolfEvents(tx, gameId);
    const initial = sequence === 1 && state.sequence === 1;
    const step = nextWerewolfStep(state);
    if ((audience !== "mystery" && audience !== "omniscient") || !initial && (step.kind !== "event" || sequence !== state.sequence + 1)
      || coordinate.actor.role !== "house" || coordinate.actor.id !== undefined || coordinate.actor.name !== "The House") throw new Error("Invalid Werewolf House summary boundary");
    const input = werewolfHouseNarrationInput(initial ? history : step.kind === "event" ? [...history, werewolfEvent(state, step.event)] : [], audience, part as WerewolfHousePart | undefined);
    if (!input || input.day !== coordinate.round) throw new Error("Invalid Werewolf House summary audience");
    return;
  }
  if (coordinate.action === "retrospective-statement") {
    const context = await readWerewolfRetrospectiveContext(tx, gameId, state);
    if (!turn || sequence !== state.sequence + 1 || sha256StableJson(turn.request) !== sha256StableJson(context.request)
      || turn.observationHash !== sha256StableJson(context) || coordinate.actor.role !== "player"
      || coordinate.actor.id !== context.self.id || coordinate.actor.name !== context.self.name
      || coordinate.round !== state.day || coordinate.phase !== undefined) throw new Error("Werewolf provider statement does not match its frozen plan");
    return;
  }
  const plan = werewolfActionPlans(state).find((entry) => entry.sequence === sequence);
  if (!turn || !plan
    || "version" in turn.request
    || sha256StableJson(plan.request) !== sha256StableJson(turn.request)
    || turn.request.actorId !== coordinate.actor.id || coordinate.actor.role !== "player"
    || coordinate.actor.name !== state.players.find((player) => player.id === turn.request.actorId)?.name
    || coordinate.round !== state.day || coordinate.phase !== undefined || coordinate.action !== `werewolf.${turn.request.action}`
    || turn.observationHash !== sha256StableJson(observeWerewolf(state, turn.request.actorId))) throw new Error("Werewolf provider action does not match its frozen plan");
}

export async function releaseWerewolfOwner(db: DrizzleDB, gameId: string, ownerEpoch: string, failed = false, failureDetails?: Record<string, unknown>) {
  await db.transaction(async (tx) => {
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("no key update");
    const owners = await tx.update(schema.gameRunOwners).set({ status: "expired", closedAt: new Date().toISOString(), failureReason: failed ? "werewolf_execution_failed" : "process_shutdown", ...(failed && failureDetails ? { failureDetails } : {}) })
      .where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.ownerEpoch, ownerEpoch), eq(schema.gameRunOwners.status, "active"))).returning();
    if (failed && owners.length && game?.status === "in_progress") await tx.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, gameId));
  });
}

/** Counts only durable accepted decisions, without loading choices or private reasoning.
 * Keep this beside the spectator view, never inside a contestant observation or replay. */
export async function readWerewolfLiveView(
  db: DrizzleDB,
  gameId: string,
  audience: WerewolfAudience,
  running: boolean,
  gameConfig?: string,
) {
  const [ready, rawEvents] = await Promise.all([
    audioReadySequence(db, gameId, gameConfig),
    readWerewolfEvents(db, gameId),
  ]);
  const state = replayWerewolf(rawEvents.filter(event => ready === null || event.sequence <= ready || ready === 0 && event.type === "werewolf.started"));
  const view = projectWerewolfView(state, audience);
  if (ready === 0) return {view:{...view,entries:[],cursor:0},voteProgress:null};
  let voteProgress: WerewolfVoteProgress | null = null;
  if (running && state.config.rulesVersion >= 9 && state.phase === "vote" && !state.resolved) {
    voteProgress = { kind: "day_vote", day: state.day, thread: 1, total: state.aliveIds.length,
      ready: state.actions.length, voteMode: "majority", requiredVotes: Math.floor(state.aliveIds.length / 2) + 1 };
  }
  if (running && state.phase === "vote" && !state.resolved && state.discussion) {
    const pending = new Set(werewolfActionPlans(state).map(plan => plan.sequence));
    const accepted = await db.select({ semantic: schema.providerLogicalCalls.semanticCoordinate })
      .from(schema.providerLogicalCalls).where(and(eq(schema.providerLogicalCalls.gameId, gameId),
        eq(schema.providerLogicalCalls.action, "werewolf.vote"), eq(schema.providerLogicalCalls.round, state.day),
        isNotNull(schema.providerLogicalCalls.acceptedAttemptId)));
    const ready = new Set(accepted.flatMap(({ semantic }) => semantic && typeof semantic === "object"
      && "kind" in semantic && semantic.kind === "werewolf_action" && "eventSequence" in semantic
      && typeof semantic.eventSequence === "number" && pending.has(semantic.eventSequence) ? [semantic.eventSequence] : []));
    const total = state.aliveIds.length;
    voteProgress = { kind: "day_vote", day: state.day, thread: state.discussion.threadIndex,
      total, ready: state.actions.filter(action => action.action === "vote").length + ready.size,
      voteMode: state.discussion.ended ? "plurality" : "majority",
      requiredVotes: state.discussion.ended ? null : Math.floor(total / 2) + 1 };
  }
  return { view, voteProgress };
}

/** Replay positions are public-entry counts, never private event sequences. */
export async function readWerewolfView(
  db: DrizzleDB,
  gameId: string,
  audience: WerewolfAudience,
  cursor?: number,
  gameConfig?: string,
) {
  const [ready, rawEvents] = await Promise.all([
    audioReadySequence(db, gameId, gameConfig),
    readWerewolfEvents(db, gameId),
  ]);
  const events = rawEvents.filter(event => ready === null || event.sequence <= ready || ready === 0 && event.type === "werewolf.started");
  if (!events.length) throw new WerewolfGameError("Werewolf game not found", 404);
  if (ready === 0) return {...projectWerewolfView(replayWerewolf(events),audience),entries:[],cursor:0};
  if (cursor === undefined) return projectWerewolfView(replayWerewolf(events), audience);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new WerewolfGameError("Invalid replay position", 400);
  let state = replayWerewolf([events[0]!]);
  let view = projectWerewolfView(state, audience);
  if (cursor < view.cursor) return view;
  for (const event of events.slice(1)) {
    state = applyWerewolfEvent(state, event);
    const next = projectWerewolfView(state, audience);
    if (next.cursor > cursor) return view;
    view = next;
  }
  return view;
}

/** Single-pass cursor view plus latest cursor without reading or replaying events twice. */
export async function readWerewolfViewWithLatest(
  db: DrizzleDB,
  gameId: string,
  audience: WerewolfAudience,
  cursor: number,
  gameConfig?: string,
) {
  const [ready, rawEvents] = await Promise.all([
    audioReadySequence(db, gameId, gameConfig),
    readWerewolfEvents(db, gameId),
  ]);
  const events = rawEvents.filter(event => ready === null || event.sequence <= ready || ready === 0 && event.type === "werewolf.started");
  if (!events.length) throw new WerewolfGameError("Werewolf game not found", 404);
  if (ready === 0) {
    return { view: { ...projectWerewolfView(replayWerewolf(events), audience), entries: [], cursor: 0 }, latestCursor: 0 };
  }
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new WerewolfGameError("Invalid replay position", 400);
  let state = replayWerewolf([events[0]!]);
  let selectedView = projectWerewolfView(state, audience);
  let locked = cursor < selectedView.cursor;
  for (let i = 1; i < events.length; i++) {
    state = applyWerewolfEvent(state, events[i]!);
    if (!locked) {
      const next = projectWerewolfView(state, audience);
      if (next.cursor > cursor) locked = true;
      else selectedView = next;
    }
  }
  const latestCursor = locked ? projectWerewolfView(state, audience).cursor : selectedView.cursor;
  return { view: selectedView, latestCursor };
}
