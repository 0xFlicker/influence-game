import { and, asc, eq, lt, or } from "drizzle-orm";
import { getPublicPostgameMedia } from "./postgame-media.js";
import { readWerewolfCastingPlayers } from "./werewolf-cast.js";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame, operatorInspectionGameFilter } from "./game-visibility.js";
import { hasPuzzlerEvidenceAccess } from "./evidence-access.js";
import { canAccessPuzzler } from "./puzzler/access.js";
import { loadPackageAdmission, type PackageDecisionPlan } from "./puzzler/package-runtime.js";
import { readJson } from "./payload-storage.js";
import {
  gameHref,
  gameReplayHref,
  gameResultsHref,
  werewolfMomentHref,
  gameReplaySequenceHref,
} from "@influence/engine/game-links";
import {
  resolveHouseSpectatorGame,
  houseGameIdentity,
  readHouseGameTitles,
  HouseInspectionError,
  type HouseGame,
} from "./house-game-access.js";
import { loadHouseWerewolfHistory } from "./house-werewolf-inspection.js";
import { loadHouseInfluenceHistory } from "./house-influence-inspection.js";
import {
  encodeHouseCursor,
  decodeHouseCursor,
  assertHouseCursorHead,
  houseJsonBytes,
  fitHousePage,
  HOUSE_PAGE_BYTES,
  type HouseCursor,
} from "./house-read-cursor.js";
import { readHouseGameResults } from "./house-game-results.js";
import { readWerewolfThinking } from "./werewolf-thinking.js";
import { getPublicWatchIntelligence } from "./public-watch-intelligence.js";
import { readAudioPublication } from "./audio-publication.js";
import {
  indexInfluenceAudioClips,
  indexWerewolfAudioClips,
  type HouseAudioClipSummary,
} from "./house-game-audio.js";

function withOptionalAudio<T extends object>(
  item: T,
  audio: HouseAudioClipSummary[] | undefined,
): T & { audio?: HouseAudioClipSummary[] } {
  return audio ? { ...item, audio } : item;
}

