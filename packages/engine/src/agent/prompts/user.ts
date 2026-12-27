import type { ContextSpans } from "../../context-adaptation";
import {
  renderHistoricalEvidenceSection,
  renderHotActiveRoomSection,
  renderProtectedHuddleOutcomesSection,
} from "../../context-recall-plan";
import type { PhaseContext } from "../../game-runner.types";
import { renderBeliefLedgerAndNotesSection } from "../../player-belief-ledger";
import { renderCompletedRoundDigestsSection } from "../../round-digest";
import { Phase } from "../../types";
import type { AgentSeat } from "../continuity";
import {
  buildCurrentBoardContractSection,
  buildPostVotePressureSection,
  buildRecentDecisionsSection,
} from "./board";
import {
  buildAllianceContextSection,
  buildRevealedVoteLedgerSection,
  buildVisibleTranscriptSection,
} from "./evidence";
import {
  buildEndgameRulesSection,
  buildJudgmentQuestionHistorySection,
  getPhaseGuidelines,
  isEndgamePrompt,
} from "./phases";
import {
  buildCurrentStakesSection,
  buildFormatPressureSection,
  buildGameRulesSection,
  buildRestrictedHistoryLegalitySection,
} from "./rules";

/** Completed-round digests followed by the actor's current board and recall. */
export function buildUserPrompt(seat: AgentSeat, ctx: PhaseContext, spans: ContextSpans): string {
  const eliminated = seat.allPlayers
    .filter((p) => !ctx.alivePlayers.some((ap) => ap.id === p.id))
    .map((p) => p.name);
  const isEndgame = isEndgamePrompt(ctx);
  const recallPlan = seat.resolveRecallPlan(ctx);
  // Block B: deterministic append-only per-round digests (stable prefix across the round)
  const completedDigestsSection = renderCompletedRoundDigestsSection(ctx.completedRoundDigests);
  const completedDigestsPrefix = completedDigestsSection ? `${completedDigestsSection}\n\n` : "";

  // Block C: turn-specific delta (phase guidelines, current board, belief ledger, active conversation)
  const phaseGuidelines = getPhaseGuidelines(ctx.phase, ctx.round);
  const phaseGuidelinesSection = phaseGuidelines ? `## ${phaseGuidelines}\n\n` : "";
  const visibleTranscriptSection =
    buildVisibleTranscriptSection(ctx) +
    (ctx.recentHuddleDialogue?.length
      ? `\n## Recent private conversations you attended\nThese are statements you heard, not certified truth or official promises. You retain them even after leaving an alliance. Interpret them when making your next decision.\n${JSON.stringify(ctx.recentHuddleDialogue)}\n`
      : "");
  const historicalEvidenceSection = renderHistoricalEvidenceSection(recallPlan);
  // Prefer plan hot lane; fall back to ctx mingle when the plan was compiled without room traffic.
  const rawHotMessages =
    recallPlan.hot.activeRoomMessages.length > 0 ? recallPlan.hot.activeRoomMessages : (ctx.mingleMessages ?? []);
  const isActiveMingleConversation =
    Boolean(ctx.conversation) &&
    ctx.mingleBeat !== undefined &&
    (ctx.phase === Phase.MINGLE ||
      ctx.phase === Phase.MINGLE_I ||
      ctx.phase === Phase.POST_VOTE_MINGLE ||
      ctx.phase === Phase.FORMAT_MINGLE);
  // During an active Mingle room turn, current-beat messages in the current room are already
  // rendered in `## Current conversation` (`Earlier spoken contributions`); keep only earlier-beat
  // room messages here with explicit room/occupant provenance so cross-room moves never blur beats.
  const hotMessages = isActiveMingleConversation
    ? rawHotMessages.filter(
        (m) =>
          m.beat === undefined ||
          m.beat !== ctx.mingleBeat ||
          (ctx.currentRoomId !== undefined && m.roomId !== undefined && m.roomId !== ctx.currentRoomId),
      )
    : rawHotMessages;
  const hotRoomSection = renderHotActiveRoomSection(hotMessages, {
    endgame: isEndgame,
    earlierBeatsOnly: isActiveMingleConversation && hotMessages.some((m) => m.beat !== undefined),
  });
  // Protected huddle outcomes from the plan when alliance context did not already expand them.
  const planHuddleSection =
    !ctx.allianceContext || ctx.allianceContext.activeAlliances.every((a) => a.huddleOutcomes.length === 0)
      ? renderProtectedHuddleOutcomesSection(
          recallPlan.protected.huddleOutcomes,
          (playerId) => seat.allPlayers.find((player) => player.id === playerId)?.name ?? playerId,
        )
      : "";

  // Privacy-safe room context: global counts only, plus identities in the current room.
  let roomSection = "";
  if ((ctx.roomCounts && ctx.roomCounts.length > 0) || ctx.roomMates) {
    const countLines =
      ctx.roomCounts && ctx.roomCounts.length > 0
        ? ctx.roomCounts
            .map((room) => `  - Room ${room.roomId}: ${room.count} player${room.count === 1 ? "" : "s"}`)
            .join("\n")
        : "";
    const localLine = ctx.roomMates
      ? `\n- Your current room${ctx.currentRoomId != null ? ` (Room ${ctx.currentRoomId})` : ""}: ${ctx.roomMates.join(", ")}`
      : "";
    roomSection = `\n## Mingle Room Context\n${countLines}${localLine}`;
  }

  const recentDecisionsSection = buildRecentDecisionsSection(ctx);
  const activeBeliefLedger =
    recallPlan.protected.beliefLedger.revision > 0 ||
    recallPlan.protected.beliefLedger.posture !== null ||
    recallPlan.protected.beliefLedger.entries.length > 0
      ? recallPlan.protected.beliefLedger
      : seat.getBeliefLedger();
  const activeSceneTacticalNotes =
    recallPlan.protected.sceneTacticalNotes.length > 0
      ? recallPlan.protected.sceneTacticalNotes
      : seat.getSceneTacticalNotes();
  const beliefLedgerSection = renderBeliefLedgerAndNotesSection({
    ledger: activeBeliefLedger,
    sceneTacticalNotes: activeSceneTacticalNotes,
    currentRound: ctx.round,
    alivePlayerIds: new Set(ctx.alivePlayers.map((p) => p.id)),
    juryPlayerIds: new Set((ctx.jury ?? []).map((j) => j.playerId)),
  });
  const gameRulesSection = buildGameRulesSection(ctx);
  const formatPressureSection = buildFormatPressureSection(ctx);
  const restrictedHistoryLegalitySection = buildRestrictedHistoryLegalitySection(ctx);
  const currentBoardContractSection = buildCurrentBoardContractSection(seat, ctx);
  const currentStakesSection = buildCurrentStakesSection(ctx);
  const postVotePressureSection = buildPostVotePressureSection(ctx);
  const revealedVoteLedgerSection = buildRevealedVoteLedgerSection(ctx);
  const allianceContextSection = buildAllianceContextSection(seat, ctx);

  let endgameInfo = "";
  if (ctx.endgameStage) {
    const stageNames: Record<string, string> = {
      reckoning: "THE RECKONING",
      tribunal: "THE TRIBUNAL",
      judgment: "THE JUDGMENT",
    };
    endgameInfo = `\n## ENDGAME: ${stageNames[ctx.endgameStage] ?? ctx.endgameStage}`;
    if (ctx.jury && ctx.jury.length > 0) {
      endgameInfo += `\n- Jury members: ${ctx.jury.map((j) => j.playerName).join(", ")}`;
    }
    if (ctx.finalists) {
      const [finalistId0, finalistId1] = ctx.finalists;
      const f1Name = finalistId0
        ? (ctx.alivePlayers.find((p) => p.id === finalistId0)?.name ?? finalistId0)
        : "unknown";
      const f2Name = finalistId1
        ? (ctx.alivePlayers.find((p) => p.id === finalistId1)?.name ?? finalistId1)
        : "unknown";
      endgameInfo += `\n- Finalists: ${f1Name} vs ${f2Name}`;
    }
  }

  for (const text of [
    completedDigestsSection,
    visibleTranscriptSection,
    historicalEvidenceSection,
    hotRoomSection,
    planHuddleSection,
    recentDecisionsSection,
    beliefLedgerSection,
    revealedVoteLedgerSection,
    allianceContextSection,
  ]) {
    if (text) spans.add(text);
  }

  if (isEndgame) {
    const endgameRulesSection = buildEndgameRulesSection(ctx);
    const judgmentQuestionHistorySection = buildJudgmentQuestionHistorySection(ctx);
    return `${completedDigestsPrefix}${phaseGuidelinesSection}## Game State
- Round: ${ctx.round}
- Phase: ${ctx.phase}
- Remaining contestants (ONLY these contestants are still in the game): ${ctx.alivePlayers.map((p) => p.name + (p.id === seat.id ? " (YOU)" : "")).join(", ")}
${eliminated.length > 0 ? `- EXITED (out of the game): ${eliminated.join(", ")}` : ""}
${endgameInfo}

${currentBoardContractSection}

${endgameRulesSection}

${revealedVoteLedgerSection ? `${revealedVoteLedgerSection}\n` : ""}
${allianceContextSection ? `${allianceContextSection}\n` : ""}${planHuddleSection ? `${planHuddleSection}\n` : ""}
${judgmentQuestionHistorySection ? `${judgmentQuestionHistorySection}\n` : ""}
${visibleTranscriptSection ? `${visibleTranscriptSection}\n` : ""}
${beliefLedgerSection}
${recentDecisionsSection ? `${recentDecisionsSection}\n` : ""}${historicalEvidenceSection ? `${historicalEvidenceSection}\n` : ""}
${hotRoomSection ? `${hotRoomSection}\n` : ""}`;
  }

  return `${completedDigestsPrefix}${phaseGuidelinesSection}## Game State
- Round: ${ctx.round}
- Phase: ${ctx.phase}
- Remaining contestants (ONLY these contestants are still in the game): ${ctx.alivePlayers.map((p) => p.name + (p.id === seat.id ? " (YOU)" : "")).join(", ")}
${eliminated.length > 0 ? `- EXITED (out of the game): ${eliminated.join(", ")}` : ""}
${endgameInfo}

${currentBoardContractSection}

${gameRulesSection}

${formatPressureSection ? `${formatPressureSection}\n` : ""}
${restrictedHistoryLegalitySection ? `${restrictedHistoryLegalitySection}\n` : ""}
${currentStakesSection}

${postVotePressureSection ? `${postVotePressureSection}\n` : ""}${revealedVoteLedgerSection ? `${revealedVoteLedgerSection}\n` : ""}
${allianceContextSection ? `${allianceContextSection}\n` : ""}${planHuddleSection ? `${planHuddleSection}\n` : ""}
${visibleTranscriptSection}
${beliefLedgerSection}
${recentDecisionsSection ? `${recentDecisionsSection}\n` : ""}${historicalEvidenceSection ? `${historicalEvidenceSection}\n` : ""}
${hotRoomSection ? `${hotRoomSection}\n` : ""}${roomSection}

`;
}
