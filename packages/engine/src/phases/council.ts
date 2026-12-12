import { drainProviderCalls } from "../provider-batch";
import { Phase } from "../types";
import { ProviderUnavailableError } from "../provider-execution";
import {
  deterministicEngineFallback,
  engineFallbackMetadata,
  recordDecisionRepair,
} from "../engine-fallback";
import {
  assertCanAcceptCommit,
  agentTurnSourcePointer,
  prepareAgentPhaseContext,
  resolveActionStrategyCandidate,
  strategicDecisionResponse,
  transcriptThinkingFor,
  type PhaseActor,
  type PhaseRunnerContext,
} from "./phase-runner-context";
import { getCouncilVoterNames, getExposeVoterNames, handleElimination } from "./elimination";

function normalCouncilVoteCounts(
  votes: Record<string, string>,
  candidates: [string, string],
  empoweredId: string,
): [number, number] {
  const [c1, c2] = candidates;
  let c1Votes = 0;
  let c2Votes = 0;

  for (const [voterId, target] of Object.entries(votes)) {
    if (voterId === empoweredId) continue;
    if (target === c1) c1Votes += 1;
    if (target === c2) c2Votes += 1;
  }

  return [c1Votes, c2Votes];
}

export async function runRevealPhase(
  ctx: PhaseRunnerContext,
  actor: PhaseActor,
): Promise<void> {
  const { gameState, logger } = ctx;
  const candidates = gameState.councilCandidates;
  if (!candidates) {
    actor.send({ type: "PHASE_COMPLETE" });
    return;
  }

  const [c1, c2] = candidates;
  logger.logSystem(
    `=== REVEAL PHASE === Council candidates: ${gameState.getPlayerName(c1)} vs ${gameState.getPlayerName(c2)}`,
    Phase.REVEAL,
  );

  actor.send({ type: "PHASE_COMPLETE" });
  await new Promise((r) => setTimeout(r, 0));
}

