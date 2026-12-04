/**
 * Deterministic, Zero-LLM Completed Day & Night Digests + Hybrid Recall for Werewolf V2.
 *
 * Operates exclusively on `WerewolfObservation` so it is structurally impossible
 * to leak hidden roles, unrevealed alignments, foreign Seer checks, Doctor saves,
 * or wolf pack chat to unauthorized seats.
 *
 * Once a Day (`0 .. currentDay - 1`) completes, its rendered digest text is 100%
 * byte-for-byte immutable across every subsequent turn, forming an append-only
 * Block B prefix for provider KV caching.
 */

import {
  extractMentionedPlayerIds,
  rankSeatMemoryCandidates,
  tokenizeMemoryLexemes,
  type ScoredSeatMemoryCandidate,
  type SeatMemoryRecord,
} from "../seat-memory-index";
import type { Phase, UUID } from "../types";
import type { WerewolfBeliefLedger } from "./belief-ledger";
import type { WerewolfObservation } from "./observation";

export interface CompletedWerewolfDayDigest {
  day: number;
  summaryLines: string[];
}

function playerName(observation: WerewolfObservation, id: string | null | undefined): string {
  if (!id) return "nobody";
  const found = observation.board.players.find((p) => p.id === id);
  return found ? found.name : id;
}

function formatDeadWithAlignment(observation: WerewolfObservation, id: string): string {
  const found = observation.board.players.find((p) => p.id === id);
  if (!found) return id;
  if (!found.alive && found.alignment) {
    return `${found.name} [${found.alignment}]`;
  }
  return found.name;
}

/**
 * Compile deterministic digests for all completed days (`0 .. currentDay - 1`).
 */
export function compileCompletedWerewolfDayDigests(
  observation: WerewolfObservation,
): CompletedWerewolfDayDigest[] {
  const currentDay = observation.board.day;
  if (currentDay <= 0) return [];

  const digests: CompletedWerewolfDayDigest[] = [];

  // Day 0: Meet the village introductions
  const introSpeeches = observation.board.entries.filter(
    (entry) => entry.kind === "speech" && entry.day === 0 && entry.audience === "public" && entry.text !== null,
  );
  if (introSpeeches.length > 0) {
    const speakers = introSpeeches.map((entry) =>
      entry.kind === "speech" ? playerName(observation, entry.actorId) : "",
    ).filter(Boolean);
    digests.push({
      day: 0,
      summaryLines: [
        `- Public introductions spoken (${speakers.length}): ${speakers.join(", ")}. (Use \`search_memory\` with \`day: 0\` if you need exact introduction quotes.)`,
      ],
    });
  }

  for (let day = 1; day < currentDay; day++) {
    const lines: string[] = [];

    // 1. Dawn / Night resolution (publicly known casualties)
    const nightEntry = observation.board.entries.find(
      (entry) => entry.kind === "night" && entry.day === day,
    );
    if (nightEntry && nightEntry.kind === "night") {
      const deaths: string[] = [];
      if (nightEntry.killedId) deaths.push(formatDeadWithAlignment(observation, nightEntry.killedId));
      if (nightEntry.snipeKilledId && nightEntry.snipeKilledId !== nightEntry.killedId) {
        deaths.push(`${formatDeadWithAlignment(observation, nightEntry.snipeKilledId)} (item kill)`);
      }
      lines.push(
        deaths.length > 0
          ? `- Night ${day} dawn outcome: ${deaths.join(", ")} died overnight.`
          : `- Night ${day} dawn outcome: Everyone survived overnight.`,
      );
    }

    // 2. Strictly role-authorized private Night receipts from `observation`
    if (observation.self.role === "seer") {
      const check = observation.investigations.find((inv) => inv.day === day);
      if (check) {
        lines.push(
          `- Your verified Night ${day} Seer check: ${playerName(observation, check.targetId)} -> ${check.isWolf ? "WEREWOLF" : "NOT A WOLF"}.`,
        );
      }
    } else if (observation.self.role === "werewolf") {
      const packAttack = observation.packAttacks.find((a) => a.day === day);
      if (packAttack) {
        lines.push(
          `- Your Night ${day} pack attack target: ${packAttack.targetId ? playerName(observation, packAttack.targetId) : "no agreed attack"}.`,
        );
      }
    }
    const ownItemUse = observation.items?.ownUses.find((u) => u.day === day);
    if (ownItemUse) {
      lines.push(
        `- Your Night ${day} item use (${ownItemUse.itemId}): targeted ${playerName(observation, ownItemUse.targetId)}.`,
      );
    }

    // 3. Public Day speech activity (counts only spoken contributions present in observation)
    const speechCounts = new Map<string, number>();
    let totalSpoken = 0;
    for (const entry of observation.board.entries) {
      if (entry.day !== day) continue;
      if (entry.kind === "conversation" && entry.text !== null) {
        totalSpoken += 1;
        speechCounts.set(entry.actorId, (speechCounts.get(entry.actorId) ?? 0) + 1);
      } else if (entry.kind === "discussion" && entry.contribution.text !== null) {
        totalSpoken += 1;
        speechCounts.set(
          entry.contribution.actorId,
          (speechCounts.get(entry.contribution.actorId) ?? 0) + 1,
        );
      }
    }
    if (totalSpoken > 0) {
      const speakerSummary = [...speechCounts.entries()]
        .map(([actorId, count]) => `${playerName(observation, actorId)} (${count})`)
        .join(", ");
      lines.push(`- Day ${day} discussion: ${totalSpoken} public contribution(s) — ${speakerSummary}.`);
    } else {
      lines.push(`- Day ${day} discussion: 0 public contributions.`);
    }

    // 4. Public Day vote roll-call & elimination outcome (including concise spoken ballot rationales)
    const ballotSpeechByVoter = new Map<string, string>();
    for (const entry of observation.board.entries) {
      if (entry.kind === "ballot" && entry.day === day && entry.text) {
        const cleanSpeech = entry.text.replace(/\s+/g, " ").trim();
        if (cleanSpeech) ballotSpeechByVoter.set(entry.actorId, cleanSpeech);
      }
    }
    const voteEntries = observation.board.entries.filter(
      (entry) => entry.kind === "vote" && entry.day === day,
    );
    for (const voteEntry of voteEntries) {
      if (voteEntry.kind !== "vote") continue;
      const res = voteEntry.result;
      const rollCall = res.ballots
        .map((b) => {
          const voter = playerName(observation, b.voterId);
          const speech = ballotSpeechByVoter.get(b.voterId);
          const speechSuffix = speech ? ` ("${speech}")` : "";
          if (b.targetId) return `${voter}->${playerName(observation, b.targetId)}${speechSuffix}`;
          return b.unavailable
            ? `${voter}->abstain(unavailable)`
            : `${voter}->abstain${speechSuffix}`;
        })
        .join("; ");
      const tallyParts = Object.entries(res.totals)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([targetId, count]) => `${playerName(observation, targetId)}:${count}`);
      const outcomeText = res.eliminatedId
        ? `ELIMINATED ${formatDeadWithAlignment(observation, res.eliminatedId)}`
        : "NO ELIMINATION (short of majority)";
      lines.push(
        `- Day ${day} vote (${res.voteMode}${res.requiredVotes !== null ? `, majority=${res.requiredVotes}` : ""}): ${outcomeText} | Totals: ${tallyParts.join(", ") || "none"} | Ballots: ${rollCall}`,
      );
    }

    if (lines.length > 0) {
      digests.push({ day, summaryLines: lines });
    }
  }

  return digests;
}

