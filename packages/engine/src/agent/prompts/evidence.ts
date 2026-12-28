import { formatAllianceHuddleFacts } from "../../alliance-huddle-outcome";
import type { PhaseContext } from "../../game-runner.types";
import type { UUID } from "../../types";
import type { AgentSeat } from "../continuity";
import { isEndgamePrompt } from "./phases";

export function buildRevealedVoteLedgerSection(ctx: PhaseContext): string {
  // Completed rounds live in Block B (Completed Round Digests) and lookup_round_facts;
  // render only the current round's live empower votes here when digests are compiled.
  const rawLedger = ctx.revealedVoteLedger ?? [];
  const ledger =
    ctx.completedRoundDigests !== undefined ? rawLedger.filter((entry) => entry.round === ctx.round) : rawLedger;
  if (ledger.length === 0) return "";

  const formatCount = (target: string, voters: string[]) => `${target}: ${voters.length} (${voters.join(", ")})`;
  const countVotes = (
    entries: typeof ledger,
    targetKey: "empowerTargetName" | "revoteEmpowerTargetName",
  ): Map<string, string[]> => {
    const counts = new Map<string, string[]>();
    for (const entry of entries) {
      const target = entry[targetKey];
      if (!target) continue;
      const voters = counts.get(target) ?? [];
      voters.push(entry.voterName);
      counts.set(target, voters);
    }
    return counts;
  };
  const formatCounts = (counts: Map<string, string[]>) =>
    Array.from(counts.entries())
      .sort(([, a], [, b]) => b.length - a.length)
      .map(([target, voters]) => `  - ${formatCount(target, voters)}`)
      .join("\n");

  const byRound = new Map<number, typeof ledger>();
  for (const entry of ledger) {
    const roundEntries = byRound.get(entry.round) ?? [];
    roundEntries.push(entry);
    byRound.set(entry.round, roundEntries);
  }

  // EXPOSE REMOVED from revealed-vote ledger player context (format-kernel): empower (+ revote) only.
  const rounds = Array.from(byRound.entries())
    .sort(([a], [b]) => a - b)
    .map(([round, entries]) => {
      const initialEmpowerCounts = countVotes(entries, "empowerTargetName");
      const revoteCounts = countVotes(entries, "revoteEmpowerTargetName");
      const maxInitialEmpower = Math.max(
        ...Array.from(initialEmpowerCounts.values()).map((voters) => voters.length),
        0,
      );
      const initialTie =
        maxInitialEmpower > 0
          ? Array.from(initialEmpowerCounts.entries())
              .filter(([, voters]) => voters.length === maxInitialEmpower)
              .map(([target]) => target)
          : [];
      const maxRevote = Math.max(...Array.from(revoteCounts.values()).map((voters) => voters.length), 0);
      const revoteWinners =
        maxRevote > 0
          ? Array.from(revoteCounts.entries())
              .filter(([, voters]) => voters.length === maxRevote)
              .map(([target]) => target)
          : [];
      const currentRoundWinner =
        round === ctx.round && ctx.empoweredId
          ? ctx.alivePlayers.find((player) => player.id === ctx.empoweredId)?.name
          : null;
      const winnerText = currentRoundWinner
        ? `Final empowered result: ${currentRoundWinner}.`
        : revoteWinners.length === 1
          ? `Re-vote leader: ${revoteWinners[0]}.`
          : "";
      const revoteSummary =
        revoteCounts.size > 0
          ? `
Initial empower tie: ${initialTie.join(", ")} at ${maxInitialEmpower} votes each.
Re-vote tally (this supersedes the initial tied empower votes; do not add initial and re-vote votes together):
${formatCounts(revoteCounts)}
${winnerText}`
          : "";
      const rows = entries
        .slice()
        .sort((a, b) => a.voterName.localeCompare(b.voterName))
        .map((entry) => {
          const revote = entry.revoteEmpowerTargetName
            ? `; in the tie re-vote, chose ${entry.revoteEmpowerTargetName}`
            : "";
          return `  - ${entry.voterName}: empowered ${entry.empowerTargetName}${revote}`;
        })
        .join("\n");
      return `Round ${round}:
Initial empower tally:
${formatCounts(initialEmpowerCounts)}
${revoteSummary}
Named empower ballots:
${rows}`;
    })
    .join("\n");

  return `## Revealed Vote Ledger
These named empower votes are public player knowledge after Vote resolves. Use them as receipts for trust, betrayal, pressure, apologies, and deals. If there was an empower re-vote, the re-vote resolves only the initial empower tie and must not be added to the initial empower tally as extra ballots.
${rounds}`;
}

export function buildVisibleTranscriptSection(ctx: PhaseContext): string {
  if (isEndgamePrompt(ctx)) {
    const entries = (ctx.publicMessages ?? []).filter(
      (m) => m.phase === ctx.phase && (m.round == null || m.round === ctx.round),
    );
    if (entries.length === 0) return "";
    const text = entries.map((m) => `  R${m.round}/${m.phase} ${m.from}: "${m.text}"`).join("\n");
    return `## Active Public Conversation
Current-phase public dialogue only. This is not a full historical transcript and cannot override Current Board Contract, Endgame Rules, or typed receipts.
${text}`;
  }

  const recentMessages = ctx.publicMessages
    .filter((m) => m.round == null || m.round === ctx.round)
    .map((m) => `  [R${m.round ?? "?"}/${m.phase}] ${m.from}: "${m.text}"`)
    .join("\n");
  return `## Recent Public Messages
${recentMessages || "  (none yet)"}`;
}

export function buildAllianceContextSection(seat: AgentSeat, ctx: PhaseContext): string {
  const allianceContext = ctx.allianceContext;
  if (!allianceContext) return "";
  const playerName = (playerId: UUID): string =>
    seat.allPlayers.find((player) => player.id === playerId)?.name ?? playerId;
  const active = allianceContext.activeAlliances.map((alliance) => {
    const outcomes =
      alliance.huddleOutcomes.length > 0
        ? ` outcomes=${alliance.huddleOutcomes
            .flatMap((outcome) =>
              formatAllianceHuddleFacts(outcome.facts, playerName).map((fact) => `R${outcome.round}: ${fact}`),
            )
            .join(" | ")}`
        : "";
    return `- ${alliance.name}; status=${alliance.status}; members=${alliance.memberNames.join(", ")}; purpose=${alliance.purpose}; timebox=${alliance.timebox ?? "none"}${outcomes}`;
  });
  const open = allianceContext.openProposals.map(
    (proposal) =>
      `- proposed ${proposal.currentTerms.name}; members=${proposal.currentTerms.memberNames.join(", ")}; purpose=${proposal.currentTerms.purpose}; yourResponse=${proposal.yourResponse ?? "none"}`,
  );
  if (active.length === 0 && open.length === 0) return "";
  return `## Your Official Alliance Context
These are member-safe official alliance facts only for alliances/proposals you participated in. Closed/historical proposals live in Completed Round Digests and tool lookups; do not infer hidden alliance facts for non-members.
${active.length > 0 ? `Active alliances:\n${active.join("\n")}` : "Active alliances: none"}
${open.length > 0 ? `\nOpen proposals:\n${open.join("\n")}` : "\nOpen proposals: none"}`;
}
