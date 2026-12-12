import { audioReadySequence, isCompletedGameAudioSettled } from "./audio-frontier.js";
import { loadPayloads, mapPayloadBatch } from "./payload-storage.js";
import { isViewerGame } from "./game-visibility.js";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { werewolfDecisionArtifact, werewolfGameplayDecision, type WerewolfEvent } from "@influence/engine/werewolf";
import { exactStructuredOutputRegistry } from "@influence/engine";
import { projectWerewolfPresentation } from "@influence/engine/werewolf/presentation";
import { werewolfThinkingActions, type WerewolfThinking, type WerewolfThinkingEntry } from "@influence/engine/werewolf/thinking";
import { schema, type DrizzleDB } from "../db/index.js";
import { readWerewolfEvents, WerewolfGameError } from "./werewolf-games.js";
import { sha256StableJson } from "./stable-hash.js";

export interface ReadWerewolfThinkingOptions {
  throughEventSequence?: number;
  includeHidden?: boolean;
  actorId?: string;
  preloadedGame?: Pick<typeof schema.games.$inferSelect, "id" | "gameKind" | "config" | "hiddenAt" | "startedAt">;
  preloadedEvents?: WerewolfEvent[];
}

/** Explicit opt-in surface. Omit the cursor for the latest audio-ready prefix. Never return prompts, native reasoning, or pending calls. */
export async function readWerewolfThinking(
  db: Pick<DrizzleDB, "select">,
  id: string,
  audience: string,
  cursor?: number,
  options?: Pick<ReadWerewolfThinkingOptions, "actorId" | "preloadedGame" | "preloadedEvents">,
): Promise<WerewolfThinking> {
  const result = await readWerewolfProductionThinking(db, id, audience, cursor, options);
  // Public reasoning remains audience-local. Canonical private sequence gaps
  // belong only to the separately authorized production source read.
  return { cursor: result.cursor, entries: result.entries.map(({ eventSequence: _eventSequence, ...entry }) => entry) };
}

export interface WerewolfProductionThinkingEntry extends WerewolfThinkingEntry { eventSequence: number }
export interface WerewolfProductionThinking { cursor: number; entries: WerewolfProductionThinkingEntry[] }

/** Producer-source evidence, batched once for a fixed accepted prefix. Route
 * authorization is required separately; this never widens Mystery visibility. */
