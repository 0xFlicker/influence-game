/**
 * In-Process Seat Tool Bridge for Werewolf V2 Contestant Turns.
 *
 * Exposes 4 strict, observation-fenced tools:
 * - `search_memory`: Hybrid semantic + BM25 + speaker/mention/day search over seat-visible speech
 * - `lookup_player_dossier`: Full public voting record, survival/alignment status, role-private facts, and belief entry
 * - `lookup_day_facts`: Canonical Dawn casualties, sequential Day ballot roll-call, and role-authorized Night facts
 * - `simulate_vote_majority`: Exact sequential majority (`floor(living / 2) + 1`) + wolf-parity calculator
 *
 * PRIVACY INVARIANT: Operates strictly on `WerewolfObservation` + seat-fenced `externalSearch`.
 * Never receives `WerewolfState`, other players' roles, foreign investigations, or discussion passes.
 */

import {
  MemoryReceiptPersistenceError,
  rankSeatMemoryCandidates,
  tokenizeMemoryLexemes,
  type ScoredSeatMemoryCandidate,
  type SeatMemorySearchQuery,
} from "../seat-memory-index";
import type { ModelToolDefinition } from "../model-invocation";
import type { WerewolfBeliefLedger } from "./belief-ledger";
import { buildObservationSeatMemoryRecords } from "./day-digests";
import type { WerewolfObservation } from "./observation";

export type ExternalWerewolfMemorySearchFn = (
  query: SeatMemorySearchQuery,
) => Promise<readonly ScoredSeatMemoryCandidate[]>;

export interface CreateWerewolfSeatToolBridgeOptions {
  readonly observation: WerewolfObservation;
  readonly beliefLedger: WerewolfBeliefLedger;
  readonly externalSearch?: ExternalWerewolfMemorySearchFn;
}

export interface WerewolfSeatToolBridge {
  readonly tools: readonly ModelToolDefinition[];
  execute(toolName: string, rawArguments: string): Promise<string>;
}

export const WEREWOLF_SEAT_TOOL_DEFINITIONS: readonly ModelToolDefinition[] = [
  {
    name: "search_memory",
    description:
      "Search earlier spoken statements visible to you (public introductions, daytime conversations, ballot speeches, and—if you are a werewolf—your own pack conversations) by specific topic, speaker, or mentioned player. Yesterday's public discussion and all prior ballot rationales are ALREADY in your prompt—never call `search_memory` with an empty `query` and null `speakerName`/`mentionsName`.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query", "speakerName", "mentionsName", "day", "scope"],
      properties: {
        query: {
          type: "string",
          description:
            "Specific keywords, claim, or topic to search for (e.g. 'seer check innocent', 'retaliatory switch'). May be '' ONLY when `speakerName` or `mentionsName` is non-null.",
        },
        speakerName: {
          type: ["string", "null"],
          description: "Optional exact character name of the speaker, or null for any speaker.",
        },
        mentionsName: {
          type: ["string", "null"],
          description: "Optional exact character name mentioned in the statement, or null.",
        },
        day: {
          type: ["integer", "null"],
          description: "Optional day number (0 for introductions, 1+ for game days), or null for all days.",
        },
        scope: {
          type: "string",
          enum: ["all", "public", "pack"],
          description: "Filter by public village speech, private wolf pack speech, or all visible speech.",
        },
      },
    },
  },
  {
    name: "lookup_player_dossier",
    description:
      "Look up a contestant's complete public voting record (who they voted to eliminate each day and who voted against them), alive/confirmed-alignment status, your verified private role knowledge about them, and your current belief entry.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["playerName"],
      properties: {
        playerName: {
          type: "string",
          description: "Exact character name of the contestant.",
        },
      },
    },
  },
  {
    name: "lookup_day_facts",
    description:
      "Look up the exact canonical facts for a given day (0..currentDay): overnight casualties, full public ballot roll-call and vote totals, elimination outcome, and your own verified Night role facts.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["day"],
      properties: {
        day: {
          type: "integer",
          description: "Day number to inspect (0 for introductions, 1..currentDay for game days).",
        },
      },
    },
  },
  {
    name: "simulate_vote_majority",
    description:
      "Simulate today's public elimination ballot math. Starts from any already-cast public ballots today (which are locked), applies hypothetical votes for remaining living voters, and computes exact vote totals, majority threshold (`floor(living/2)+1`), elimination result, and surviving wolf parity risk.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["hypotheticalVotes"],
      properties: {
        hypotheticalVotes: {
          type: "array",
          description: "Hypothetical ballots for living voters who have not yet voted today (`targetName: null` for abstain).",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["voterName", "targetName"],
            properties: {
              voterName: {
                type: "string",
                description: "Exact character name of the living voter.",
              },
              targetName: {
                type: ["string", "null"],
                description: "Exact character name of the elimination target, or null to abstain.",
              },
            },
          },
        },
      },
    },
  },
];

