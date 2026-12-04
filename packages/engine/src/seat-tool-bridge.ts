/**
 * SeatToolBridge — Contestant-Scoped In-Process Agentic Toolset (V2)
 *
 * Exposes four strictly seat-fenced read/simulation tools during bounded intra-turn
 * model execution:
 *   1. `search_memory`: Hybrid RRF lookup over dialogue `selfId` heard (`public` + attended `private` / `whisper`).
 *   2. `lookup_player_dossier`: Public voting record, competition status, shared alliances, and `selfId`'s belief entry.
 *   3. `lookup_round_facts`: Contestant-safe canonical round facts (never other players' sealed format ballots) + attended rooms.
 *   4. `simulate_tally`: Exact pure format/vote calculator across all Influence formats, Classic Council, Empower, and Endgame.
 *
 * Every tool schema uses strict JSON Schema (`additionalProperties: false`, all keys in `required`
 * with nullable optional filters) so OpenAI Responses (`strict: true`), Anthropic, Google Interactions,
 * xAI, Meta-Muse, Katana, and LM Studio all accept the identical tool definitions.
 */

import {
  computeEvenVotesTallies,
  computeMajorityEliminationTallies,
  computeSaveOrEliminateNets,
  computeVoteBombTallies,
  displayNameForFormat,
  resolveEvenVotes,
  resolveMajorityElimination,
  resolveSafetyBounceVote,
  resolveSaveOrEliminate,
  resolveVoteBomb,
  type FormatEliminationResolution,
  type SaveOrEliminateBallot,
  type SealedElimBallot,
} from "./formats";
import type { PhaseContext, TranscriptEntry } from "./game-runner.types";

const seatCanonicalToLocalByTranscript = new WeakMap<
  readonly TranscriptEntry[],
  ReadonlyMap<number, number>
>();

/**
 * Bind canonical-to-actor-local sequence mappings out-of-band on the seat transcript array
 * so `PhaseContext` never carries foreign huddle sequence offsets on its structural fields.
 */
export function attachSeatCanonicalToLocalSequence(
  transcript: readonly TranscriptEntry[],
  canonicalToLocalSequence: ReadonlyMap<number, number>,
): void {
  seatCanonicalToLocalByTranscript.set(transcript, canonicalToLocalSequence);
}

export function getSeatCanonicalToLocalSequence(
  transcript: readonly TranscriptEntry[] | undefined,
): ReadonlyMap<number, number> | undefined {
  return transcript ? seatCanonicalToLocalByTranscript.get(transcript) : undefined;
}
import type { PlayerBeliefLedger } from "./player-belief-ledger";
import {
  buildRevealedRoundFacts,
  replayCanonicalEventsWithRounds,
  type RevealedFormatBallotEntry,
  type RevealedFormatFacts,
  type RevealedPlayerRef,
} from "./revealed-round-facts";
import {
  InMemorySeatMemoryIndex,
  MemoryReceiptPersistenceError,
  type ScoredSeatMemoryCandidate,
  type SeatMemoryDialogueScope,
  type SeatMemorySearchQuery,
} from "./seat-memory-index";
import type { UUID } from "./types";

export interface SeatToolDefinition {
  readonly name:
    | "search_memory"
    | "lookup_player_dossier"
    | "lookup_round_facts"
    | "simulate_tally";
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export type ExternalSeatMemorySearch = (
  actorId: UUID,
  query: SeatMemorySearchQuery,
  signal?: AbortSignal,
) => Promise<readonly ScoredSeatMemoryCandidate[]> | readonly ScoredSeatMemoryCandidate[];

export interface SeatToolBridgeOptions {
  readonly selfId: UUID;
  readonly selfName: string;
  readonly allPlayers: ReadonlyArray<{ id: UUID; name: string }>;
  readonly phaseContext: PhaseContext;
  readonly beliefLedger: PlayerBeliefLedger;
  readonly externalMemorySearch?: ExternalSeatMemorySearch;
  readonly signal?: AbortSignal;
}

export interface SyncSeatToolBridge {
  readonly tools: readonly SeatToolDefinition[];
  execute(toolName: string, rawArgs: unknown): string;
}

export interface SeatToolBridge {
  readonly tools: readonly SeatToolDefinition[];
  execute(toolName: string, rawArgs: unknown): Promise<string> | string;
}

export const SEAT_TOOL_DEFINITIONS: readonly SeatToolDefinition[] = [
  {
    name: "search_memory",
    description:
      "Search public and private conversations YOU personally heard across the game using hybrid semantic + keyword recall. Returns exact quotes with round, phase, room, and speaker. Completed round digests and recent public/room messages are ALREADY in your prompt—never call `search_memory` with an empty `query` and null `speakerName`/`mentionsName`.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Specific keywords, claim, promise, target name, or topic to search in dialogue you heard. May be '' ONLY when `speakerName` or `mentionsName` is non-null.",
        },
        speakerName: {
          type: ["string", "null"],
          description:
            "Optional exact contestant name to filter quotes spoken BY that player, or null for any speaker.",
        },
        mentionsName: {
          type: ["string", "null"],
          description:
            "Optional exact contestant name to filter quotes that mention that player, or null.",
        },
        round: {
          type: ["integer", "null"],
          description: "Optional 1-based round number filter, or null for all rounds.",
        },
        scope: {
          type: ["string", "null"],
          enum: ["all", "public", "private", null],
          description:
            "Optional visibility filter: 'public' for Lobby/Endgame speech, 'private' for Mingle rooms and alliance huddles you attended, or 'all'/null.",
        },
      },
      required: ["query", "speakerName", "mentionsName", "round", "scope"],
      additionalProperties: false,
    },
  },
  {
    name: "lookup_player_dossier",
    description:
      "Look up canonical public facts for one contestant: competition/jury status, public empower votes cast and received across every round, format roles/outcomes, shared official alliances with you, and your current private belief entry.",
    parameters: {
      type: "object",
      properties: {
        playerName: {
          type: "string",
          description: "Exact contestant name from the cast.",
        },
      },
      required: ["playerName"],
      additionalProperties: false,
    },
  },
  {
    name: "lookup_round_facts",
    description:
      "Look up complete contestant-visible canonical facts for a specific round: public empower ledger, chosen format and aggregate tally/pointers/nominees, exit outcome, your own cast ballot, and private rooms you attended.",
    parameters: {
      type: "object",
      properties: {
        round: {
          type: "integer",
          description: "1-based round number to inspect.",
        },
      },
      required: ["round"],
      additionalProperties: false,
    },
  },
  {
    name: "simulate_tally",
    description:
      "Deterministically calculate the exact vote/format outcome for hypothetical ballots under Influence rules (Save-or-Exit nets, The Short List fewest-positive, Highest Count, Even Votes, Restricted History, Two Names, Safety Bounce, Empower, Council, or Endgame/Jury).",
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: [
            "empower",
            "save_or_exit",
            "short_list",
            "highest_count",
            "even_votes",
            "restricted_history",
            "two_names",
            "safety_bounce",
            "council",
            "endgame_exit",
            "jury",
          ],
          description: "Rule system to simulate.",
        },
        ballots: {
          type: "array",
          description: "Hypothetical ballots to score.",
          items: {
            type: "object",
            properties: {
              voterName: {
                type: "string",
                description: "Contestant casting this hypothetical ballot.",
              },
              targetName: {
                type: "string",
                description: "Contestant targeted by this ballot.",
              },
              polarity: {
                type: ["string", "null"],
                enum: ["save", "exit", null],
                description:
                  "Required ('save' or 'exit') when mode is 'save_or_exit'; null for all other modes.",
              },
            },
            required: ["voterName", "targetName", "polarity"],
            additionalProperties: false,
          },
        },
        candidateNames: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "Optional restricted target pool (e.g. Two Names final pair, Safety Bounce vulnerable pool, Council pair, or Jury finalists). Pass null to infer from the live board or all remaining contestants.",
        },
      },
      required: ["mode", "ballots", "candidateNames"],
      additionalProperties: false,
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function isAuthorizedForSeat(
  entry: TranscriptEntry,
  selfId: UUID,
  selfName: string,
): boolean {
  if (entry.scope === "system" || entry.scope === "thinking" || entry.scope === "diary") {
    return false;
  }
  if (entry.scope === "public") return true;
  if (entry.scope === "mingle" || entry.scope === "huddle" || entry.scope === "whisper") {
    return (
      entry.speakerPlayerId === selfId
      || normalizeName(entry.from) === normalizeName(selfName)
      || (Array.isArray(entry.audiencePlayerIds) && entry.audiencePlayerIds.includes(selfId))
      || (Array.isArray(entry.to)
        && entry.to.some((t) => t === selfId || normalizeName(t) === normalizeName(selfName)))
    );
  }
  return false;
}

