import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { readJson, storeJson, type StoredPayload } from "../payload-storage";
import { checkRecoveryAdmissionInTransaction } from "../deployment-admission";
import { providerRetryPending } from "../provider-game-retry";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { CompetitionResult, HouseCommission } from "@influence/engine/competitions/result";
import { openWindow, registerAllocation, type CommunicationWindowPolicy, type CommunicationDirectorState } from "@influence/engine/competitions/communication";
import type { CharacterHeadPosition, PortraitCrop } from "@influence/engine/character-portrait";
import type { Personality, ResolvedProviderManifestEntry } from "@influence/engine";
import type { PuzzlerCharacter } from "./character";
import { executionDeadline, remainingExecutionTime } from "./execution-window";
import { assertCompetitionOperator } from "./access";

type Tx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
export type PuzzlerAudience = { kind: "combined" | "public" | "operator" } | { kind: "seat"; playerId: string };
export interface PuzzlerSeat {
  id: string;
  name: string;
  agentProfileId: string | null;
  ownerId: string | null;
  housePersona?: Personality;
  model: string;
  fallbackModel?: string;
  providerRoute?: ResolvedProviderManifestEntry;
  providerRoutes?: ResolvedProviderManifestEntry[];
  avatarUrl: string | null;
  fullBodyReferenceUrl: string | null;
  portraitCrop: PortraitCrop | null;
  headPosition: CharacterHeadPosition | null;
  character?: PuzzlerCharacter;
}

export function seatProviderRoutes(
  seat: Pick<PuzzlerSeat, "model" | "providerRoute" | "providerRoutes">,
): ResolvedProviderManifestEntry[] {
  if (seat.providerRoutes && seat.providerRoutes.length > 0) {
    return seat.providerRoutes;
  }
  return seat.providerRoute ? [seat.providerRoute] : [];
}
interface JournalInput {
  sdk: 3; purpose: "play" | "qualification"; initialize: { commission: HouseCommission; roster: string[] }; seats: PuzzlerSeat[]; maxProviderCostUsd?: number; checkDigest?: string;
}
interface JournalCheckpoint { rule: { commission: HouseCommission; roster: string[] }; director: CommunicationDirectorState }
type JournalEvent = { kind: "initialized" | "domain" | "communication" } | { kind: "result"; result: { outcome: CompetitionResult } };

export class PuzzlerError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 503 = 409) { super(message); }
}

/** Check admission and recovery without changing the reader for completed recordings. */
export function assertModelMatch(input: JournalInput): void {
  if (input.maxProviderCostUsd !== undefined && (!Number.isFinite(input.maxProviderCostUsd) || input.maxProviderCostUsd <= 0)) {
    throw new PuzzlerError("A model budget must be a positive USD amount", 400);
  }
  if (!input.seats.length || input.seats.some(seat => {
    const routes = seatProviderRoutes(seat);
    if (!routes.length || routes[0]?.catalogId !== seat.model) return true;
    if (seat.providerRoute && seat.providerRoute.catalogId !== seat.model) return true;
    return new Set(routes.map(route => route.catalogId)).size !== routes.length;
  })) {
    throw new PuzzlerError("Every Puzzler seat needs a frozen model route", 400);
  }
}
export const puzzlerGenesis = canonicalDigest({ kind: "puzzler.genesis", version: 1 });
const genesis = puzzlerGenesis;

/** Before the first accepted event the entire checkpoint is the frozen admission.
 * Only the game worker can replace that reference with initialized game state. */