export async function runCouncilPhase(
  ctx: PhaseRunnerContext,
  actor: PhaseActor,
): Promise<void> {
  const { gameState, agents, logger } = ctx;
  const candidates = gameState.councilCandidates;
  const empoweredId = gameState.empoweredId;

  if (!candidates || !empoweredId) {
    actor.send({ type: "PHASE_COMPLETE" });
    return;
  }

  logger.emitPhaseChange(Phase.COUNCIL);
  logger.logSystem("=== COUNCIL PHASE ===", Phase.COUNCIL);
  const alivePlayers = gameState.getAlivePlayers();

  const castCouncilVote = async (player: (typeof alivePlayers)[number]) => {
    const agent = agents.get(player.id)!;
    const phaseCtx = prepareAgentPhaseContext(
      ctx,
      agent,
      player.id,
      Phase.COUNCIL,
      "strategic_decision",
      {
        empoweredId,
        councilCandidates: candidates,
      },
    );
    let voteResult;
    try {
      voteResult = await agent.getCouncilVote(phaseCtx, candidates);
    } catch (error) {
      if (!(error instanceof ProviderUnavailableError)) throw error;
      const repairedTarget = deterministicEngineFallback(
        candidates,
        phaseCtx,
        player.id,
        "council-vote",
      );
      const fallback = engineFallbackMetadata(
        phaseCtx,
        player.id,
        "council-vote",
        "provider_exhausted",
      );
      await recordDecisionRepair(ctx, {
        actorId: player.id,
        action: "council-vote",
        round: phaseCtx.round,
        phase: Phase.COUNCIL,
        reason: "provider_exhausted",
        repairedFields: ["target"],
        originalInvalidValue: null,
        chosenRepair: repairedTarget,
        seed: fallback.engineFallback.seed,
      });
      voteResult = {
        target: repairedTarget,
        ...fallback,
      };
    }
    if (!candidates.includes(voteResult.target)) {
      const invalidTarget = voteResult.target;
      const repairedTarget = deterministicEngineFallback(
        candidates,
        phaseCtx,
        player.id,
        "council-vote",
      );
      const fallback = engineFallbackMetadata(
        phaseCtx,
        player.id,
        "council-vote",
        "invalid_model_output",
      );
      await recordDecisionRepair(ctx, {
        actorId: player.id,
        action: "council-vote",
        round: phaseCtx.round,
        phase: Phase.COUNCIL,
        reason: "invalid_model_output",
        repairedFields: ["target"],
        originalInvalidValue: invalidTarget,
        chosenRepair: repairedTarget,
        seed: fallback.engineFallback.seed,
      });
      voteResult = {
        target: repairedTarget,
        ...fallback,
      };
    }
    const vote = voteResult.target;
    await assertCanAcceptCommit(ctx);
    gameState.recordCouncilVote(player.id, vote, [
      agentTurnSourcePointer(
        player.id,
        "council-vote",
        gameState.round,
        Phase.COUNCIL,
        undefined,
        voteResult.engineFallback ? undefined : voteResult.decisionId,
        voteResult.engineFallback,
      ),
    ]);
    resolveActionStrategyCandidate(
      agent,
      voteResult,
      voteResult.strategyGameplayAccepted !== false,
    );

    const votedAgainstName = gameState.getPlayerName(vote);

    const transcriptThinking = transcriptThinkingFor(agent, voteResult.thinking, voteResult.reasoningContext, voteResult);
    logger.logSystem(
      `${player.name} council vote -> ${votedAgainstName}`,
      Phase.COUNCIL,
      transcriptThinking.thinking,
      transcriptThinking.reasoningContext,
      "system_announcement",
      { voterId: player.id, targetId: vote, purpose: "eliminate" },
    );
    logger.emitAgentTurn({
      phase: Phase.COUNCIL,
      action: "council-vote",
      actor: { id: player.id, name: player.name, role: "player" },
      visibility: "private",
      response: {
        target: { id: vote, name: votedAgainstName },
        candidates: candidates.map((id) => ({ id, name: gameState.getPlayerName(id) })),
        ...strategicDecisionResponse(voteResult),
      },
      thinking: voteResult.thinking,
      reasoningContext: voteResult.reasoningContext,
      scope: "system",
      text: `${player.name} council vote -> ${votedAgainstName}`,
    });
  };

  const normalVoters = alivePlayers.filter(
    (p) => p.id !== empoweredId && p.id !== candidates[0] && p.id !== candidates[1],
  );
  await drainProviderCalls(normalVoters.map(castCouncilVote));

  const [c1Votes, c2Votes] = normalCouncilVoteCounts(gameState.currentCouncilTally.votes, candidates, empoweredId);
  const empoweredPlayer = alivePlayers.find((p) => p.id === empoweredId);
  if (c1Votes === c2Votes && empoweredPlayer && !candidates.includes(empoweredId)) {
    await castCouncilVote(empoweredPlayer);
  }

  await assertCanAcceptCommit(ctx);
  const eliminatedId = gameState.tallyCouncilVotes(empoweredId);
  const councilVoters = getCouncilVoterNames(ctx, eliminatedId);
  await handleElimination(ctx, eliminatedId, Phase.COUNCIL, {
    mode: "council",
    exposedBy: getExposeVoterNames(ctx, eliminatedId),
    voteDisclosure: {
      visibility: "public",
      votesReceived: councilVoters.length,
      voterNames: councilVoters,
    },
  });

  actor.send({ type: "PLAYER_ELIMINATED", playerId: eliminatedId });
  actor.send({
    type: "UPDATE_ALIVE_PLAYERS",
    aliveIds: gameState.getAlivePlayerIds(),
  });
  actor.send({ type: "PHASE_COMPLETE" });
  await new Promise((r) => setTimeout(r, 0));
}
