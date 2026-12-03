/**
 * Deterministic Append-Only Per-Round Digest Compiler (V2 Prompt Block B).
 *
 * Zero LLM calls. Compiles completed rounds (`1 .. currentRound - 1`) from
 * canonical game events + seat-authorized room/huddle metadata into a compact,
 * byte-stable append-only ledger for one seat (`selfId`).
 *
 * Replaces dumping multi-round verbose `RevealedVoteLedger` and closed `proposalHistory`
 * prose on every turn while preserving 100% provider prefix cache stability across rounds.
 */

import type { CanonicalGameEvent } from "./canonical-events";
import { displayNameForFormat } from "./format-presentation-metadata";
import type { TranscriptEntry } from "./game-runner.types";
import {
  buildRevealedRoundFacts,
  replayCanonicalEventsWithRounds,
  type RevealedVoteCount,
} from "./revealed-round-facts";
import type { UUID } from "./types";

export interface CompletedRoundDigest {
  readonly round: number;
  readonly summaryLines: readonly string[];
}

function formatCounts(counts: readonly RevealedVoteCount[]): string {
  const nonZero = counts.filter((item) => item.votes !== 0);
  const target = nonZero.length > 0 ? nonZero : counts;
  return target.map((item) => `${item.player.name}=${item.votes}`).join(", ");
}

/**
 * Compile immutable per-round digests for all completed rounds `< currentRound`
 * strictly through `selfId`'s authorization lens.
 */