export async function persistNewPuzzlerMatch<Input extends JournalInput>(db: DrizzleDB, ownerId: string, requestId: string, versionDigest: string,
  input: Input) {
    assertModelMatch(input);
    const requestHash = canonicalDigest({ versionDigest, input });
    const seatCount = input.seats.length;
    const inputRef = await verifiedJson(input);
    const seats = await Promise.all(input.seats.map(async seat => ({ seat, frozen: await verifiedJson(seat) })));
    const gameId = randomUUID();
    return await db.transaction(async tx => {
      await assertCompetitionOperator(tx, ownerId);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('puzzler_create'), hashtext(${canonicalDigest({ ownerId, requestId })}))`);
      const [existing] = await tx.select().from(schema.puzzlerMatches).where(and(eq(schema.puzzlerMatches.ownerId, ownerId), eq(schema.puzzlerMatches.requestId, requestId)));
      if (existing) {
        if (existing.requestHash !== requestHash) throw new PuzzlerError("Request ID has different frozen inputs");
        return existing.gameId;
      }
      await tx.insert(schema.games).values({
        id: gameId, slug: `puzzler-${gameId}`, gameKind: "puzzler",
        config: JSON.stringify({ visibility: "unlisted", versionDigest, puzzlerSdk: input.sdk, executionPolicy: "models",
          ...(input.checkDigest && { checkDigest: input.checkDigest }) }),
        hiddenAt: new Date().toISOString(),
        status: "waiting", createdById: ownerId, minPlayers: seatCount, maxPlayers: seatCount,
      });
      await tx.insert(schema.puzzlerMatches).values({ gameId, ownerId, requestId, requestHash, versionDigest, head: 0, headHash: genesis, commissionHash: canonicalDigest(input.initialize.commission), status: "ready", input: inputRef, checkpoint: inputRef });
      for (const { seat, frozen } of seats) await tx.insert(schema.puzzlerSeats).values({ gameId, seatId: seat.id, ordinal: input.seats.indexOf(seat), agentProfileId: seat.agentProfileId, ownerId: seat.ownerId, frozen });
      return gameId;
    });
}

/** Claim uses the shared House ownership fence without Influence execution-state assumptions. */
export async function claimPuzzler(db: DrizzleDB, gameId: string, worker: { processId?: string }): Promise<string> {
  return db.transaction(async tx => {
    const admission = await checkRecoveryAdmissionInTransaction(tx);
    if (!admission.ok) throw new PuzzlerError(admission.error, 503);
    const game = await lockPuzzlerGame(tx, gameId);
    const [match] = await tx.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId)).for("update");
    if (!match || match.status === "completed") throw new PuzzlerError("Puzzler is unavailable for execution");
    const config = JSON.parse(game.config) as { puzzlerSdk?: number; executionPolicy?: string };
    if (config.executionPolicy !== "models") throw new PuzzlerError("Puzzler requires a model execution policy");
    if (game.status !== "in_progress" || match.status !== "running" || config.puzzlerSdk !== 3) {
      throw new PuzzlerError("Match has no accepted execution request");
    }
    if (providerRetryPending(game.config)) {
      throw new PuzzlerError("Provider retry backoff is still pending");
    }
    const owners = await tx.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active"))).for("update");
    if (owners.some(owner => !owner.expiresAt || Date.parse(owner.expiresAt) > Date.now())) throw new PuzzlerError("Puzzler is already running");
    for (const owner of owners) await tx.update(schema.gameRunOwners).set({ status: "expired" }).where(eq(schema.gameRunOwners.id, owner.id));
    const ownerEpoch = randomUUID();
    await tx.insert(schema.gameRunOwners).values({ id: randomUUID(), gameId, ownerEpoch, processId: worker.processId ?? String(process.pid), expiresAt: new Date(Date.now() + 120_000).toISOString() });
    await tx.update(schema.puzzlerMatches).set({ status: "running", failure: null }).where(eq(schema.puzzlerMatches.gameId, gameId));
    await tx.update(schema.games).set({ status: "in_progress", startedAt: game?.startedAt ?? new Date().toISOString() }).where(eq(schema.games.id, gameId));
    return ownerEpoch;
  });
}
export async function fence(tx: Tx, gameId: string, epoch: string, expectedHead: number) {
  const game = await lockPuzzlerGame(tx, gameId);
  remainingExecutionTime(executionDeadline(JSON.parse(game.config).executionDeadlineMs));
  const [owner] = await tx.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.ownerEpoch, epoch))).for("update");
  if (!owner || owner.status !== "active" || !owner.expiresAt || Date.parse(owner.expiresAt) <= Date.now()) throw new PuzzlerError("Puzzler owner lease lost");
  const [match] = await tx.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId)).for("update");
  if (!match || match.head !== expectedHead || match.status !== "running") throw new PuzzlerError("Puzzler accepted head changed");
  return match;
}
/** Every mutation shares the provider journal's game-first lock order. */
async function lockPuzzlerGame(tx: Tx, gameId: string) {
  const [game] = await tx.select({ gameKind: schema.games.gameKind, status: schema.games.status, startedAt: schema.games.startedAt, config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId)).for("update");
  if (!game || game.gameKind !== "puzzler") throw new PuzzlerError("Puzzler match not found", 404);
  return game;
}
export async function verifiedJson<T>(value: T): Promise<StoredPayload<T>> { return storeJson(value); }

export interface CapturedDecisionIdentity { slot: string; inputHash: string; candidateHash: string }
async function assertCapturedDecision(turn: typeof schema.puzzlerTurns.$inferSelect | undefined, identity: CapturedDecisionIdentity): Promise<void> {
  if (!turn || turn.inputHash !== identity.inputHash || !turn.evidence || (turn.status !== "captured" && turn.status !== "accepted")) throw new PuzzlerError("Frozen decision input or capture changed");
  const evidence = await readJson(turn.evidence) as { inputHash: string; candidate: unknown };
  if (evidence.inputHash !== identity.inputHash || canonicalDigest(evidence.candidate) !== identity.candidateHash) throw new PuzzlerError("Decision retry changed the captured candidate");
}
export async function captureDecision(db: DrizzleDB, gameId: string, epoch: string, head: number, identity: CapturedDecisionIdentity, evidence: StoredPayload): Promise<boolean> {
  return db.transaction(async tx => {
    await lockPuzzlerGame(tx, gameId);
    const [turn] = await tx.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, identity.slot))).for("update");
    if (turn?.status === "captured" || turn?.status === "accepted") {
      await assertCapturedDecision(turn, identity);
      if (turn.status === "accepted") return true;
    }
    await fence(tx, gameId, epoch, head);
    if (!turn || turn.inputHash !== identity.inputHash || turn.baseHead !== head) throw new PuzzlerError("Frozen decision identity changed");
    if (turn.status === "prepared") await tx.update(schema.puzzlerTurns).set({ evidence, status: "captured" }).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, identity.slot)));
    return false;
  });
}

export async function commit<Checkpoint extends JournalCheckpoint, Event extends JournalEvent>(db: DrizzleDB, gameId: string, epoch: string, head: number, checkpoint: Checkpoint, body: Event, decision?: CapturedDecisionIdentity, validateFrozen?: (input: unknown) => void): Promise<void> {
  const [checkpointRef, bodyRef] = await Promise.all([verifiedJson(checkpoint), verifiedJson(body)]);
  await db.transaction(async tx => {
    await lockPuzzlerGame(tx, gameId);
    if (decision) {
      const [turn] = await tx.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, decision.slot))).for("update");
      await assertCapturedDecision(turn, decision);
      if (turn!.status === "accepted") return;
    }
    const match = await fence(tx, gameId, epoch, head);
    if ((head === 0) !== (body.kind === "initialized") || (head === 0 && match.headHash !== genesis)) {
      throw new Error("Only the first Puzzler event can initialize a match");
    }
    if (canonicalDigest(checkpoint.rule.commission) !== match.commissionHash) throw new Error("Proposed commission changed");
    const frozen = await readJson(match.input) as JournalInput;
    if (canonicalDigest({ versionDigest: match.versionDigest, input: frozen }) !== match.requestHash) throw new Error("Frozen Puzzler input identity mismatch");
    if (canonicalDigest(checkpoint.rule.roster) !== canonicalDigest(frozen.initialize.roster)) throw new Error("Proposed roster changed");
    validateFrozen?.(frozen);
    const eventHash = canonicalDigest({ sequence: head + 1, priorHash: match.headHash, body, checkpointHash: canonicalDigest(checkpoint) });
    await tx.insert(schema.puzzlerEvents).values({ gameId, sequence: head + 1, priorHash: match.headHash, eventHash, kind: body.kind, body: bodyRef, checkpoint: checkpointRef });
    await tx.update(schema.puzzlerMatches).set({ head: head + 1, headHash: eventHash, checkpoint: checkpointRef, ...(body.kind === "result" ? { status: "completed" as const } : {}) }).where(eq(schema.puzzlerMatches.gameId, gameId));
    if (decision) {
      const updated = await tx.update(schema.puzzlerTurns).set({ status: "accepted", receipt: bodyRef }).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, decision.slot), eq(schema.puzzlerTurns.baseHead, head), eq(schema.puzzlerTurns.inputHash, decision.inputHash), eq(schema.puzzlerTurns.status, "captured"))).returning();
      if (updated.length !== 1) throw new Error("Frozen Puzzler turn missing");
    }
    if (body.kind === "result") {
      await tx.insert(schema.puzzlerResults).values({ gameId, commissionHash: match.commissionHash, sourceHead: head + 1, body: bodyRef });
      const outcome = body.result.outcome; const ids = outcome.kind === "selection" ? outcome.playerIds : outcome.orderedPlayerIds;
      for (const [i, seatId] of ids.entries()) await tx.insert(schema.puzzlerResultMembers).values({ gameId, seatId, rank: outcome.kind === "ranking" ? i + 1 : null });
      await tx.update(schema.games).set({ status: "completed", endedAt: new Date().toISOString() }).where(eq(schema.games.id, gameId));
      await tx.update(schema.gameRunOwners).set({ status: "closed", closedAt: new Date().toISOString() }).where(eq(schema.gameRunOwners.ownerEpoch, epoch));
    }
    await tx.update(schema.gameRunOwners).set({ lastPersistedEventSequence: head + 1, heartbeatAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString() }).where(eq(schema.gameRunOwners.ownerEpoch, epoch));
  });
}

export function openDirectorWindow(director: CommunicationDirectorState, window: CommunicationWindowPolicy, allocation = { id: window.allocationId, maxTurns: window.order.length * window.laps, maxBytes: window.totalBytes, perSeatTurns: window.laps, perSeatBytes: window.perSeatBytes, messageBytes: window.messageBytes }) {
  if (allocation.id !== window.allocationId) throw new Error("House window must bind its frozen communication allocation");
  return openWindow(registerAllocation(director, allocation), window);
}