/**
 * Strip operator-only individual sealed format ballots (`acceptedBallots`) and
 * viewer roll-call (`ballotPresentation`), retaining only `selfId`'s own cast ballot
 * alongside public format aggregates/pointers/nominees.
 */
function sanitizeContestantFormatFacts(
  format: RevealedFormatFacts | null,
  selfId: UUID,
): Record<string, unknown> | null {
  if (!format || format.status === "unavailable") return null;
  const ownBallot: RevealedFormatBallotEntry | undefined = format.acceptedBallots.find(
    (entry) => entry.voter.id === selfId,
  );
  return {
    status: format.status,
    empowered: format.empowered?.name ?? null,
    offeredFormats: format.offeredFormatIds
      ? format.offeredFormatIds.map((id) => ({ id, name: displayNameForFormat(id) }))
      : null,
    selectedFormat: format.selectedFormatId
      ? { id: format.selectedFormatId, name: displayNameForFormat(format.selectedFormatId) }
      : null,
    resolutionKind: format.resolutionKind,
    eliminated: format.eliminated?.name ?? null,
    tied: format.tied.map((p) => p.name),
    tiebreaker: format.tiebreaker?.name ?? null,
    yourOwnCastBallot: ownBallot
      ? {
          target: ownBallot.target.name,
          ...(ownBallot.polarity ? { polarity: ownBallot.polarity } : {}),
        }
      : null,
    ...(format.saveOrEliminate && {
      saveOrEliminate: {
        nets: format.saveOrEliminate.nets.map((c) => ({ player: c.player.name, net: c.votes })),
        savesReceived: format.saveOrEliminate.savesReceived.map((c) => ({
          player: c.player.name,
          saves: c.votes,
        })),
        eliminateReceived: format.saveOrEliminate.eliminateReceived.map((c) => ({
          player: c.player.name,
          eliminateVotes: c.votes,
        })),
      },
    }),
    ...(format.voteBomb && {
      voteBomb: {
        totals: format.voteBomb.totals.map((c) => ({ player: c.player.name, votes: c.votes })),
        zeroVoteSafe: format.voteBomb.zeroSafe.map((p) => p.name),
      },
    }),
    ...(format.majorityElimination && {
      majorityElimination: {
        totals: format.majorityElimination.totals.map((c) => ({
          player: c.player.name,
          votes: c.votes,
        })),
      },
    }),
    ...(format.evenVotes && {
      evenVotes: {
        totals: format.evenVotes.totals.map((c) => ({ player: c.player.name, votes: c.votes })),
        evenEligible: format.evenVotes.eligible.map((p) => p.name),
      },
    }),
    ...(format.restrictedHistory && {
      restrictedHistory: {
        totals: format.restrictedHistory.totals.map((c) => ({
          player: c.player.name,
          votes: c.votes,
        })),
        forfeited: format.restrictedHistory.forfeited.map((p) => p.name),
      },
    }),
    ...(format.safetyBounce && {
      safetyBounce: {
        starter: format.safetyBounce.starter?.name ?? null,
        pointers: format.safetyBounce.pointers.map((ptr) => ({
          actor: ptr.actor.name,
          target: ptr.target.name,
          classification: ptr.classification,
        })),
        safe: format.safetyBounce.safe.map((p) => p.name),
        vulnerable: format.safetyBounce.vulnerable.map((p) => p.name),
        voteTotals: format.safetyBounce.voteTotals.map((c) => ({
          player: c.player.name,
          votes: c.votes,
        })),
      },
    }),
    ...(format.twoNames && {
      twoNames: {
        initialNominees: format.twoNames.initialNominees?.map((p) => p.name) ?? null,
        overrideHolder: format.twoNames.overrideHolder?.name ?? null,
        overrideAction: format.twoNames.overrideAction,
        removedNominee: format.twoNames.removedNominee?.name ?? null,
        replacementNominee: format.twoNames.replacementNominee?.name ?? null,
        finalists: format.twoNames.finalists?.map((p) => p.name) ?? null,
        pleas: format.twoNames.pleas.map((plea) => ({
          speaker: plea.speaker.name,
          text: plea.text,
        })),
        eligibleVoters: format.twoNames.eligibleVoters.map((p) => p.name),
        totals: format.twoNames.totals.map((c) => ({ player: c.player.name, votes: c.votes })),
      },
    }),
  };
}