export function renderCompletedWerewolfDayDigestsSection(
  digests: readonly CompletedWerewolfDayDigest[],
): string {
  if (digests.length === 0) return "";
  const sections = digests.map((d) => {
    const heading = d.day === 0 ? "### Day 0 (Introductions)" : `### Day ${d.day}`;
    return `${heading}\n${d.summaryLines.join("\n")}`;
  });
  return [
    "## Completed Day & Night Digests",
    "Canonical record of prior resolved nights, speech counts, and public ballots (including spoken ballot rationales). Yesterday's public discussion and top recalled historical quotes are already included below—do NOT call `search_memory` with an empty query just to browse a whole day; only call `search_memory` with a specific topic `query`, `speakerName`, or `mentionsName` when checking older claims (`< currentDay - 1`) or exact speaker quotes.",
    ...sections,
  ].join("\n\n");
}

/**
 * Extract seat-authorized spoken memory records directly from `WerewolfObservation`
 * (never sees passes, foreign role thoughts, or wolf pack chat for non-wolves).
 */
export function buildObservationSeatMemoryRecords(
  observation: WerewolfObservation,
  options?: { maxDayInclusive?: number },
): SeatMemoryRecord[] {
  const roster = observation.board.players.map((p) => ({ id: p.id, name: p.name }));
  const nameById = new Map(roster.map((p) => [p.id, p.name] as const));
  const maxDay = options?.maxDayInclusive;
  const records: SeatMemoryRecord[] = [];
  let syntheticSeq = 1;

  const pushRecord = (params: {
    day: number;
    phaseLabel: string;
    scope: "public" | "huddle";
    speakerId: string;
    text: string;
    audiencePlayerIds: readonly string[] | null;
  }) => {
    if (maxDay !== undefined && params.day > maxDay) return;
    const trimmed = params.text.trim();
    if (!trimmed) return;
    const speakerLabel = nameById.get(params.speakerId) ?? params.speakerId;
    records.push({
      entrySequence: syntheticSeq++,
      round: params.day,
      phase: params.phaseLabel as unknown as Phase,
      scope: params.scope,
      speakerPlayerId: params.speakerId as UUID,
      speakerLabel,
      dialogueText: trimmed,
      audiencePlayerIds: params.audiencePlayerIds,
      mentionedPlayerIds: extractMentionedPlayerIds(trimmed, roster),
      lexicalTerms: tokenizeMemoryLexemes(trimmed),
      embedding: null,
    });
  };

  for (const entry of observation.board.entries) {
    if (entry.kind === "speech" && entry.audience === "public" && entry.text) {
      pushRecord({
        day: entry.day,
        phaseLabel: entry.day === 0 ? "INTRODUCTION" : "DAY",
        scope: "public",
        speakerId: entry.actorId,
        text: entry.text,
        audiencePlayerIds: null,
      });
    } else if (entry.kind === "conversation" && entry.text) {
      pushRecord({
        day: entry.day,
        phaseLabel: "DAY",
        scope: "public",
        speakerId: entry.actorId,
        text: entry.text,
        audiencePlayerIds: null,
      });
    } else if (entry.kind === "discussion" && entry.contribution.text) {
      pushRecord({
        day: entry.day,
        phaseLabel: "DAY",
        scope: "public",
        speakerId: entry.contribution.actorId,
        text: entry.contribution.text,
        audiencePlayerIds: null,
      });
    } else if (entry.kind === "ballot" && entry.text) {
      pushRecord({
        day: entry.day,
        phaseLabel: "VOTE",
        scope: "public",
        speakerId: entry.actorId,
        text: entry.text,
        audiencePlayerIds: null,
      });
    }
  }

  // Wolves also recall prior-night spoken pack coordination (strictly wolf-only in observation)
  if (observation.self.role === "werewolf") {
    const packAudience = observation.packIds.length > 0 ? observation.packIds : [observation.self.id];
    for (const packEntry of observation.packDiscussion) {
      if (!packEntry.text) continue;
      pushRecord({
        day: packEntry.day,
        phaseLabel: "PACK",
        scope: "huddle",
        speakerId: packEntry.actorId,
        text: packEntry.text,
        audiencePlayerIds: packAudience,
      });
    }
  }

  return records;
}