export async function readWerewolfProductionThinking(
  db: Pick<DrizzleDB, "select">,
  id: string,
  audience: string,
  cursor: number | undefined,
  options: ReadWerewolfThinkingOptions = {},
): Promise<WerewolfProductionThinking> {
  if (audience !== "omniscient") throw new WerewolfGameError("Thinking is available only in Omniscient mode", 403);
  const game = options.preloadedGame ?? (await db.select({ id: schema.games.id, gameKind: schema.games.gameKind, config: schema.games.config, hiddenAt: schema.games.hiddenAt, startedAt: schema.games.startedAt }).from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), options.includeHidden ? undefined : isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id)))))[0];
  if (!game || game.gameKind !== "werewolf" || !isViewerGame(options.includeHidden ? { ...game, hiddenAt: null } : game)) throw new WerewolfGameError("Game not found", 404);
  if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
  const [ready, rawEvents] = await Promise.all([
    options.includeHidden ? Promise.resolve(null) : audioReadySequence(db, game.id, game.config),
    options.preloadedEvents !== undefined ? Promise.resolve(options.preloadedEvents) : readWerewolfEvents(db, game.id),
  ]);
  if (ready === 0) return {cursor:0,entries:[]};
  const allEvents = rawEvents.filter(event => ready === null || event.sequence <= ready);
  if (options.throughEventSequence !== undefined && (!Number.isSafeInteger(options.throughEventSequence) || options.throughEventSequence < 1 || !allEvents.some(event => event.sequence === options.throughEventSequence))) throw new WerewolfGameError("Invalid production thinking prefix");
  const events = options.throughEventSequence === undefined ? allEvents : allEvents.filter(event => event.sequence <= options.throughEventSequence!);
  const frame = projectWerewolfPresentation(events, "omniscient", cursor);
  const actions = werewolfThinkingActions(events, frame.view.cursor);
  if (!actions.length) return { cursor: frame.view.cursor, entries: [] };
  const eligibleSequences = new Set(actions.map(action => action.event.sequence));
  // Select metadata first and hydrate only payloads actually required by eligible non-target actions.
  const calls = await db.select({ actorId: schema.providerLogicalCalls.actorId, action: schema.providerLogicalCalls.action,
    semantic: schema.providerLogicalCalls.semanticCoordinate, value: schema.providerLogicalCalls.acceptedValue,
    hash: schema.providerLogicalCalls.acceptedValueSha256 }).from(schema.providerLogicalCalls)
    .where(and(eq(schema.providerLogicalCalls.gameId, game.id), eq(schema.providerLogicalCalls.actorRole, "player"), isNotNull(schema.providerLogicalCalls.acceptedAttemptId)));
  const bySequence = new Map<number, typeof calls[number]>();
  for (const call of calls) {
    const semantic = call.semantic;
    if (!semantic || typeof semantic !== "object" || !("kind" in semantic) || semantic.kind !== "werewolf_action"
      || !("eventSequence" in semantic) || typeof semantic.eventSequence !== "number") continue;
    if (!eligibleSequences.has(semantic.eventSequence)) continue;
    if (bySequence.has(semantic.eventSequence)) throw new Error("Ambiguous Werewolf accepted thinking provenance");
    bySequence.set(semantic.eventSequence, call);
  }
  const selectedActions = options.actorId
    ? actions.filter(action => action.event.payload.actorId === options.actorId)
    : actions;
  const toHydrate: Array<{ sequence: number; ref: NonNullable<typeof calls[number]["value"]> }> = [];
  for (const { event } of selectedActions) {
    const { decision, fallback: _fallback, ...request } = event.payload;
    if (decision.kind === "target") continue;
    const call = bySequence.get(event.sequence);
    if (call?.value && call.actorId === request.actorId && call.action === `werewolf.${request.action}`) {
      toHydrate.push({ sequence: event.sequence, ref: call.value });
    }
  }
  const hydratedBySequence = new Map<number, unknown>(
    toHydrate.length
      ? await mapPayloadBatch(toHydrate, async ({ sequence, ref }) => [sequence, await loadPayloads(ref)] as const)
      : [],
  );
  return { cursor: frame.view.cursor, entries: selectedActions.flatMap(({ event, day, cursor }) => {
    const { decision, fallback: _fallback, ...request } = event.payload;
    // Target actions already persisted thinking as part of their accepted decision.
    let thinking = decision.kind === "target" ? decision.thinking : null;
    if (decision.kind !== "target") {
      const call = bySequence.get(event.sequence);
      const value = hydratedBySequence.get(event.sequence);
      if (call && value && typeof value === "object" && "thinking" in value && call.actorId === request.actorId && call.action === `werewolf.${request.action}`) {
        if (call.hash !== sha256StableJson(value)) throw new Error("Werewolf thinking evidence failed integrity check");
        const decoded = exactStructuredOutputRegistry.decodeAcceptedValue(werewolfDecisionArtifact(request), value);
        if (decoded.status !== "valid") throw new Error("Invalid accepted Werewolf thinking evidence");
        if (sha256StableJson(werewolfGameplayDecision(decoded.value)) !== sha256StableJson(decision)) throw new Error("Werewolf thinking does not match the committed action");
        thinking = "thinking" in decoded.value ? decoded.value.thinking : null;
      }
    }
    return thinking?.trim() ? [{ eventSequence: event.sequence, cursor, day, actorId: request.actorId, action: request.action, thinking }] : [];
  }) };
}

export function sliceCompletedWerewolfThinking(
  projection: WerewolfThinking,
  cursor: number,
): WerewolfThinking {
  const effectiveCursor = Math.min(cursor, projection.cursor);
  return {
    cursor: effectiveCursor,
    entries: projection.entries.filter((entry) => entry.cursor <= effectiveCursor),
  };
}

/**
 * Builds the full completed public Omniscient thinking projection (already
 * integrity-verified and stripped of private prompts/native reasoning/sequence
 * IDs) so replay viewers never hit PostgreSQL per cue.
 */
export async function buildCompletedWerewolfThinkingProjection(
  db: Pick<DrizzleDB, "select">,
  id: string,
): Promise<{ payload: WerewolfThinking | null; shouldCache: boolean }> {
  const [game] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      hiddenAt: schema.games.hiddenAt,
      config: schema.games.config,
      startedAt: schema.games.startedAt,
    })
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game) || game.status !== "completed" || !game.startedAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }
  const payload = await readWerewolfThinking(db, game.id, "omniscient", undefined, { preloadedGame: game });
  return { payload, shouldCache: true };
}