export interface HouseInspectionInput {
  gameIdOrSlug: string;
  audience?: "public" | "mystery" | "omniscient";
  view?: "current" | "replay";
  cursor?: string;
  limit?: number;
}
export interface HouseThinkingInput {
  gameIdOrSlug: string;
  audience: "public" | "omniscient";
  position: number[];
  actorId?: string;
  cursor?: string;
  limit?: number;
}
export interface HouseThinkingAccess {
  userId?: string;
  producer?: boolean;
  verifyLiveProducerRole?: boolean;
  verifyLiveCompetitionAccess?: boolean;
  roles?: readonly string[];
  permissions?: readonly string[];
}
function audienceFor(
  game: HouseGame,
  value?: HouseInspectionInput["audience"],
) {
  const audience =
    value ?? (game.gameKind === "werewolf" ? "mystery" : "public");
  if (
    game.gameKind === "werewolf" ? audience === "public" : audience !== "public"
  )
    throw new HouseInspectionError(
      "invalid_input",
      "Audience does not belong to this game",
    );
  return audience;
}
function continuations(c: HouseCursor, active: boolean) {
  const more = c.after.some((n, i) => n < c.through[i]!);
  return {
    nextCursor: more ? encodeHouseCursor({ ...c, poll: false }) : null,
    pollCursor:
      !more && active ? encodeHouseCursor({ ...c, poll: true }) : null,
  };
}
function paging(
  input: HouseInspectionInput,
  game: { id: string; gameKind: HouseCursor["gameKind"] },
  audience: HouseCursor["audience"],
  head: number[],
) {
  const binding = {
    gameId: game.id,
    gameKind: game.gameKind,
    audience,
    lane: "history" as const,
    actorId: null,
  };
  const c = input.cursor
    ? decodeHouseCursor(input.cursor, binding)
    : {
        version: 1 as const,
        ...binding,
        after: head.map(() => 0),
        through: head,
        poll: false,
        cutoff: [],
      };
  assertHouseCursorHead(c, head);
  if (c.cutoff.length)
    throw new HouseInspectionError(
      "invalid_cursor",
      "History cursor cannot have a thinking cutoff",
    );
  if (c.poll) c.through = head;

  return c;
}
export async function readHouseGame(
  db: DrizzleDB,
  input: HouseInspectionInput,
) {
  return db.transaction(
    async (tx) => {
      const game = await resolveHouseSpectatorGame(tx, input.gameIdOrSlug),
        audience = audienceFor(game, input.audience);
      if (input.cursor && input.view === "current")
        throw new HouseInspectionError(
          "invalid_input",
          "A cursor continues replay; it cannot request current view",
        );
      const view = input.cursor ? "replay" : (input.view ?? "current"),
        limit = input.limit ?? 10;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
        throw new HouseInspectionError(
          "invalid_input",
          "Limit must be between 1 and 20",
        );
      const trailerPromise = game.status === "completed"
        ? getPublicPostgameMedia(tx, game.id).then((media) => ({ ...media, shareHref: gameHref(game.slug) }))
        : Promise.resolve(null);
      const titlePromise = readHouseGameTitles(tx, [game.id]).then((titles) => titles.get(game.id));
      const audioPromise = readAudioPublication(tx, game.id, audience, audience !== "mystery");
      if (game.gameKind === "werewolf" && audience !== "public") {
        const [trailer, title, casting, frames, audioPublication] = await Promise.all([
          trailerPromise,
          titlePromise,
          !game.startedAt
            ? readWerewolfCastingPlayers(tx, [game.id]).then((map) =>
                (map.get(game.id) ?? []).map(({ id, name, personaKey, available }) => ({
                  id,
                  name,
                  personaKey,
                  available,
                })),
              )
            : Promise.resolve(null),
          loadHouseWerewolfHistory(tx, game, audience),
          audioPromise,
        ]);
        const audioIndex = indexWerewolfAudioClips(audioPublication);
        const base = {
          schemaVersion: 1 as const,
          game: houseGameIdentity(game, title),
          audience,
          view,
          contentTrust: "untrusted_game_authored" as const,
          trailer,
        };
        const c = paging(input, game, audience, [frames.length]);
        return fitHousePage(
          (count) => {
            const rawEntries =
              view === "current"
                ? frames.slice(Math.max(0, frames.length - count))
                : frames.slice(
                    c.after[0],
                    Math.min(c.through[0]!, c.after[0]! + count),
                  );
            const entries = rawEntries.map((entry) =>
              withOptionalAudio(entry, audioIndex.forCursor(entry.cursor)),
            );
            const after =
              view === "current"
                ? frames.length
                : (entries.at(-1)?.cursor ?? c.after[0]!);
            return {
              ...base,
              audience,
              gameKind: "werewolf" as const,
              position: { cursor: after },
              snapshot: frames[after - 1]?.snapshot ?? null,
              casting,
              entries,
              capabilities: {
                results: Boolean(frames[after - 1]?.snapshot.outcome),
                thinking: audience === "omniscient",
                audio: audioIndex.hasAudioThrough(after),
                manualReread:
                  game.status === "suspended" || game.status === "waiting",
              },
              ...continuations(
                { ...c, after: [after] },
                game.status === "in_progress",
              ),
              links: {
                replay: after
                  ? werewolfMomentHref(game.slug, audience, after)
                  : gameReplayHref(game.slug, undefined, audience),
                results:
                  frames[after - 1]?.snapshot.outcome
                    ? gameResultsHref(game.slug)
                    : null,
              },
            };
          },
          Math.min(limit, c.through[0]! - c.after[0]!),
        );
      }
      const [trailer, title, { facts, dialogue }, audioPublication] = await Promise.all([
        trailerPromise,
        titlePromise,
        loadHouseInfluenceHistory(tx, game),
        audioPromise,
      ]);
      const audioIndex = indexInfluenceAudioClips(audioPublication);
      const base = {
        schemaVersion: 1 as const,
        game: houseGameIdentity(game, title),
        audience,
        view,
        contentTrust: "untrusted_game_authored" as const,
        trailer,
      };
      const c = paging(input, game, audience, [facts.length, dialogue.length]);
      const priorRetrospective = dialogue.slice(0, c.after[1]).findLast(entry => entry.retrospectiveSource !== null)?.retrospectiveSource;
      if (view === "replay" && priorRetrospective && priorRetrospective.eventSequence > (facts[c.after[0]! - 1]?.sequence ?? 0)) throw new HouseInspectionError("invalid_cursor", "Dialogue cursor advances beyond its canonical retrospective prefix");
      const winnerDeterminedIndex = facts.findIndex(fact => fact.eventType === "jury.winner_determined");
      return fitHousePage(
        (count) => {
          // Two independent lanes, alternating page allocation; no invented merged chronology.
          let f = c.after[0]!,
            d = c.after[1]!;
          for (let n = 0; n < count; n++) {
            const source = dialogue[d]?.retrospectiveSource;
            const dialogueReady = d < c.through[1]! && (!source || source.eventSequence <= (facts[f - 1]?.sequence ?? 0));
            if (f < c.through[0]! && (n % 2 === 0 || !dialogueReady)) f++;
            else if (dialogueReady) d++;
          }
          const factCount = f - c.after[0]!,
            dialogueCount = d - c.after[1]!;
          if (view === "current") {
            f = facts.length;
            d = dialogue.length;
          }
          const snapshot = facts[f - 1] ?? null;
          const hasResults = winnerDeterminedIndex !== -1 && winnerDeterminedIndex < f;
          const pageFacts = facts
            .slice(view === "current" ? f - factCount : c.after[0], f)
            .map((fact) => withOptionalAudio(fact, audioIndex.forFact(fact.sequence)));
          const pageDialogue = dialogue
            .slice(view === "current" ? d - dialogueCount : c.after[1], d)
            .map((entry) =>
              withOptionalAudio(
                entry,
                audioIndex.forDialogue(entry.rowId, entry.entrySequence),
              ),
            );
          const hasAudio =
            audioPublication !== null && audioPublication.clips.length > 0
              ? audioIndex.hasAudioInPrefix(
                  snapshot?.sequence ?? 0,
                  new Set(dialogue.slice(0, d).map((entry) => String(entry.rowId))),
                  new Set(
                    dialogue
                      .slice(0, d)
                      .flatMap((entry) =>
                        entry.entrySequence !== null ? [entry.entrySequence] : [],
                      ),
                  ),
                )
              : false;
          return {
            ...base,
            audience: "public" as const,
            gameKind: "influence" as const,
            position: {
              eventSequence: snapshot?.sequence ?? 0,
              transcriptSequence: dialogue[d - 1]?.entrySequence ?? null,
            },
            ordering:
              "Independent canonical and dialogue lanes; legacy dialogue ordering is approximate" as const,
            snapshot,
            facts: pageFacts,
            dialogue: pageDialogue,
            capabilities: {
              results: hasResults,
              thinking: true,
              audio: hasAudio,
              manualReread:
                game.status === "suspended" || game.status === "waiting",
            },
            ...continuations(
              { ...c, after: [f, d] },
              game.status === "in_progress",
            ),
            links: {
              replay: snapshot
                ? gameReplaySequenceHref(game.slug, snapshot.sequence)
                : gameReplayHref(game.slug),
              results: hasResults ? gameResultsHref(game.slug) : null,
            },
          };
        },
        Math.min(
          limit,
          c.through.reduce((n, h, i) => n + h - c.after[i]!, 0),
        ),
      );
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export function formatHouseInspectionResults(
  result: Awaited<ReturnType<typeof readHouseGameResults>>,
) {
  if (!result.ok)
    throw new HouseInspectionError(
      result.status === "not_found" ? "not_accessible" : result.status,
      result.error,
    );
  const value = {
    schemaVersion: 1 as const,
    gameKind: result.gameKind,
    result,
    href: gameResultsHref(result.game.slug),
    contentTrust: "untrusted_game_authored" as const,
  };
  if (houseJsonBytes(value) > 256 * 1024)
    throw new HouseInspectionError(
      "entry_too_large",
      "Complete results exceed the response budget",
    );
  return value;
}
export async function readHouseInspectionResults(
  db: DrizzleDB,
  id: string,
  options?: { includeHidden?: boolean },
) {
  return formatHouseInspectionResults(await readHouseGameResults(db, id, options));
}
export async function readHouseGameThinking(
  db: DrizzleDB,
  input: HouseThinkingInput,
  access?: HouseThinkingAccess,
) {
  return db.transaction(
    async (tx) => {
      const [candidate] = await tx
        .select()
        .from(schema.games)
        .where(
          and(
            operatorInspectionGameFilter(),
            or(eq(schema.games.id, input.gameIdOrSlug), eq(schema.games.slug, input.gameIdOrSlug)),
          ),
        )
        .limit(1);
      if (!candidate) {
        throw new HouseInspectionError("not_accessible", "Game is unavailable");
      }
      if (candidate.gameKind === "puzzler") {
        let authorized = false;
        if (access?.verifyLiveProducerRole || access?.verifyLiveCompetitionAccess) {
          // Puzzler always requires the current live House `manage_competitions` permission;
          // Producer role alone never grants access to Puzzler.
          if ((access.verifyLiveCompetitionAccess || access.verifyLiveProducerRole) && (await canAccessPuzzler(tx, access.userId))) {
            authorized = true;
          }
        } else {
          authorized =
            hasPuzzlerEvidenceAccess({
              userId: access?.userId,
              roles: access?.roles,
              permissions: access?.permissions,
            }) ||
            Boolean(access?.userId && (await canAccessPuzzler(tx, access.userId)));
        }
        if (!authorized) {
          throw new HouseInspectionError("not_accessible", "Game is unavailable");
        }
        if (input.audience !== "omniscient") {
          throw new HouseInspectionError("invalid_input", "Thinking requires Omniscient viewing");
        }
        if (
          input.position.length !== 1 ||
          !Number.isSafeInteger(input.position[0]) ||
          input.position[0]! < 0 ||
          !Number.isSafeInteger(input.limit ?? 10) ||
          (input.limit ?? 10) < 1 ||
          (input.limit ?? 10) > 20
        ) {
          throw new HouseInspectionError("invalid_input", "Invalid thinking position or limit");
        }
        const { row: matchRow, input: matchInput } = await loadPackageAdmission(tx, candidate.id);
        const throughSequence = input.position[0]!;
        if (throughSequence > matchRow.head) {
          throw new HouseInspectionError("invalid_cursor", "Invalid thinking position");
        }
        const seatNameById = new Map(matchInput.seats.map((seat) => [seat.id, seat.name] as const));
        const turns = throughSequence === 0
          ? []
          : await tx
              .select({
                slot: schema.puzzlerTurns.slot,
                baseHead: schema.puzzlerTurns.baseHead,
                plan: schema.puzzlerTurns.plan,
                evidence: schema.puzzlerTurns.evidence,
              })
              .from(schema.puzzlerTurns)
              .where(
                and(
                  eq(schema.puzzlerTurns.gameId, candidate.id),
                  eq(schema.puzzlerTurns.status, "accepted"),
                  lt(schema.puzzlerTurns.baseHead, throughSequence),
                ),
              )
              .orderBy(asc(schema.puzzlerTurns.baseHead));

        const entries: Array<{
          sequence: number;
          slot: string;
          kind: "speech" | "action";
          actorId: string;
          actorName: string;
          text: string;
        }> = [];
        for (const turn of turns) {
          if (!turn.evidence) continue;
          const [plan, evidence] = await Promise.all([
            readJson(turn.plan) as Promise<PackageDecisionPlan>,
            readJson(turn.evidence) as Promise<{ candidate: unknown; inputHash: string; thinking?: unknown } | null>,
          ]);
          const text = typeof evidence?.thinking === "string" ? evidence.thinking.trim() : "";
          if (!text) continue;
          if (input.actorId && plan.actorId !== input.actorId) continue;
          entries.push({
            sequence: turn.baseHead + 1,
            slot: turn.slot,
            kind: plan.kind,
            actorId: plan.actorId,
            actorName: seatNameById.get(plan.actorId) ?? plan.actorId,
            text,
          });
        }

        const binding = {
          gameId: candidate.id,
          gameKind: "puzzler" as const,
          audience: "omniscient" as const,
          lane: "thinking" as const,
          actorId: input.actorId ?? null,
        };
        const c = input.cursor
          ? decodeHouseCursor(input.cursor, binding)
          : {
              version: 1 as const,
              ...binding,
              after: [0],
              through: [entries.length],
              poll: false,
              cutoff: input.position,
            };
        assertHouseCursorHead(c, [entries.length]);
        if (c.poll || JSON.stringify(c.cutoff) !== JSON.stringify(input.position)) {
          throw new HouseInspectionError("invalid_cursor", "Thinking cutoff changed");
        }
        const title = (await readHouseGameTitles(tx, [candidate.id])).get(candidate.id);
        return fitHousePage(
          (count) => {
            const page = entries.slice(
              c.after[0],
              Math.min(c.through[0]!, c.after[0]! + count),
            );
            return {
              schemaVersion: 1 as const,
              game: {
                id: candidate.id,
                slug: candidate.slug,
                ...(title ? { title } : {}),
                gameKind: "puzzler" as const,
                status: candidate.status,
                createdAt: candidate.createdAt,
                href: `/puzzler/${candidate.id}`,
              },
              audience: "omniscient" as const,
              contentTrust: "untrusted_game_authored" as const,
              gameKind: "puzzler" as const,
              position: input.position,
              entries: page,
              availability: entries.length ? ("available" as const) : ("not_captured" as const),
              effectiveLimit: 20,
              nextCursor: continuations(
                { ...c, after: [c.after[0]! + page.length] },
                false,
              ).nextCursor,
            };
          },
          Math.min(input.limit ?? 10, c.through[0]! - c.after[0]!),
        );
      }

      if (!isViewerGame(candidate)) {
        throw new HouseInspectionError("not_accessible", "Game is unavailable");
      }
      const game = await resolveHouseSpectatorGame(tx, input.gameIdOrSlug),
        audience = audienceFor(game, input.audience);
      if (
        !input.position.length ||
        input.position.some((n) => !Number.isSafeInteger(n) || n < 0) ||
        !Number.isSafeInteger(input.limit ?? 10) ||
        (input.limit ?? 10) < 1 ||
        (input.limit ?? 10) > 20
      )
        throw new HouseInspectionError(
          "invalid_input",
          "Invalid thinking position or limit",
        );
      const title = (await readHouseGameTitles(tx, [game.id])).get(game.id);
      const base = {
        schemaVersion: 1 as const,
        game: houseGameIdentity(game, title),
        audience,
        contentTrust: "untrusted_game_authored" as const,
      };
      if (game.gameKind === "werewolf" && audience === "omniscient") {
        const [frames, audioPublication] = await Promise.all([
          loadHouseWerewolfHistory(tx, game, audience),
          readAudioPublication(tx, game.id, "omniscient", true),
        ]);
        const audioIndex = indexWerewolfAudioClips(audioPublication);
        if (input.position.length !== 1 || input.position[0]! > frames.length)
          throw new HouseInspectionError(
            "invalid_cursor",
            "Invalid thinking position",
          );
        const entries =
          input.position[0] === 0
            ? []
            : (
                await validatedWerewolfThinking(
                  tx,
                  game.id,
                  audience,
                  input.position[0]!,
                )
              ).entries.filter(
                (e) => !input.actorId || e.actorId === input.actorId,
              );
        const binding = {
          gameId: game.id,
          gameKind: game.gameKind,
          audience,
          lane: "thinking" as const,
          actorId: input.actorId ?? null,
        };
        const c = input.cursor
          ? decodeHouseCursor(input.cursor, binding)
          : {
              version: 1 as const,
              ...binding,
              after: [0],
              through: [entries.length],
              poll: false,
              cutoff: input.position,
            };
        assertHouseCursorHead(c, [entries.length]);
        if (
          c.poll ||
          JSON.stringify(c.cutoff) !== JSON.stringify(input.position)
        )
          throw new HouseInspectionError(
            "invalid_cursor",
            "Thinking cutoff changed",
          );
        return fitHousePage(
          (count) => {
            const page = entries
              .slice(c.after[0], Math.min(c.through[0]!, c.after[0]! + count))
              .map((entry) =>
                withOptionalAudio(
                  entry,
                  audioIndex.forThinking(entry.cursor, entry.actorId, entry.thinking),
                ),
              );
            return {
              ...base,
              audience,
              gameKind: "werewolf" as const,
              position: input.position,
              entries: page,
              availability: entries.length
                ? ("available" as const)
                : ("not_captured" as const),
              effectiveLimit: 20,
              nextCursor: continuations(
                { ...c, after: [c.after[0]! + page.length] },
                false,
              ).nextCursor,
            };
          },
          Math.min(input.limit ?? 10, c.through[0]! - c.after[0]!),
        );
      }
      if (game.gameKind !== "influence" || audience !== "public")
        throw new HouseInspectionError(
          "invalid_input",
          "Thinking requires Omniscient viewing",
        );
      if (input.cursor || input.position.length !== 2 || !input.actorId)
        throw new HouseInspectionError(
          "invalid_input",
          "Influence thinking requires an actor and canonical/transcript cutoff; it returns at most eight recent cards",
        );
      const [{ facts, dialogue }, audioPublication] = await Promise.all([
        loadHouseInfluenceHistory(tx, game),
        readAudioPublication(tx, game.id, "public", true),
      ]);
      const audioIndex = indexInfluenceAudioClips(audioPublication);
      const [sequence, transcript] = input.position;
      const frame =
        sequence === 0 ? null : facts.find((f) => f.sequence === sequence);
      if (
        (sequence !== 0 && !frame) ||
        (transcript !== 0 &&
          !dialogue.some((e) => e.entrySequence === transcript))
      )
        throw new HouseInspectionError(
          "invalid_cursor",
          "Invalid thinking position",
        );
      const result = await getPublicWatchIntelligence(tx, {
        gameIdOrSlug: game.id,
        actorPlayerId: input.actorId,
        throughEventSequence: sequence,
        throughTranscriptSequence: transcript,
        round: frame?.round ?? 0,
        phase: frame?.phase ?? "INIT",
        limit: Math.min(input.limit ?? 8, 8),
      });
      if (!result.ok)
        throw new HouseInspectionError(
          "unavailable",
          "Thinking is unavailable",
        );
      const value = {
        ...base,
        audience: "public" as const,
        gameKind: "influence" as const,
        position: input.position,
        entries: result.intelligence.thinking.cards.map((card) =>
          withOptionalAudio(card, audioIndex.forThinkingCard(card)),
        ),
        availability: result.intelligence.thinking.status,
        limitation: result.intelligence.thinking.reason ?? null,
        effectiveLimit: 8,
        nextCursor: null,
      };
      if (houseJsonBytes(value) > HOUSE_PAGE_BYTES - 8192)
        throw new HouseInspectionError(
          "entry_too_large",
          "Thinking exceeds the response budget",
        );
      return value;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function validatedWerewolfThinking(
  ...args: Parameters<typeof readWerewolfThinking>
) {
  try {
    return await readWerewolfThinking(...args);
  } catch {
    throw new HouseInspectionError(
      "unavailable",
      "Thinking evidence failed validation",
    );
  }
}
