import type {
  CandidateChoiceRequest,
  CandidateSelectionDecision,
  EmpowerRevoteAction,
  StrategicDecisionMetadata,
} from "../../game-runner.types";
import type { UUID } from "../../types";
import { buildCastVotesTool, TOOL_CANDIDATE_SELECTION, TOOL_EMPOWER_REVOTE } from "../schemas/vote";
import { requireExactPlayerName, requireExactUniquePlayerNames } from "../semantics/fields";
import {
  type PlayerIdDecision,
  playerIdFieldDecoder,
  type PlayerIdsDecision,
  playerIdsFieldDecoder,
  type PlayerNameDecision,
  type PlayerNamesDecision,
} from "../semantics/players";
import type { DecisionTurn } from "../turn";

export async function getVotes(turn: DecisionTurn): Promise<
  StrategicDecisionMetadata & {
    empowerTarget: UUID;
    thinking?: string;
    reasoningContext?: string;
  }
> {
  const { ctx } = turn;

  // Empower is always cast for another living player — never self.
  const others = ctx.alivePlayers.filter((p) => p.id !== turn.id);
  const legalEmpowerNames = others.map((p) => p.name);

  const prompt =
    turn.userPrompt() +
    `
## Your Task
Cast your empower vote for this round.

**EMPOWER vote**: Who should choose tonight's round format from the two formats House will offer, and break any format exit tie?
- Empower **someone else**: an ally, a predictable chooser, or a deal partner.
- **Do not empower yourself.** Self-empower is illegal. Your name is not a legal target.
- Optimize for *who* holds the chooser seat — not for a format manifesto.
- Empowerment is not immunity: the Empowered contestant can still exit under the locked format.

**RULE**: This is a single empower vote for one player. The ballot carries no conditions. No one has won empowerment yet, and no format is locked. If the House offers a choice of formats, the empowered player chooses alone, without any group discussion after the vote.

**Legal empower names (exact spelling; other remaining contestants only — not you):** ${legalEmpowerNames.join(", ")}

Return the cast_votes JSON response. The empower field must be exactly one name from the legal list above.`;

  const result = await turn.decide<PlayerNameDecision<"empower">, PlayerIdDecision<"empower">>(
    prompt,
    buildCastVotesTool(legalEmpowerNames),
    playerIdFieldDecoder("vote", "empower", others, (value) =>
      requireExactPlayerName(value.empower, others, "empower"),
    ),
  );

  const empowerTarget = result.empower;
  const metadata = turn.metadata(result);
  return {
    empowerTarget,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}

export async function getEmpowerRevote(
  turn: DecisionTurn,
  tiedCandidates: UUID[],
  originalVote: { empowerTarget: UUID },
): Promise<EmpowerRevoteAction> {
  const { ctx } = turn;

  const tiedPlayers = tiedCandidates
    .map((id) => ctx.alivePlayers.find((player) => player.id === id))
    .filter((player): player is { id: UUID; name: string } => player !== undefined);
  if (tiedPlayers.length === 0) throw new Error("No eligible revote target available");

  const originalEmpowerName =
    ctx.alivePlayers.find((player) => player.id === originalVote.empowerTarget)?.name ?? originalVote.empowerTarget;

  // EXPOSE REMOVED: revote prompt no longer mentions a locked expose ballot.
  const prompt =
    turn.userPrompt() +
    `
## Empower Revote
This is NOT a new normal vote. You already cast your Round ${ctx.round} empower vote:
- Original empower: ${originalEmpowerName}

Only the empower result tied.

Eligible tied empower candidates: ${tiedPlayers.map((player) => player.name).join(", ")}

Choose exactly one eligible tied candidate to empower. If this revote is still tied, the wheel randomly chooses the empowered player from the still-tied candidates.

Return the cast_empower_revote JSON response. Return only an empower target from the eligible tied candidates.`;

  const result = await turn.decide<PlayerNameDecision<"empower">, PlayerIdDecision<"empower">>(
    prompt,
    TOOL_EMPOWER_REVOTE,
    playerIdFieldDecoder("empower-revote", "empower", tiedPlayers, (value) =>
      requireExactPlayerName(value.empower, tiedPlayers, "empower"),
    ),
  );

  const metadata = turn.metadata(result);
  return {
    empowerTarget: result.empower,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}

export async function getCandidateSelection(
  turn: DecisionTurn,
  request: CandidateChoiceRequest,
): Promise<CandidateSelectionDecision> {
  const { ctx } = turn;

  if (request.requiredCount <= 0) {
    return { selectedCandidateIds: [], thinking: "No unresolved candidate slots.", reasoningContext: undefined };
  }

  const eligiblePlayers = request.eligibleCandidateIds
    .map((id) => ctx.alivePlayers.find((player) => player.id === id))
    .filter((player): player is { id: UUID; name: string } => player !== undefined);
  const lockedNames = request.lockedCandidateIds.map(
    (id) => ctx.alivePlayers.find((player) => player.id === id)?.name ?? id,
  );

  const prompt =
    turn.userPrompt() +
    `
## Private Council Candidate Selection
The Vote is locked and you are empowered. Expose votes did not fully lock both Council candidate slots.

Locked candidates already set by expose votes: ${lockedNames.length > 0 ? lockedNames.join(", ") : "none"}
Eligible choices for the unresolved slot${request.requiredCount === 1 ? "" : "s"}: ${eligiblePlayers.map((player) => player.name).join(", ")}
Required selections: ${request.requiredCount}
Resolution mode: ${request.mode}
${request.fallbackReason ? `Fallback context: ${request.fallbackReason}` : ""}

Choose exactly ${request.requiredCount} player${request.requiredCount === 1 ? "" : "s"} from the eligible list. This is a private producer/debug decision, not public speech. Own the strategic debt: who will blame you, who may owe you, and what vote receipt supports the choice.

Return the select_council_candidates JSON response.`;

  const result = await turn.decide<PlayerNamesDecision<"candidates">, PlayerIdsDecision<"candidates">>(
    prompt,
    TOOL_CANDIDATE_SELECTION,
    playerIdsFieldDecoder("candidate-selection", "candidates", eligiblePlayers, request.requiredCount, (value) =>
      requireExactUniquePlayerNames(value.candidates, eligiblePlayers, request.requiredCount, "candidates"),
    ),
  );
  const selectedCandidateIds = result.candidates;
  const metadata = turn.metadata(result);
  return {
    selectedCandidateIds,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}