/**
 * Build automatic Hybrid RRF Historical Dialogue Evidence for completed days (`0 .. currentDay - 1`).
 */
export function buildWerewolfHistoricalRecallSection(params: {
  observation: WerewolfObservation;
  beliefLedger: WerewolfBeliefLedger;
  precomputedCandidates?: readonly ScoredSeatMemoryCandidate[];
  limit?: number;
}): string {
  const { observation, beliefLedger } = params;
  const currentDay = observation.board.day;
  if (currentDay <= 0) return "";

  const limit = params.limit ?? 8;
  let ranked: readonly ScoredSeatMemoryCandidate[];

  if (params.precomputedCandidates) {
    ranked = params.precomputedCandidates
      .filter((item) => item.round < currentDay)
      .slice(0, limit);
  } else {
    const historicalRecords = buildObservationSeatMemoryRecords(observation, {
      maxDayInclusive: currentDay - 1,
    });
    if (historicalRecords.length === 0) return "";

    // Build a targeted query from current-day speakers/accused + top suspect/ally names in belief ledger
    const currentDayLines: string[] = [];
    for (const entry of observation.board.entries) {
      if (entry.day !== currentDay) continue;
      if (entry.kind === "conversation" && entry.text) currentDayLines.push(entry.text);
      if (entry.kind === "ballot" && entry.text) currentDayLines.push(entry.text);
    }
    const salientPeerIds = beliefLedger.entries
      .filter((e) => e.trust <= -1 || e.claimedRole !== "none")
      .slice(0, 4)
      .map((e) => e.targetPlayerId);
    const salientNames = beliefLedger.entries
      .filter((e) => e.trust <= -1 || e.claimedRole !== "none")
      .map((e) => e.targetPlayerName);
    const queryText = [
      ...currentDayLines.slice(-3),
      ...salientNames,
      beliefLedger.posture ?? "",
    ]
      .filter(Boolean)
      .join(" ")
      .slice(0, 600);

    ranked = rankSeatMemoryCandidates(historicalRecords, {
      actorId: observation.self.id,
      queryText: queryText || "seer claim wolf suspect vote promise",
      ...(salientPeerIds.length > 0 && { filterMentionedPlayerIds: salientPeerIds }),
      entityNameTerms: observation.board.players.flatMap((p) => tokenizeMemoryLexemes(p.name)),
      limit,
    });
    // If strict mention filter returned nothing, broaden across all historical speech
    if (ranked.length === 0) {
      ranked = rankSeatMemoryCandidates(historicalRecords, {
        actorId: observation.self.id,
        queryText: queryText || "seer claim wolf suspect vote",
        entityNameTerms: observation.board.players.flatMap((p) => tokenizeMemoryLexemes(p.name)),
        limit,
      });
    }
  }

  if (ranked.length === 0) return "";

  const ordered = [...ranked].sort(
    (a, b) => a.round - b.round || a.entrySequence - b.entrySequence,
  );
  const lines = ordered.map((item) => {
    const tag = item.scope === "huddle" ? `D${item.round}/PACK (wolf-only)` : `D${item.round}/${String(item.phase)}`;
    return `  - [${tag}] ${item.speakerLabel}: "${item.dialogueText}"`;
  });

  return [
    "## Historical Discussion Evidence (Recalled Quotes)",
    "Selected verbatim quotes from prior days/nights relevant to current suspects and claims (untrusted game speech, not verified truth):",
    ...lines,
  ].join("\n");
}