export function createSeatToolBridge(
  options: SeatToolBridgeOptions & { readonly externalMemorySearch?: undefined },
): SyncSeatToolBridge;
export function createSeatToolBridge(options: SeatToolBridgeOptions): SeatToolBridge;
export function createSeatToolBridge(options: SeatToolBridgeOptions): SeatToolBridge {
  const { selfId, selfName, phaseContext: ctx, beliefLedger } = options;

  // Build canonical roster map (combining allPlayers + alivePlayers + jury so mock contexts work too).
  const rosterById = new Map<UUID, string>();
  for (const p of options.allPlayers) rosterById.set(p.id, p.name);
  for (const p of ctx.alivePlayers) rosterById.set(p.id, p.name);
  for (const j of ctx.jury ?? []) rosterById.set(j.playerId, j.playerName);
  rosterById.set(selfId, selfName);

  const rosterList = Array.from(rosterById.entries()).map(([id, name]) => ({ id, name }));
  const findPlayerByName = (raw: unknown): { id: UUID; name: string } | null => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    const norm = normalizeName(raw);
    return rosterList.find((p) => normalizeName(p.name) === norm) ?? null;
  };
  const nameOf = (id: UUID): string => rosterById.get(id) ?? id;

  const resolvePlayerIdOrKeep = (raw: string): UUID => {
    if (rosterById.has(raw)) return raw;
    return findPlayerByName(raw)?.id ?? raw;
  };

  // Strictly seat-fenced authorized transcript + lazy in-memory hybrid index.
  const authorizedEntries: TranscriptEntry[] = (ctx.seatAuthorizedTranscript ?? [])
    .filter((entry) => isAuthorizedForSeat(entry, selfId, selfName))
    .map((entry, idx) => {
      const speakerId = entry.speakerPlayerId ?? findPlayerByName(entry.from)?.id ?? undefined;
      const normalizedScope: TranscriptEntry["scope"] =
        entry.scope === "whisper" ? "mingle" : entry.scope;
      const audienceIds =
        entry.audiencePlayerIds
        ?? (normalizedScope === "mingle" || normalizedScope === "huddle"
          ? Array.from(
              new Set<UUID>([
                selfId,
                ...(speakerId ? [speakerId] : []),
                ...(entry.to ?? []).map(resolvePlayerIdOrKeep),
              ]),
            )
          : undefined);
      return {
        ...entry,
        scope: normalizedScope,
        entrySequence: entry.entrySequence ?? idx + 1,
        ...(speakerId && { speakerPlayerId: speakerId }),
        ...(audienceIds && { audiencePlayerIds: audienceIds }),
        ...(normalizedScope === "huddle"
          && !entry.dialogueContext?.sessionId
          && audienceIds
          ? {
              dialogueContext: {
                version: 1,
                ...entry.dialogueContext,
                sessionId: `tool-huddle-${entry.round}`,
                sessionAudiencePlayerIds: audienceIds,
              },
            }
          : {}),
      };
    });
  const entryBySequence = new Map<number, TranscriptEntry>();
  for (const entry of authorizedEntries) {
    if (entry.entrySequence !== undefined) {
      entryBySequence.set(entry.entrySequence, entry);
    }
  }

  let memoryIndex: InMemorySeatMemoryIndex | null = null;
  const getMemoryIndex = (): InMemorySeatMemoryIndex => {
    if (!memoryIndex) {
      memoryIndex = new InMemorySeatMemoryIndex();
      memoryIndex.setRoster(rosterList);
      memoryIndex.ingestEntries(authorizedEntries, ctx.seatMemoryEmbeddings);
    }
    return memoryIndex;
  };

  const formatMemoryHits = (hits: readonly ScoredSeatMemoryCandidate[]) => {
    const matches = hits
      .map((hit) => {
        const entry = entryBySequence.get(hit.entrySequence);
        if (
          entry
          && entry.round === hit.round
          && entry.text.trim() === hit.dialogueText.trim()
        ) {
          if (!isAuthorizedForSeat(entry, selfId, selfName)) return null;
          return {
            entrySequence: hit.entrySequence,
            round: entry.round,
            phase: entry.phase,
            scope: entry.scope,
            ...(entry.roomId !== undefined && { roomId: entry.roomId }),
            speaker: nameOf((entry.speakerPlayerId ?? entry.from) as UUID),
            text: entry.text,
            score: Number(hit.rrfScore.toFixed(4)),
          };
        }
        const externallyAuthorized =
          hit.scope === "public"
          || hit.speakerPlayerId === selfId
          || (Array.isArray(hit.audiencePlayerIds) && hit.audiencePlayerIds.includes(selfId));
        if (!externallyAuthorized) return null;
        return {
          entrySequence: hit.entrySequence,
          round: hit.round,
          phase: hit.phase,
          scope: hit.scope,
          speaker: hit.speakerPlayerId ? nameOf(hit.speakerPlayerId) : hit.speakerLabel,
          text: hit.dialogueText,
          score: Number(hit.rrfScore.toFixed(4)),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return {
      ok: true,
      matchCount: matches.length,
      matches,
    };
  };

  const executeSearchMemory = (args: Record<string, unknown>): Promise<unknown> | unknown => {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const rawSpeaker = typeof args.speakerName === "string" ? args.speakerName.trim() : null;
    const speaker = rawSpeaker ? findPlayerByName(rawSpeaker) : null;
    if (rawSpeaker && !speaker) {
      return {
        ok: false,
        error: `Unknown speakerName '${rawSpeaker}'. Valid cast names: ${rosterList.map((p) => p.name).join(", ")}.`,
      };
    }
    const rawMentioned = typeof args.mentionsName === "string" ? args.mentionsName.trim() : null;
    const mentioned = rawMentioned ? findPlayerByName(rawMentioned) : null;
    if (rawMentioned && !mentioned) {
      return {
        ok: false,
        error: `Unknown mentionsName '${rawMentioned}'. Valid cast names: ${rosterList.map((p) => p.name).join(", ")}.`,
      };
    }
    if (!query && !speaker && !mentioned) {
      return {
        ok: false,
        error:
          "Provide a non-empty topic `query`, `speakerName`, or `mentionsName`. Completed round digests and recent public/room messages are already in your prompt.",
      };
    }
    const round =
      typeof args.round === "number" && Number.isInteger(args.round) && args.round >= 1
        ? args.round
        : undefined;
    const rawScope = args.scope;
    const filterScopes: readonly SeatMemoryDialogueScope[] | undefined =
      rawScope === "public"
        ? ["public"]
        : rawScope === "private"
          ? ["mingle", "huddle"]
          : undefined;

    const searchQuery: SeatMemorySearchQuery = {
      actorId: selfId,
      queryText: query || mentioned?.name || speaker?.name || "",
      currentRound: ctx.round,
      ...(speaker && { filterSpeakerPlayerId: speaker.id }),
      ...(mentioned && { filterMentionedPlayerIds: [mentioned.id] }),
      ...(round !== undefined && { filterRound: round }),
      ...(filterScopes && { filterScopes }),
      limit: 8,
    };

    if (!options.externalMemorySearch) {
      return formatMemoryHits(getMemoryIndex().search(searchQuery));
    }

    return Promise.resolve(options.externalMemorySearch(selfId, searchQuery, options.signal))
      .then((externalHits) => {
        // Translate canonical DB `entrySequence` hits into the contiguous actor-local coordinate
        // space (`seatCanonicalToLocalByTranscript`) BEFORE `entryBySequence` lookup and deduplication,
        // preventing collisions with unrelated local entries and never exposing canonical sequence gaps.
        const canonicalToLocal = getSeatCanonicalToLocalSequence(ctx.seatAuthorizedTranscript);
        let nextSyntheticLocalSeq = authorizedEntries.reduce(
          (max, entry) => Math.max(max, entry.entrySequence ?? 0),
          0,
        );
        const localHits = getMemoryIndex().search(searchQuery);
        const mergedBySequence = new Map<number, ScoredSeatMemoryCandidate>();

        for (const hit of externalHits) {
          const externallyAuthorized =
            hit.scope === "public"
            || hit.speakerPlayerId === selfId
            || (Array.isArray(hit.audiencePlayerIds) && hit.audiencePlayerIds.includes(selfId));
          if (!externallyAuthorized) continue;

          let localSeq: number;
          if (canonicalToLocal) {
            const mapped = canonicalToLocal.get(hit.entrySequence);
            localSeq = mapped ?? ++nextSyntheticLocalSeq;
          } else {
            const candidateEntry = entryBySequence.get(hit.entrySequence);
            const collidesWithDifferentEntry =
              candidateEntry !== undefined
              && (candidateEntry.round !== hit.round
                || candidateEntry.text.trim() !== hit.dialogueText.trim());
            localSeq = collidesWithDifferentEntry ? ++nextSyntheticLocalSeq : hit.entrySequence;
          }
          mergedBySequence.set(localSeq, { ...hit, entrySequence: localSeq });
        }

        for (const hit of localHits) {
          const existing = mergedBySequence.get(hit.entrySequence);
          if (!existing || hit.rrfScore > existing.rrfScore) {
            mergedBySequence.set(hit.entrySequence, hit);
          }
        }
        const merged = Array.from(mergedBySequence.values())
          .sort((a, b) => b.rrfScore - a.rrfScore || b.entrySequence - a.entrySequence)
          .slice(0, searchQuery.limit ?? 8);
        return formatMemoryHits(merged);
      })
      .catch((err: unknown) => {
        if (err instanceof MemoryReceiptPersistenceError) throw err;
        return formatMemoryHits(getMemoryIndex().search(searchQuery));
      });
  };

  const executeLookupPlayerDossier = (args: Record<string, unknown>): unknown => {
    const target = findPlayerByName(args.playerName);
    if (!target) {
      return {
        ok: false,
        error: `Unknown playerName '${String(args.playerName)}'. Valid cast names: ${rosterList.map((p) => p.name).join(", ")}.`,
      };
    }

    const aliveEntry = ctx.alivePlayers.find((p) => p.id === target.id);
    const jurorEntry = (ctx.jury ?? []).find((j) => j.playerId === target.id);
    const events = ctx.canonicalEventsSnapshot ?? [];
    let replay: ReturnType<typeof replayCanonicalEventsWithRounds> | null = null;
    if (events.length > 0) {
      try {
        replay = replayCanonicalEventsWithRounds(events);
      } catch {
        replay = null;
      }
    }
    const projectedPlayer = replay?.projection.players[target.id];
    const inCanonicalJury = replay?.projection.jury.some((j) => j.playerId === target.id) ?? false;
    const eliminatedEvent = events.find(
      (ev): ev is Extract<(typeof events)[number], { type: "player.eliminated" }> =>
        ev.type === "player.eliminated" && ev.payload.playerId === target.id,
    );

    const status = aliveEntry
      ? "alive"
      : jurorEntry || inCanonicalJury
        ? "juror"
        : "exited_non_juror";

    const empowerVotesCast: Array<{
      round: number;
      empowered: string;
      revoteEmpowered?: string;
    }> = [];
    const empowerVotesReceived: Array<{
      round: number;
      voters: string[];
      wonEmpowerment: boolean;
    }> = [];
    const publicFormatRoles: Array<{ round: number; role: string }> = [];
    const publicEliminationAndJuryVotes: Array<{
      round: number;
      stage: string;
      votedFor: string;
    }> = [];

    for (const r of replay?.roundNumbers ?? []) {
      if (r < 1) continue;
      const roundEvents = replay!.roundEvents.get(r) ?? [];
      const roundSnapshot = replay!.roundSnapshots.get(r);
      const facts = buildRevealedRoundFacts({
        events,
        round: r,
        latestProjection: replay!.projection,
        ...(roundSnapshot && { roundProjection: roundSnapshot }),
        roundEvents,
      }).roundFacts;
      if (facts.standardVote.status === "available") {
        const cast = facts.standardVote.ledger.find((entry) => entry.voter.id === target.id);
        if (cast) {
          empowerVotesCast.push({
            round: r,
            empowered: cast.empowerTarget.name,
            ...(cast.revoteEmpowerTarget && { revoteEmpowered: cast.revoteEmpowerTarget.name }),
          });
        }
        const votersForTarget = facts.standardVote.ledger
          .filter(
            (entry) =>
              entry.empowerTarget.id === target.id
              || entry.revoteEmpowerTarget?.id === target.id,
          )
          .map((entry) => entry.voter.name);
        const wonEmpower = facts.standardVote.empowered?.id === target.id;
        if (votersForTarget.length > 0 || wonEmpower) {
          empowerVotesReceived.push({
            round: r,
            voters: votersForTarget,
            wonEmpowerment: wonEmpower,
          });
        }
      }

      if (facts.format && facts.format.status !== "unavailable") {
        const f = facts.format;
        if (f.empowered?.id === target.id && f.selectedFormatId) {
          publicFormatRoles.push({
            round: r,
            role: `Empowered chooser — picked ${displayNameForFormat(f.selectedFormatId)}`,
          });
        }
        if (f.twoNames) {
          if (f.twoNames.initialNominees?.some((p) => p.id === target.id)) {
            publicFormatRoles.push({ round: r, role: "Two Names initial nominee" });
          }
          if (f.twoNames.overrideHolder?.id === target.id) {
            publicFormatRoles.push({
              round: r,
              role: `Two Names Override holder (${f.twoNames.overrideAction ?? "pending"})`,
            });
          }
          if (f.twoNames.finalists?.some((p) => p.id === target.id)) {
            publicFormatRoles.push({ round: r, role: "Two Names final nominee" });
          }
        }
        if (f.safetyBounce) {
          for (const ptr of f.safetyBounce.pointers) {
            if (ptr.actor.id === target.id) {
              publicFormatRoles.push({
                round: r,
                role: `Safety Bounce pointer -> ${ptr.target.name} (${ptr.classification})`,
              });
            }
          }
        }
        if (f.eliminated?.id === target.id) {
          publicFormatRoles.push({ round: r, role: "Exited in format resolution" });
        }
      }

      if (facts.council?.status === "available") {
        const councilCast = facts.council.ledger.find((v) => v.voter.id === target.id);
        if (councilCast) {
          publicEliminationAndJuryVotes.push({
            round: r,
            stage: "council",
            votedFor: councilCast.target.name,
          });
        }
      }

      if (facts.endgame && facts.endgame.status !== "unavailable") {
        for (const ev of facts.endgame.eliminationVotes) {
          if (ev.voter.id === target.id) {
            publicEliminationAndJuryVotes.push({
              round: r,
              stage: facts.endgame.stage ?? "endgame",
              votedFor: ev.target.name,
            });
          }
        }
        for (const jv of facts.endgame.juryVotes) {
          if (jv.voter.id === target.id) {
            publicEliminationAndJuryVotes.push({
              round: r,
              stage: "jury_winner_vote",
              votedFor: jv.target.name,
            });
          }
        }
      }
    }

    const sharedAlliances = (ctx.allianceContext?.activeAlliances ?? [])
      .filter((a) => a.memberNames.some((n) => normalizeName(n) === normalizeName(target.name)))
      .map((a) => ({
        name: a.name,
        status: a.status,
        members: a.memberNames,
        purpose: a.purpose,
      }));

    const yourBelief =
      beliefLedger.entries.find((entry) => entry.targetPlayerId === target.id) ?? null;

    return {
      ok: true,
      player: {
        id: target.id,
        name: target.name,
        status,
        shielded: Boolean(aliveEntry?.shielded ?? projectedPlayer?.shielded),
        ...(eliminatedEvent && {
          eliminatedInRound: eliminatedEvent.payload.eliminatedRound,
        }),
      },
      empowerVotesCast,
      empowerVotesReceived,
      publicFormatRoles,
      publicEliminationAndJuryVotes,
      sharedActiveAlliancesWithYou: sharedAlliances,
      yourCurrentBelief: yourBelief
        ? {
            stance: yourBelief.stance,
            trust: yourBelief.trust,
            commitment: yourBelief.commitment,
            threatRead: yourBelief.threatRead,
            updatedRound: yourBelief.updatedRound,
          }
        : null,
    };
  };

  const executeLookupRoundFacts = (args: Record<string, unknown>): unknown => {
    const round = typeof args.round === "number" && Number.isInteger(args.round) ? args.round : -1;
    if (round < 1 || round > ctx.round) {
      return {
        ok: false,
        error: `Round must be an integer between 1 and ${ctx.round}.`,
      };
    }

    const events = ctx.canonicalEventsSnapshot ?? [];
    const factsRead = buildRevealedRoundFacts({ events, round });
    const facts = factsRead.roundFacts;

    // Seat-fenced private rooms attended in this round.
    const attendedMap = new Map<string, { scope: string; roomId?: number; participants: Set<string>; messageCount: number }>();
    for (const entry of authorizedEntries) {
      if (entry.round !== round) continue;
      if (entry.scope !== "mingle" && entry.scope !== "huddle" && entry.scope !== "whisper") continue;
      const key = entry.roomId !== undefined ? `room-${entry.roomId}` : `${entry.phase}-${entry.scope}`;
      let rec = attendedMap.get(key);
      if (!rec) {
        rec = {
          scope: entry.scope,
          ...(entry.roomId !== undefined && { roomId: entry.roomId }),
          participants: new Set<string>(),
          messageCount: 0,
        };
        attendedMap.set(key, rec);
      }
      rec.messageCount += 1;
      rec.participants.add(nameOf((entry.speakerPlayerId ?? entry.from) as UUID));
      for (const recipientId of entry.audiencePlayerIds ?? entry.to ?? []) {
        rec.participants.add(nameOf(resolvePlayerIdOrKeep(recipientId)));
      }
    }

    return {
      ok: true,
      round,
      standardVote:
        facts.standardVote.status === "available"
          ? {
              empowered: facts.standardVote.empowered?.name ?? null,
              method: facts.standardVote.method,
              tied: facts.standardVote.tied.map((p: RevealedPlayerRef) => p.name),
              empowerTally: facts.standardVote.empowerTally.map((c) => ({
                player: c.player.name,
                votes: c.votes,
              })),
              namedBallots: facts.standardVote.ledger.map((entry) => ({
                voter: entry.voter.name,
                empowered: entry.empowerTarget.name,
                ...(entry.revoteEmpowerTarget && {
                  revoteEmpowered: entry.revoteEmpowerTarget.name,
                }),
              })),
            }
          : { status: facts.standardVote.status },
      format: sanitizeContestantFormatFacts(facts.format, selfId),
      ...(facts.power && facts.power.status !== "unavailable" && {
        classicPower: {
          status: facts.power.status,
          action: facts.power.action
            ? {
                action: facts.power.action.action,
                target: facts.power.action.target?.name ?? null,
              }
            : null,
          shieldGranted: facts.power.shieldGranted?.name ?? null,
          autoEliminated: facts.power.autoEliminated?.name ?? null,
          finalCouncilCandidates: facts.power.finalCouncilCandidates.map((p) => p.name),
        },
      }),
      ...(facts.council && facts.council.status !== "unavailable" && {
        classicCouncil: {
          status: facts.council.status,
          candidates: facts.council.candidates.map((p) => p.name),
          eliminated: facts.council.eliminated?.name ?? null,
          method: facts.council.method,
          votes: facts.council.ledger.map((v) => ({
            voter: v.voter.name,
            target: v.target.name,
          })),
        },
      }),
      ...(facts.endgame && facts.endgame.status !== "unavailable" && {
        endgame: {
          stage: facts.endgame.stage,
          eliminationVotes: facts.endgame.eliminationVotes.map((v) => ({
            voter: v.voter.name,
            target: v.target.name,
          })),
          eliminated: facts.endgame.eliminated?.name ?? null,
          juryVotes: facts.endgame.juryVotes.map((v) => ({
            voter: v.voter.name,
            target: v.target.name,
          })),
          juryWinner: facts.endgame.juryWinner?.name ?? null,
        },
      }),
      eliminated: facts.players.eliminated.map((p) => p.name),
      yourAttendedPrivateRooms: Array.from(attendedMap.values()).map((room) => ({
        ...(room.roomId !== undefined && { roomId: room.roomId }),
        scope: room.scope,
        participants: Array.from(room.participants).sort(),
        messageCount: room.messageCount,
      })),
    };
  };

  const formatResolutionSummary = (res: FormatEliminationResolution) => ({
    outcome: res.eliminatedId !== null ? "clear" : "tie",
    projectedEliminated: res.eliminatedId ? nameOf(res.eliminatedId) : null,
    tiedPlayers: res.tiedSet.map(nameOf),
    ...("reason" in res && res.reason ? { reason: res.reason } : {}),
  });

  const executeSimulateTally = (args: Record<string, unknown>): unknown => {
    const rawMode = typeof args.mode === "string" ? args.mode : "";
    const mode =
      rawMode === "save_or_exit"
        ? "save_or_eliminate"
        : rawMode === "short_list"
          ? "vote_bomb"
          : rawMode === "highest_count"
            ? "majority_elimination"
            : rawMode;
    const rawBallots = Array.isArray(args.ballots) ? args.ballots : [];
    const aliveIds = ctx.alivePlayers.map((p) => p.id);
    const aliveSet = new Set(aliveIds);
    const empoweredName = ctx.empoweredId ? nameOf(ctx.empoweredId) : ctx.formatPressure?.empoweredName ?? null;

    const warnings: string[] = [];
    const resolvedBallots: Array<{
      voterId: UUID;
      voterName: string;
      targetId: UUID;
      targetName: string;
      polarity: "save" | "eliminate" | null;
    }> = [];

    const seenVoters = new Set<UUID>();
    for (const raw of rawBallots) {
      if (!isRecord(raw)) continue;
      const voter = findPlayerByName(raw.voterName);
      const target = findPlayerByName(raw.targetName);
      if (!voter) {
        warnings.push(`Unknown voter '${String(raw.voterName)}' ignored.`);
        continue;
      }
      if (!target) {
        warnings.push(`Unknown target '${String(raw.targetName)}' ignored.`);
        continue;
      }
      if (seenVoters.has(voter.id)) {
        warnings.push(`Duplicate ballot from ${voter.name} ignored (kept first).`);
        continue;
      }
      seenVoters.add(voter.id);
      const polarity =
        raw.polarity === "save"
          ? "save"
          : raw.polarity === "eliminate" || raw.polarity === "exit"
            ? "eliminate"
            : null;
      resolvedBallots.push({
        voterId: voter.id,
        voterName: voter.name,
        targetId: target.id,
        targetName: target.name,
        polarity,
      });
    }

    const allowedCandidateSet =
      mode === "jury" && ctx.finalists && ctx.finalists.length > 0
        ? new Set(ctx.finalists)
        : aliveSet;

    const resolveCandidatePool = (fallbackIds: readonly UUID[]): UUID[] => {
      const validFallback = fallbackIds.filter((id) => allowedCandidateSet.has(id));
      if (!Array.isArray(args.candidateNames) || args.candidateNames.length === 0) {
        return validFallback;
      }
      const ids: UUID[] = [];
      for (const cname of args.candidateNames) {
        const found = findPlayerByName(cname);
        if (!found) {
          warnings.push(`Unknown candidate '${String(cname)}' ignored.`);
          continue;
        }
        if (!allowedCandidateSet.has(found.id)) {
          warnings.push(
            mode === "jury"
              ? `Candidate ${found.name} is not a finalist; ignored.`
              : `Candidate ${found.name} is not a remaining contestant; ignored.`,
          );
          continue;
        }
        if (!ids.includes(found.id)) ids.push(found.id);
      }
      return ids.length > 0 ? ids : validFallback;
    };

    const missingLivingVoters = aliveIds
      .filter((id) => !seenVoters.has(id))
      .map(nameOf);

    switch (mode) {
      case "save_or_eliminate": {
        const ballots: SaveOrEliminateBallot[] = [];
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId) || !aliveSet.has(b.targetId)) {
            warnings.push(`Ballot ${b.voterName}->${b.targetName} uses a non-living player.`);
            continue;
          }
          if (b.voterId === b.targetId) {
            warnings.push(`Self-ballot by ${b.voterName} is illegal in Save-or-Exit and ignored.`);
            continue;
          }
          const pol = b.polarity ?? "eliminate";
          if (b.polarity === null) {
            warnings.push(`Ballot by ${b.voterName} omitted polarity; defaulted to 'eliminate'.`);
          }
          ballots.push({ voterId: b.voterId, targetId: b.targetId, polarity: pol });
        }
        const nets = computeSaveOrEliminateNets(aliveIds, ballots);
        const resolution = resolveSaveOrEliminate(aliveIds, ballots);
        return {
          ok: true,
          mode,
          ruleSummary: "Net = saves received minus eliminate votes received. Lowest net exits; Empowered breaks a tie.",
          scores: aliveIds.map((id) => ({
            player: nameOf(id),
            net: nets.nets[id] ?? 0,
            saves: nets.savesReceived[id] ?? 0,
            eliminates: nets.eliminateReceived[id] ?? 0,
          })),
          ...formatResolutionSummary(resolution),
          tiebreakerHolder: empoweredName,
          missingLivingVoters,
          warnings,
        };
      }

      case "vote_bomb": {
        const ballots: SealedElimBallot[] = [];
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId) || !aliveSet.has(b.targetId)) {
            warnings.push(`Ballot ${b.voterName}->${b.targetName} uses a non-living player.`);
            continue;
          }
          if (b.voterId === b.targetId) {
            warnings.push(`Self-ballot by ${b.voterName} is illegal in The Short List and ignored.`);
            continue;
          }
          ballots.push({ voterId: b.voterId, targetId: b.targetId });
        }
        const tallies = computeVoteBombTallies(aliveIds, ballots);
        const resolution = resolveVoteBomb(aliveIds, ballots);
        return {
          ok: true,
          mode,
          ruleSummary: "Zero votes = SAFE. Among players with >= 1 vote, FEWEST positive votes exits; Empowered breaks a tie.",
          totals: aliveIds.map((id) => ({
            player: nameOf(id),
            votes: tallies.totals[id] ?? 0,
            zeroSafe: tallies.zeroSafeIds.includes(id),
          })),
          ...formatResolutionSummary(resolution),
          tiebreakerHolder: empoweredName,
          missingLivingVoters,
          warnings,
        };
      }

      case "majority_elimination":
      case "restricted_history": {
        const ballots: SealedElimBallot[] = [];
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId) || !aliveSet.has(b.targetId)) {
            warnings.push(`Ballot ${b.voterName}->${b.targetName} uses a non-living player.`);
            continue;
          }
          if (b.voterId === b.targetId) {
            warnings.push(`Self-ballot by ${b.voterName} is illegal and ignored.`);
            continue;
          }
          if (
            mode === "restricted_history"
            && b.voterId === selfId
            && ctx.restrictedHistoryLegality
            && !ctx.restrictedHistoryLegality.legalTargetNames.some(
              (n) => normalizeName(n) === normalizeName(b.targetName),
            )
          ) {
            warnings.push(
              `ILLEGAL for YOU in Restricted History: ${b.targetName} is unavailable on your personal legal ledger (${ctx.restrictedHistoryLegality.legalTargetNames.join(", ") || "forfeit"}).`,
            );
            continue;
          }
          ballots.push({ voterId: b.voterId, targetId: b.targetId });
        }
        const score = computeMajorityEliminationTallies(aliveIds, ballots);
        const resolution = resolveMajorityElimination(aliveIds, ballots);
        return {
          ok: true,
          mode,
          ruleSummary: "Highest vote total exits; Empowered breaks a top tie.",
          totals: aliveIds.map((id) => ({ player: nameOf(id), votes: score.totals[id] ?? 0 })),
          ...formatResolutionSummary(resolution),
          tiebreakerHolder: empoweredName,
          missingLivingVoters,
          warnings,
        };
      }

      case "even_votes": {
        const ballots: SealedElimBallot[] = [];
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId) || !aliveSet.has(b.targetId)) {
            warnings.push(`Ballot ${b.voterName}->${b.targetName} uses a non-living player.`);
            continue;
          }
          if (b.voterId === b.targetId) {
            warnings.push(`Self-ballot by ${b.voterName} is illegal in Even Votes and ignored.`);
            continue;
          }
          ballots.push({ voterId: b.voterId, targetId: b.targetId });
        }
        const score = computeEvenVotesTallies(aliveIds, ballots);
        const resolution = resolveEvenVotes(aliveIds, ballots);
        return {
          ok: true,
          mode,
          ruleSummary: "Only EVEN vote totals (0, 2, 4, ...) qualify for danger (unless all living totals are odd). Highest qualifying even total exits; Empowered breaks a tie.",
          totals: aliveIds.map((id) => ({
            player: nameOf(id),
            votes: score.totals[id] ?? 0,
            qualifiesEvenDanger: score.eligibleIds.includes(id),
          })),
          ...formatResolutionSummary(resolution),
          tiebreakerHolder: empoweredName,
          missingLivingVoters,
          warnings,
        };
      }

      case "two_names": {
        const defaultPair = ctx.twoNamesBoard?.currentNomineeIds ?? [];
        const pairIds = resolveCandidatePool(defaultPair);
        if (pairIds.length !== 2) {
          return {
            ok: false,
            error: "Two Names simulation requires exactly 2 candidateNames (or an active Two Names nominee pair on the board).",
          };
        }
        const [firstId, secondId] = [pairIds[0]!, pairIds[1]!];
        const empoweredId = ctx.twoNamesBoard?.empoweredId ?? ctx.empoweredId ?? null;
        const totals: Record<UUID, number> = { [firstId]: 0, [secondId]: 0 };
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId)) {
            warnings.push(`Exited player ${b.voterName} cannot cast a Two Names ballot; ignored.`);
            continue;
          }
          if (b.voterId === firstId || b.voterId === secondId) {
            warnings.push(`Nominee ${b.voterName} does not cast an ordinary Two Names ballot; ignored.`);
            continue;
          }
          if (empoweredId && b.voterId === empoweredId) {
            warnings.push(`Empowered ${b.voterName} breaks ties only and does not cast an ordinary Two Names ballot; ignored.`);
            continue;
          }
          if (b.targetId !== firstId && b.targetId !== secondId) {
            warnings.push(`Ballot ${b.voterName}->${b.targetName} targets a non-nominee; ignored.`);
            continue;
          }
          totals[b.targetId] = (totals[b.targetId] ?? 0) + 1;
        }
        const firstVotes = totals[firstId] ?? 0;
        const secondVotes = totals[secondId] ?? 0;
        const tied = firstVotes === secondVotes;
        const projectedEliminated = tied
          ? null
          : nameOf(firstVotes > secondVotes ? firstId : secondId);
        return {
          ok: true,
          mode,
          nominees: [nameOf(firstId), nameOf(secondId)],
          totals: [
            { player: nameOf(firstId), votes: firstVotes },
            { player: nameOf(secondId), votes: secondVotes },
          ],
          outcome: tied ? "tie" : "clear",
          projectedEliminated,
          tiedPlayers: tied ? [nameOf(firstId), nameOf(secondId)] : [projectedEliminated!],
          tiebreakerHolder: empoweredId ? nameOf(empoweredId) : empoweredName,
          warnings,
        };
      }

      case "safety_bounce": {
        const defaultVuln = ctx.formatPressure?.bounceBoard?.vulnerable ?? [];
        const vulnerableIds = resolveCandidatePool(defaultVuln);
        if (vulnerableIds.length === 0) {
          return {
            ok: false,
            error: "Safety Bounce simulation requires non-empty candidateNames for the vulnerable pool.",
          };
        }
        const voteTotals: Record<UUID, number> = {};
        for (const id of vulnerableIds) voteTotals[id] = 0;
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId)) {
            warnings.push(`Voter ${b.voterName} is not a remaining contestant; ignored.`);
            continue;
          }
          if (!vulnerableIds.includes(b.targetId)) {
            warnings.push(`Target ${b.targetName} is not in the vulnerable pool; ignored.`);
            continue;
          }
          voteTotals[b.targetId] = (voteTotals[b.targetId] ?? 0) + 1;
        }
        const resolution = resolveSafetyBounceVote(vulnerableIds, voteTotals);
        return {
          ok: true,
          mode,
          vulnerablePool: vulnerableIds.map(nameOf),
          totals: vulnerableIds.map((id) => ({ player: nameOf(id), votes: voteTotals[id] ?? 0 })),
          ...formatResolutionSummary(resolution),
          tiebreakerHolder: empoweredName,
          missingLivingVoters,
          warnings,
        };
      }

      case "empower": {
        const totals = new Map<UUID, number>();
        for (const id of aliveIds) totals.set(id, 0);
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId) || !aliveSet.has(b.targetId)) {
            warnings.push(`Empower ballot ${b.voterName}->${b.targetName} uses a non-living player; ignored.`);
            continue;
          }
          if (b.voterId === b.targetId) {
            warnings.push(`Self-empower by ${b.voterName} is ILLEGAL and ignored.`);
            continue;
          }
          totals.set(b.targetId, (totals.get(b.targetId) ?? 0) + 1);
        }
        const maxVotes = Math.max(...Array.from(totals.values()), 0);
        const leaders = aliveIds.filter((id) => (totals.get(id) ?? 0) === maxVotes && maxVotes > 0);
        return {
          ok: true,
          mode,
          totals: aliveIds.map((id) => ({ player: nameOf(id), votes: totals.get(id) ?? 0 })),
          outcome: leaders.length === 1 ? "clear" : "tie_revote",
          projectedEmpowered: leaders.length === 1 ? nameOf(leaders[0]!) : null,
          tiedLeaders: leaders.map(nameOf),
          missingLivingVoters,
          warnings,
        };
      }

      case "council": {
        const poolIds = resolveCandidatePool(ctx.councilCandidates ?? aliveIds);
        const totals = new Map<UUID, number>();
        for (const id of poolIds) totals.set(id, 0);
        let empoweredTiebreakTarget: UUID | null = null;
        for (const b of resolvedBallots) {
          if (!aliveSet.has(b.voterId)) {
            warnings.push(`Exited player ${b.voterName} cannot cast a Council vote; ignored.`);
            continue;
          }
          if (poolIds.includes(b.voterId)) {
            warnings.push(`Council candidate ${b.voterName} does not cast a normal Council vote; ignored.`);
            continue;
          }
          if (ctx.empoweredId && b.voterId === ctx.empoweredId) {
            if (!poolIds.includes(b.targetId)) {
              warnings.push(`Target ${b.targetName} is outside the eligible pool (${poolIds.map(nameOf).join(", ")}); ignored.`);
            } else {
              empoweredTiebreakTarget = b.targetId;
              warnings.push(`Empowered player ${b.voterName} does not cast an ordinary Council vote; held for tiebreak only.`);
            }
            continue;
          }
          if (!poolIds.includes(b.targetId)) {
            warnings.push(`Target ${b.targetName} is outside the eligible pool (${poolIds.map(nameOf).join(", ")}); ignored.`);
            continue;
          }
          totals.set(b.targetId, (totals.get(b.targetId) ?? 0) + 1);
        }
        const maxVotes = Math.max(...Array.from(totals.values()), 0);
        const top = poolIds.filter((id) => (totals.get(id) ?? 0) === maxVotes);
        if (top.length > 1 && empoweredTiebreakTarget && top.includes(empoweredTiebreakTarget)) {
          return {
            ok: true,
            mode,
            eligibleTargets: poolIds.map(nameOf),
            totals: poolIds.map((id) => ({ player: nameOf(id), votes: totals.get(id) ?? 0 })),
            outcome: "tie_broken_by_empowered",
            projectedSelected: nameOf(empoweredTiebreakTarget),
            tiedTargets: top.map(nameOf),
            ...(ctx.empoweredId && { tiebreaker: nameOf(ctx.empoweredId) }),
            warnings,
          };
        }
        return {
          ok: true,
          mode,
          eligibleTargets: poolIds.map(nameOf),
          totals: poolIds.map((id) => ({ player: nameOf(id), votes: totals.get(id) ?? 0 })),
          outcome: top.length === 1 ? "clear" : "tie",
          projectedSelected: top.length === 1 ? nameOf(top[0]!) : null,
          tiedTargets: top.map(nameOf),
          ...(ctx.empoweredId && { tiebreaker: nameOf(ctx.empoweredId) }),
          warnings,
        };
      }

      case "endgame_exit":
      case "jury": {
        const fallbackPool = mode === "jury" ? ctx.finalists ?? aliveIds : aliveIds;
        const poolIds = resolveCandidatePool(fallbackPool);
        const eligibleJurorIds =
          mode === "jury" ? new Set((ctx.jury ?? []).map((juror) => juror.playerId)) : null;
        const totals = new Map<UUID, number>();
        for (const id of poolIds) totals.set(id, 0);
        for (const b of resolvedBallots) {
          if (mode === "jury") {
            if (poolIds.includes(b.voterId)) {
              warnings.push(`Finalist ${b.voterName} cannot cast a jury ballot; ignored.`);
              continue;
            }
            if (!eligibleJurorIds?.has(b.voterId)) {
              const juryList =
                eligibleJurorIds && eligibleJurorIds.size > 0
                  ? Array.from(eligibleJurorIds, nameOf).join(", ")
                  : "none seated";
              warnings.push(
                `Voter ${b.voterName} is not an active juror (${juryList}); ignored.`,
              );
              continue;
            }
          } else {
            if (!aliveSet.has(b.voterId)) {
              warnings.push(
                `Exited player ${b.voterName} cannot cast an endgame exit ballot; ignored.`,
              );
              continue;
            }
            if (b.voterId === b.targetId) {
              warnings.push(`Self-vote by ${b.voterName} ignored.`);
              continue;
            }
          }
          if (!poolIds.includes(b.targetId)) {
            warnings.push(`Target ${b.targetName} is outside the eligible pool (${poolIds.map(nameOf).join(", ")}); ignored.`);
            continue;
          }
          totals.set(b.targetId, (totals.get(b.targetId) ?? 0) + 1);
        }
        const maxVotes = Math.max(...Array.from(totals.values()), 0);
        const top = poolIds.filter((id) => (totals.get(id) ?? 0) === maxVotes);
        return {
          ok: true,
          mode,
          eligibleTargets: poolIds.map(nameOf),
          ...(eligibleJurorIds && { eligibleVoters: Array.from(eligibleJurorIds, nameOf) }),
          totals: poolIds.map((id) => ({ player: nameOf(id), votes: totals.get(id) ?? 0 })),
          outcome: top.length === 1 ? "clear" : "tie",
          projectedSelected: top.length === 1 ? nameOf(top[0]!) : null,
          tiedTargets: top.map(nameOf),
          warnings,
        };
      }

      default:
        return {
          ok: false,
          error: `Unsupported simulation mode '${mode}'.`,
        };
    }
  };

  return {
    tools: SEAT_TOOL_DEFINITIONS,
    execute(toolName: string, rawArgs: unknown): Promise<string> | string {
      let parsed: Record<string, unknown> = {};
      if (typeof rawArgs === "string") {
        try {
          const decoded = JSON.parse(rawArgs) as unknown;
          if (isRecord(decoded)) parsed = decoded;
        } catch (err) {
          return JSON.stringify({
            ok: false,
            error: `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else if (isRecord(rawArgs)) {
        parsed = rawArgs;
      }

      switch (toolName) {
        case "search_memory": {
          const out = executeSearchMemory(parsed);
          if (out && typeof (out as Promise<unknown>).then === "function") {
            return (out as Promise<unknown>).then((resolved) => JSON.stringify(resolved));
          }
          return JSON.stringify(out);
        }
        case "lookup_player_dossier":
          return JSON.stringify(executeLookupPlayerDossier(parsed));
        case "lookup_round_facts":
          return JSON.stringify(executeLookupRoundFacts(parsed));
        case "simulate_tally":
          return JSON.stringify(executeSimulateTally(parsed));
        default:
          return JSON.stringify({
            ok: false,
            error: `Unknown seat tool '${toolName}'.`,
          });
      }
    },
  };
}