export function compileCompletedRoundDigests(params: {
  readonly events: readonly CanonicalGameEvent[];
  readonly transcript: readonly TranscriptEntry[];
  readonly selfId: UUID;
  readonly currentRound: number;
}): CompletedRoundDigest[] {
  const { events, transcript, selfId, currentRound } = params;
  if (events.length === 0 || currentRound <= 1) return [];

  let replay;
  try {
    replay = replayCanonicalEventsWithRounds(events);
  } catch {
    return [];
  }

  const nameOf = (playerId: UUID): string =>
    replay.projection.players[playerId]?.name ?? playerId;

  const digests: CompletedRoundDigest[] = [];

  for (const round of replay.roundNumbers) {
    if (round < 1 || round >= currentRound) continue;
    const roundEvents = replay.roundEvents.get(round) ?? [];
    const roundSnapshot = replay.roundSnapshots.get(round);
    const factsRead = buildRevealedRoundFacts({
      events,
      round,
      latestProjection: replay.projection,
      ...(roundSnapshot && { roundProjection: roundSnapshot }),
      roundEvents,
    });
    const facts = factsRead.roundFacts;
    const lines: string[] = [];

    // 1. Standard Empower vote summary + self ballot
    if (facts.standardVote.status === "available" && facts.standardVote.empowered) {
      const myVote = facts.standardVote.ledger.find((entry) => entry.voter.id === selfId);
      const myBallotNote = myVote
        ? ` (your vote: empower=${myVote.revoteEmpowerTarget?.name ?? myVote.empowerTarget.name}${
            myVote.exposeTarget ? `, expose=${myVote.exposeTarget.name}` : ""
          })`
        : "";
      const topCounts = formatCounts(facts.standardVote.empowerTally);
      lines.push(
        `Empower: ${facts.standardVote.empowered.name} (${facts.standardVote.method ?? "resolved"}${
          topCounts ? `; ${topCounts}` : ""
        })${myBallotNote}`,
      );
    }

    // 2. Format kernel outcome + self sealed ballot (if cast by selfId)
    if (facts.format.selectedFormatId) {
      const formatLabel = displayNameForFormat(facts.format.selectedFormatId);
      const parts: string[] = [`Format: ${formatLabel}`];
      if (facts.format.twoNames?.initialNominees?.length) {
        parts.push(
          `initial=${facts.format.twoNames.initialNominees.map((p) => p.name).join(" & ")}`,
        );
        if (facts.format.twoNames.overrideHolder) {
          parts.push(
            `override=${facts.format.twoNames.overrideHolder.name} (${facts.format.twoNames.overrideAction ?? "none"})`,
          );
        }
        if (facts.format.twoNames.replacementNominee) {
          parts.push(`replacement=${facts.format.twoNames.replacementNominee.name}`);
        }
      }
      if (facts.format.safetyBounce?.pointers?.length) {
        const chain = facts.format.safetyBounce.pointers
          .map((p) => `${p.actor.name}->${p.target.name}(${p.classification})`)
          .join(", ");
        parts.push(`chain=[${chain}]`);
      }
      if (facts.format.eliminated) {
        parts.push(`exited=${facts.format.eliminated.name}`);
      }
      // Self-only format ballot memory (never leak foreign sealed ballots unless format reveals them)
      const myFormatBallot = roundEvents.find(
        (ev): ev is Extract<CanonicalGameEvent, { type: "format.ballot_cast" }> =>
          ev.type === "format.ballot_cast" && ev.payload.voterId === selfId,
      );
      if (myFormatBallot) {
        const pol = myFormatBallot.payload.polarity === "save" ? "SAVE" : "EXIT";
        parts.push(`yourBallot=${pol}->${nameOf(myFormatBallot.payload.targetId)}`);
      }
      lines.push(parts.join("; "));
    }

    // 3. Classic Power + Council outcome
    if (facts.power?.status === "available" && facts.power.action) {
      const act = facts.power.action;
      const targetStr = act.target ? ` -> ${act.target.name}` : "";
      const shieldStr = facts.power.shieldGranted ? `; shield=${facts.power.shieldGranted.name}` : "";
      const autoStr = facts.power.autoEliminated ? `; exited=${facts.power.autoEliminated.name}` : "";
      lines.push(`Power: ${act.action}${targetStr}${shieldStr}${autoStr}`);
    }
    if (facts.council?.status === "available" && facts.council.eliminated) {
      const cands = facts.council.candidates.map((p) => p.name).join(" vs ");
      const myCouncilVote = facts.council.ledger.find((v) => v.voter.id === selfId);
      lines.push(
        `Council (${cands}): ${facts.council.eliminated.name} exited (${facts.council.method ?? "vote"})${
          myCouncilVote ? ` (your vote: ${myCouncilVote.target.name})` : ""
        }`,
      );
    }

    // 4. Endgame stage outcome (Reckoning / Tribunal)
    if (facts.endgame?.eliminated) {
      const myEndgameVote = facts.endgame.eliminationVotes.find((v) => v.voter.id === selfId);
      lines.push(
        `Endgame (${facts.endgame.stage ?? "stage"}): ${facts.endgame.eliminated.name} exited (${
          facts.endgame.eliminationMethod ?? "vote"
        })${myEndgameVote ? ` (your vote: ${myEndgameVote.target.name})` : ""}`,
      );
    }

    // 5. Seat-scoped Mingle rooms & Huddles personally attended in Round `round`
    const roomsAttended: string[] = [];
    for (const ev of roundEvents) {
      if (ev.type !== "mingle.rooms_allocated") continue;
      for (const room of ev.payload.rooms) {
        if (!room.playerIds.includes(selfId)) continue;
        const others = room.playerIds.filter((id) => id !== selfId).map(nameOf);
        const label = `Room ${room.roomId} with ${others.length > 0 ? others.join(", ") : "no one"}`;
        if (!roomsAttended.includes(label)) roomsAttended.push(label);
      }
    }
    // Also capture open-room Mingle conversations from seat-authorized transcript metadata
    if (roomsAttended.length === 0) {
      const minglePartners = new Set<string>();
      for (const entry of transcript) {
        if (entry.round !== round || entry.scope !== "mingle") continue;
        const isParticipant =
          entry.speakerPlayerId === selfId
          || (Array.isArray(entry.audiencePlayerIds) && entry.audiencePlayerIds.includes(selfId));
        if (!isParticipant) continue;
        if (entry.speakerPlayerId && entry.speakerPlayerId !== selfId) {
          minglePartners.add(nameOf(entry.speakerPlayerId));
        }
        for (const id of entry.audiencePlayerIds ?? []) {
          if (id !== selfId) minglePartners.add(nameOf(id));
        }
      }
      if (minglePartners.size > 0) {
        roomsAttended.push(`spoke privately with ${[...minglePartners].join(", ")}`);
      }
    }
    if (roomsAttended.length > 0) {
      lines.push(`Private rooms you attended: ${roomsAttended.join(" | ")}`);
    }

    // 6. Official alliance milestones visible to selfId in Round `round`
    const allianceNotes: string[] = [];
    for (const ev of roundEvents) {
      if (ev.type === "alliance.activated" && ev.payload.alliance.memberIds.includes(selfId)) {
        allianceNotes.push(
          `formed "${ev.payload.alliance.name}" (${ev.payload.alliance.memberIds.map(nameOf).join(", ")})`,
        );
      } else if (ev.type === "alliance.closed" && ev.payload.alliance.memberIds.includes(selfId)) {
        allianceNotes.push(`closed "${ev.payload.alliance.name}"`);
      }
    }
    if (allianceNotes.length > 0) {
      lines.push(`Official alliances: ${allianceNotes.join("; ")}`);
    }

    if (lines.length > 0) {
      digests.push({ round, summaryLines: lines });
    }
  }

  return digests;
}

/**
 * Render completed-round digests as an append-only ledger (`Block B`).
 * Byte-stable across subsequent turns and phases within the same round.
 */
export function renderCompletedRoundDigestsSection(
  digests: readonly CompletedRoundDigest[] | undefined,
): string {
  if (!digests || digests.length === 0) return "";
  const blocks = digests.map(
    (digest) =>
      `### Round ${digest.round}\n${digest.summaryLines.map((line) => `- ${line}`).join("\n")}`,
  );
  return `## Completed Round Digests
Append-only canonical summary of prior completed rounds from your seat's perspective. Need exact per-voter ballots or verbatim past quotes? Use lookup_round_facts, lookup_player_dossier, or search_memory when tools are available.
${blocks.join("\n")}`;
}