function resolvePlayerByName(
  observation: WerewolfObservation,
  name: string | null | undefined,
): WerewolfObservation["board"]["players"][number] | undefined {
  if (typeof name !== "string") return undefined;
  const needle = name.trim().toLowerCase();
  if (!needle) return undefined;
  return observation.board.players.find((p) => p.name.trim().toLowerCase() === needle);
}

function startingWolfCount(observation: WerewolfObservation): number {
  if (observation.board.setup?.wolves) return observation.board.setup.wolves;
  return observation.board.preset === "two_wolves" ? 2 : 1;
}

export function createWerewolfSeatToolBridge(
  options: CreateWerewolfSeatToolBridgeOptions,
): WerewolfSeatToolBridge {
  const { observation, beliefLedger, externalSearch } = options;
  const nameById = new Map(observation.board.players.map((p) => [p.id, p.name] as const));
  const labelFor = (id: string | null | undefined) => (id ? (nameById.get(id) ?? id) : null);

  async function executeSearchMemory(args: Record<string, unknown>): Promise<string> {
    const queryText = typeof args.query === "string" ? args.query.trim().slice(0, 300) : "";
    const rawSpeakerName = typeof args.speakerName === "string" ? args.speakerName.trim() : "";
    const rawMentionsName = typeof args.mentionsName === "string" ? args.mentionsName.trim() : "";
    const speaker = rawSpeakerName ? resolvePlayerByName(observation, rawSpeakerName) : undefined;
    if (rawSpeakerName && !speaker) {
      return JSON.stringify({
        ok: false,
        error: `Unknown speakerName "${rawSpeakerName}". Legal names: ${observation.board.players.map((p) => p.name).join(", ")}.`,
      });
    }
    const mentioned = rawMentionsName ? resolvePlayerByName(observation, rawMentionsName) : undefined;
    if (rawMentionsName && !mentioned) {
      return JSON.stringify({
        ok: false,
        error: `Unknown mentionsName "${rawMentionsName}". Legal names: ${observation.board.players.map((p) => p.name).join(", ")}.`,
      });
    }
    if (!queryText && !speaker && !mentioned) {
      return JSON.stringify({
        ok: false,
        error:
          "Provide a non-empty topic `query`, `speakerName`, or `mentionsName`. Completed day digests, ballot rationales, and yesterday's public discussion are already in your prompt.",
      });
    }
    const day = typeof args.day === "number" && Number.isInteger(args.day) && args.day >= 0 ? args.day : undefined;
    const rawScope = args.scope === "public" || args.scope === "pack" ? args.scope : "all";

    if (rawScope === "pack" && observation.self.role !== "werewolf") {
      return JSON.stringify({
        ok: true,
        matchCount: 0,
        matches: [],
        note: "Pack conversations are private to werewolves.",
      });
    }

    const filterScopes: ReadonlyArray<"public" | "huddle"> | undefined =
      rawScope === "public"
        ? ["public"]
        : rawScope === "pack"
          ? ["huddle"]
          : observation.self.role === "werewolf"
            ? ["public", "huddle"]
            : ["public"];

    const searchQuery: SeatMemorySearchQuery = {
      actorId: observation.self.id,
      queryText,
      ...(day !== undefined && { filterRound: day }),
      ...(filterScopes && { filterScopes }),
      ...(speaker && { filterSpeakerPlayerId: speaker.id }),
      ...(mentioned && { filterMentionedPlayerIds: [mentioned.id] }),
      entityNameTerms: observation.board.players.flatMap((p) => tokenizeMemoryLexemes(p.name)),
      limit: 8,
    };

    let candidates: readonly ScoredSeatMemoryCandidate[] = [];
    if (externalSearch) {
      try {
        candidates = await externalSearch(searchQuery);
      } catch (err) {
        if (err instanceof MemoryReceiptPersistenceError) throw err;
        candidates = [];
      }
    }
    if (candidates.length === 0) {
      const localRecords = buildObservationSeatMemoryRecords(observation).filter((rec) => {
        if (day !== undefined && rec.round !== day) return false;
        if (filterScopes && !filterScopes.includes(rec.scope as "public" | "huddle")) return false;
        if (speaker && rec.speakerPlayerId !== speaker.id) return false;
        if (mentioned && !rec.mentionedPlayerIds.includes(mentioned.id)) return false;
        return true;
      });
      candidates = rankSeatMemoryCandidates(localRecords, searchQuery);
    }

    return JSON.stringify({
      ok: true,
      matchCount: candidates.length,
      matches: candidates.map((item) => ({
        day: item.round,
        channel: item.scope === "huddle" ? "pack_private" : "public",
        speaker: item.speakerLabel,
        text: item.dialogueText,
      })),
    });
  }

  function executeLookupPlayerDossier(args: Record<string, unknown>): string {
    const rawName = typeof args.playerName === "string" ? args.playerName : "";
    const target = resolvePlayerByName(observation, rawName);
    if (!target) {
      return JSON.stringify({
        ok: false,
        error: `Unknown contestant "${rawName}". Legal names: ${observation.board.players.map((p) => p.name).join(", ")}.`,
      });
    }

    const votesCastByPlayer: Array<{ day: number; votedToEliminate: string | null; abstained: boolean; unavailable: boolean }> = [];
    const votesCastAgainstPlayer: Array<{ day: number; voters: string[] }> = [];
    const publicSpeechesByDay: Record<number, number> = {};

    for (const entry of observation.board.entries) {
      if (entry.kind === "conversation" && entry.actorId === target.id && entry.text !== null) {
        publicSpeechesByDay[entry.day] = (publicSpeechesByDay[entry.day] ?? 0) + 1;
      } else if (entry.kind === "discussion" && entry.contribution.actorId === target.id && entry.contribution.text !== null) {
        publicSpeechesByDay[entry.day] = (publicSpeechesByDay[entry.day] ?? 0) + 1;
      } else if (entry.kind === "vote") {
        const ownBallot = entry.result.ballots.find((b) => b.voterId === target.id);
        if (ownBallot) {
          votesCastByPlayer.push({
            day: entry.day,
            votedToEliminate: labelFor(ownBallot.targetId),
            abstained: ownBallot.targetId === null,
            unavailable: ownBallot.unavailable,
          });
        }
        const against = entry.result.ballots
          .filter((b) => b.targetId === target.id)
          .map((b) => labelFor(b.voterId) ?? b.voterId);
        if (against.length > 0) {
          votesCastAgainstPlayer.push({ day: entry.day, voters: against });
        }
      } else if (entry.kind === "ballot" && entry.day === observation.board.day) {
        // Live uncommitted-day sequential ballots already cast today
        if (entry.actorId === target.id) {
          votesCastByPlayer.push({
            day: entry.day,
            votedToEliminate: labelFor(entry.targetId),
            abstained: entry.targetId === null,
            unavailable: entry.unavailable,
          });
        }
        if (entry.targetId === target.id) {
          const existing = votesCastAgainstPlayer.find((v) => v.day === entry.day);
          const voterName = labelFor(entry.actorId) ?? entry.actorId;
          if (existing) {
            if (!existing.voters.includes(voterName)) existing.voters.push(voterName);
          } else {
            votesCastAgainstPlayer.push({ day: entry.day, voters: [voterName] });
          }
        }
      }
    }

    const verifiedRoleFacts: string[] = [];
    if (target.id === observation.self.id) {
      verifiedRoleFacts.push(`This is YOU (${observation.self.role}, faction=${observation.self.faction}).`);
    }
    if (observation.self.role === "werewolf" && observation.packIds.includes(target.id) && target.id !== observation.self.id) {
      verifiedRoleFacts.push(`${target.name} is your verified werewolf packmate.`);
    }
    if (observation.self.role === "seer") {
      for (const check of observation.investigations) {
        if (check.targetId === target.id) {
          verifiedRoleFacts.push(
            `Night ${check.day} Seer investigation: ${target.name} is ${check.isWolf ? "WEREWOLF" : "NOT A WOLF"}.`,
          );
        }
      }
    }
    if (observation.self.role === "doctor" && observation.previousProtection === target.id) {
      verifiedRoleFacts.push(`You protected ${target.name} last night (ineligible for consecutive protection tonight).`);
    }

    const belief = beliefLedger.entries.find((e) => e.targetPlayerId === target.id) ?? null;

    return JSON.stringify({
      ok: true,
      player: {
        id: target.id,
        name: target.name,
        alive: target.alive,
        confirmedEliminatedAlignment: !target.alive ? (target.alignment ?? "unrevealed") : null,
      },
      publicSpeechCountByDay: publicSpeechesByDay,
      votesCastByPlayer,
      votesCastAgainstPlayer,
      verifiedRoleFacts,
      yourBeliefEntry: belief
        ? {
            suspectedAlignment: belief.suspectedAlignment,
            claimedRole: belief.claimedRole,
            trust: belief.trust,
            claimSummary: belief.claimSummary,
            evidenceRead: belief.evidenceRead,
            updatedDay: belief.updatedDay,
          }
        : null,
    });
  }

  function executeLookupDayFacts(args: Record<string, unknown>): string {
    const day = typeof args.day === "number" && Number.isInteger(args.day) ? args.day : -1;
    if (day < 0 || day > observation.board.day) {
      return JSON.stringify({
        ok: false,
        error: `day must be between 0 and ${observation.board.day}.`,
      });
    }

    const nightEntry = observation.board.entries.find((e) => e.kind === "night" && e.day === day);
    const dawnDeaths: Array<{ name: string; confirmedAlignment: string | null }> = [];
    if (nightEntry && nightEntry.kind === "night") {
      for (const id of [nightEntry.killedId, nightEntry.snipeKilledId]) {
        if (!id || dawnDeaths.some((d) => d.name === labelFor(id))) continue;
        const p = observation.board.players.find((pl) => pl.id === id);
        dawnDeaths.push({
          name: p?.name ?? id,
          confirmedAlignment: p && !p.alive ? (p.alignment ?? null) : null,
        });
      }
    }

    const resolvedVotes = observation.board.entries
      .filter((e) => e.kind === "vote" && e.day === day)
      .map((e) => {
        if (e.kind !== "vote") return null;
        return {
          voteMode: e.result.voteMode,
          requiredVotes: e.result.requiredVotes,
          eliminatedPlayer: labelFor(e.result.eliminatedId),
          totals: Object.fromEntries(
            Object.entries(e.result.totals).map(([id, count]) => [labelFor(id) ?? id, count]),
          ),
          ballots: e.result.ballots.map((b) => ({
            voter: labelFor(b.voterId),
            target: labelFor(b.targetId),
            unavailable: b.unavailable,
          })),
        };
      })
      .filter(Boolean);

    const liveSequentialBallots = observation.board.entries
      .filter((e) => e.kind === "ballot" && e.day === day)
      .map((e) =>
        e.kind === "ballot"
          ? {
              voter: labelFor(e.actorId),
              target: labelFor(e.targetId),
              speech: e.text,
              unavailable: e.unavailable,
            }
          : null,
      )
      .filter(Boolean);

    const privateRoleFacts: Record<string, unknown> = {};
    if (observation.self.role === "seer") {
      const check = observation.investigations.find((i) => i.day === day);
      if (check) {
        privateRoleFacts.seerCheck = {
          target: labelFor(check.targetId),
          isWolf: check.isWolf,
        };
      }
    } else if (observation.self.role === "werewolf") {
      const attack = observation.packAttacks.find((a) => a.day === day);
      if (attack) privateRoleFacts.packAttackTarget = labelFor(attack.targetId);
    }

    return JSON.stringify({
      ok: true,
      day,
      dawnOutcome: day === 0 ? "Introductions (before Night 1)" : { deaths: dawnDeaths },
      resolvedVotes,
      ...(liveSequentialBallots.length > 0 && { liveSequentialBallots }),
      ...(Object.keys(privateRoleFacts).length > 0 && { privateRoleFacts }),
    });
  }

  function executeSimulateVoteMajority(args: Record<string, unknown>): string {
    const livingPlayers = observation.board.players.filter((p) => p.alive);
    const livingIds = new Set(livingPlayers.map((p) => p.id));
    const livingCount = livingPlayers.length;
    const requiredMajority = Math.floor(livingCount / 2) + 1;

    // Seed with today's already-committed sequential ballots (if in vote phase)
    const lockedBallots = new Map<string, string | null>();
    for (const entry of observation.board.entries) {
      if (entry.kind === "ballot" && entry.day === observation.board.day && livingIds.has(entry.actorId)) {
        lockedBallots.set(entry.actorId, entry.targetId);
      }
    }

    const simulatedBallots = new Map<string, string | null>(lockedBallots);
    const ignoredLockedOverrides: string[] = [];
    const invalidEntries: string[] = [];

    const rawHypotheticals = Array.isArray(args.hypotheticalVotes) ? args.hypotheticalVotes : [];
    for (const item of rawHypotheticals) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const voter = resolvePlayerByName(observation, row.voterName as string);
      if (!voter || !livingIds.has(voter.id)) {
        invalidEntries.push(`Voter "${String(row.voterName)}" is not a living contestant.`);
        continue;
      }
      if (lockedBallots.has(voter.id)) {
        ignoredLockedOverrides.push(
          `${voter.name} already cast a locked public ballot (${labelFor(lockedBallots.get(voter.id) ?? null) ?? "Abstain"}).`,
        );
        continue;
      }
      if (row.targetName === null) {
        simulatedBallots.set(voter.id, null);
        continue;
      }
      const target = resolvePlayerByName(observation, row.targetName as string);
      if (!target || !livingIds.has(target.id) || target.id === voter.id) {
        invalidEntries.push(
          `Target "${String(row.targetName)}" is not a legal non-self living target for ${voter.name}.`,
        );
        continue;
      }
      simulatedBallots.set(voter.id, target.id);
    }

    const totals = new Map<string, { count: number; voters: string[] }>();
    for (const p of livingPlayers) totals.set(p.id, { count: 0, voters: [] });
    let abstentions = 0;

    for (const [voterId, targetId] of simulatedBallots.entries()) {
      if (targetId === null) {
        abstentions += 1;
      } else {
        const bucket = totals.get(targetId);
        if (bucket) {
          bucket.count += 1;
          bucket.voters.push(labelFor(voterId) ?? voterId);
        }
      }
    }

    const unassignedVoters = livingPlayers
      .filter((p) => !simulatedBallots.has(p.id))
      .map((p) => p.name);

    const sortedTallies = [...totals.entries()]
      .filter(([, v]) => v.count > 0)
      .sort((a, b) => b[1].count - a[1].count || (labelFor(a[0]) ?? "").localeCompare(labelFor(b[0]) ?? ""))
      .map(([targetId, v]) => ({
        target: labelFor(targetId) ?? targetId,
        votes: v.count,
        voters: v.voters,
        reachesMajority: v.count >= requiredMajority,
        additionalVotesNeeded: Math.max(0, requiredMajority - v.count),
        canStillReachMajority: v.count + unassignedVoters.length >= requiredMajority,
      }));

    const winner = sortedTallies.find((t) => t.reachesMajority) ?? null;

    // Parity arithmetic (using v14+ confirmed dead wolf alignments when available, or own pack knowledge)
    let parityNote: string | null = null;
    if (observation.self.role === "werewolf") {
      const livingWolves = observation.packIds.filter((id) => livingIds.has(id)).length;
      const afterNoElim =
        livingWolves * 2 >= livingCount - 1
          ? `If nobody is eliminated today and one villager dies tonight (${livingWolves} wolves vs ${livingCount - 1 - livingWolves} villagers), wolves reach parity!`
          : `Living wolves: ${livingWolves} of ${livingCount} players.`;
      parityNote = afterNoElim;
    } else if (observation.board.rulesVersion >= 14) {
      const confirmedDeadWolves = observation.board.players.filter(
        (p) => !p.alive && p.alignment === "wolves",
      ).length;
      const survivingWolves = Math.max(0, startingWolfCount(observation) - confirmedDeadWolves);
      const afterNoElim =
        survivingWolves * 2 >= livingCount - 1
          ? `WARNING: ${survivingWolves} wolf/wolves remain among ${livingCount} living players. No elimination today + 1 night kill reaches WOLF PARITY (${survivingWolves} vs ${livingCount - 1 - survivingWolves})!`
          : `${survivingWolves} wolf/wolves remain among ${livingCount} living players (${confirmedDeadWolves} confirmed dead).`;
      parityNote = afterNoElim;
    }

    return JSON.stringify({
      ok: true,
      livingCount,
      requiredMajority,
      lockedBallotCount: lockedBallots.size,
      abstentions,
      unassignedVoters,
      projectedOutcome: winner ? { eliminated: winner.target, votes: winner.votes } : "no_elimination",
      tallies: sortedTallies,
      ...(parityNote && { parityCheck: parityNote }),
      ...(ignoredLockedOverrides.length > 0 && { ignoredLockedOverrides }),
      ...(invalidEntries.length > 0 && { invalidEntries }),
    });
  }

  return {
    tools: WEREWOLF_SEAT_TOOL_DEFINITIONS,
    async execute(toolName: string, rawArguments: string): Promise<string> {
      let parsed: Record<string, unknown> = {};
      try {
        const candidate = JSON.parse(rawArguments);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        } else {
          return JSON.stringify({ ok: false, error: "Tool arguments must be a JSON object." });
        }
      } catch {
        return JSON.stringify({ ok: false, error: "Tool arguments were not valid JSON." });
      }

      switch (toolName) {
        case "search_memory":
          return executeSearchMemory(parsed);
        case "lookup_player_dossier":
          return executeLookupPlayerDossier(parsed);
        case "lookup_day_facts":
          return executeLookupDayFacts(parsed);
        case "simulate_vote_majority":
          return executeSimulateVoteMajority(parsed);
        default:
          return JSON.stringify({ ok: false, error: `Unknown Werewolf seat tool: ${toolName}` });
      }
    },
  };
}
