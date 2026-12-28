import type {
  AgentResponse,
  PowerActionDecision,
  PowerActionOptions,
  PowerLobbyExposure,
  TargetDecision,
} from "../../game-runner.types";
import { Phase, type UUID } from "../../types";
import { TOOL_COUNCIL_VOTE, TOOL_POWER_ACTION } from "../schemas/vote";
import { targetDecoder } from "../semantics/players";
import { powerDecoder } from "../semantics/power";
import type { DecisionTurn } from "../turn";

export async function getPowerLobbyMessage(
  turn: DecisionTurn,
  candidates: [UUID, UUID],
  exposePressure: PowerLobbyExposure[],
): Promise<AgentResponse> {
  const { ctx } = turn;

  const empoweredName = ctx.alivePlayers.find((p) => p.id === ctx.empoweredId)?.name ?? "the empowered player";
  const candidateNames = candidates.map((id) => ctx.alivePlayers.find((p) => p.id === id)?.name ?? id);
  const pressureSummary = exposePressure
    .slice(0, 3)
    .map((player) => `${player.name}: ${player.score}`)
    .join(", ");
  const selfIsCandidate = candidates.includes(turn.id);
  const selfIsEmpowered = ctx.empoweredId === turn.id;

  const prompt =
    turn.userPrompt() +
    `
## Power Lobby After Vote: Accountable Leverage
The votes are locked. ${empoweredName} is empowered.
The provisional council candidates are ${candidateNames.join(" and ")}.
Top expose pressure: ${pressureSummary}.

You have one short public message before ${empoweredName} uses power. This is hard gameplay, not small talk.
${
  selfIsEmpowered
    ? `
You hold power. Publicly answer the pressure before your private final action:
- Name your current lean: "pass", "protect <contestant>", or "exit <candidate>"
- Set one condition, price, or line of accountability that could confirm or change that lean
- Make clear who will owe you, who will be exposed, or what receipt you are relying on
Do not promise more than you mean, but give the room a public standard they can judge later.`
    : `
You are not empowered. Your message MUST include all four elements:
- Address ${empoweredName} by name
- Make exactly one concrete ask: "pass", "protect <contestant>", or "exit <candidate>"
- Name the target or beneficiary of that ask
- Attach one accountability hook: a promise you will keep, a threat you will carry out, or a receipt from votes, Mingle-room conversations, or public behavior`
}
${
  selfIsCandidate
    ? `
You are under direct council pressure. In addition to the ask above, you MUST name either:
- a counter-target who should take your place, or
- a player you believe exposed you or pushed you into danger
Do not only plead for safety. Redirect pressure to a named person.`
    : ""
}

Avoid generic pleas like "trust me" or "think carefully." Make one accountable ask the room can cite later.
Keep it to 1-2 sentences.`;

  return turn.speak(prompt, "power-lobby");
}

export async function getPowerAction(
  turn: DecisionTurn,
  candidates: [UUID, UUID],
  options: PowerActionOptions = {},
): Promise<PowerActionDecision> {
  const { ctx } = turn;

  const candidateNames = candidates.map((id) => ctx.alivePlayers.find((p) => p.id === id)?.name ?? id);
  const otherAlive = ctx.alivePlayers.filter((p) => p.id !== turn.id && !candidates.includes(p.id));
  const currentPowerLobbyMessages = ctx.publicMessages.filter(
    (m) => m.phase === Phase.POWER && m.round === ctx.round,
  );
  const hasFreshPowerLobbyMessages = currentPowerLobbyMessages.length > 0;
  const freshPowerLobbyRecord = currentPowerLobbyMessages.map((m) => `- ${m.from}: ${m.text}`).join("\n");
  const shieldReplacementRequests = options.shieldReplacementRequests ?? [];
  const shieldReplacementPreview =
    shieldReplacementRequests.length > 0
      ? shieldReplacementRequests
          .map((request) => {
            const protectedName = request.protectedCandidateId
              ? (ctx.alivePlayers.find((player) => player.id === request.protectedCandidateId)?.name ??
                request.protectedCandidateId)
              : "unknown";
            const lockedNames =
              request.lockedCandidateIds
                .map((id) => ctx.alivePlayers.find((player) => player.id === id)?.name ?? id)
                .join(", ") || "none";
            const eligibleNames = request.eligibleCandidateIds
              .map((id) => ctx.alivePlayers.find((player) => player.id === id)?.name ?? id)
              .join(", ");
            return `- If you protect ${protectedName}, choose ${request.requiredCount} shieldPullUpCandidates from: ${eligibleNames}. Candidate still locked: ${lockedNames}. Mode: ${request.mode}${request.fallbackReason ? `; fallback context: ${request.fallbackReason}` : ""}.`;
          })
          .join("\n")
      : "- No Protect target currently requires an unresolved replacement choice. Return shieldPullUpCandidates as [].";

  const prompt =
    turn.userPrompt() +
    `
## You Are EMPOWERED This Round!
${hasFreshPowerLobbyMessages ? `The Power Lobby just happened this round. Recent Public Messages include the public asks, promises, threats, receipts, and any leaning or condition you stated. Treat that fresh public record as leverage: honor your stated lean/condition unless betraying it creates a stronger strategic advantage you are willing to own.` : `No fresh Power Lobby record is available for this decision. Use the vote pressure, your memory, and the current candidate list; do not treat older Power Lobby messages as current evidence.`}
${
  hasFreshPowerLobbyMessages
    ? `
Current-round Power Lobby record:
${freshPowerLobbyRecord}`
    : ""
}

You have three choices:

1. **pass** — send the two candidates to Council as-is. This is the cleanest default when a Council contest will expose alliances, force public votes, or create future betrayal evidence.
2. **protect** <any contestant> — save them from Council (they gain a shield), then swap in the next-most-exposed contestant. Use this when protection creates an accountable debt, rewards a concrete current-round promise, or forces a better counter-target into danger.
3. **exit** "${candidateNames[0]}" or "${candidateNames[1]}" — send them out immediately and skip Council. This is a high-debt veto, not the default. Use it only when the target is an immediate threat and the current-round record gives you strong evidence, consensus, or a promise worth owning publicly.

Council candidates: ${candidateNames.join(" and ")}
Other remaining contestants: ${otherAlive.map((p) => p.name).join(", ")}

## Protect Replacement Preview
${shieldReplacementPreview}

When you choose Protect, reason about both parts together: who receives the shield and, if the protected player is a current Council candidate with an unresolved replacement slot, who gets pulled up in their place. If the replacement comes from all-player fallback, treat that player as fallback risk rather than vote-derived exposed risk. If your chosen Protect target is not listed above, return shieldPullUpCandidates as [].

Anti-repeat power guidance:
- Do not protect an ally you already protected unless this round's Power Lobby creates a new public receipt.
- exit is gated by fresh current-round Power Lobby evidence against that exact candidate.
- If you break from your public Power Lobby record, your hidden thinking MUST cite the speaker and evidence from this round's Power Lobby.
- When the lobby record conflicts, when council would expose useful public votes, or when you lack a fresh receipt, prefer pass.

Before deciding, consider what future debt or backlash your action creates. Prefer pass or protect when they create a callable ally, a sharper council fight, or a betrayal hook for later.
Return the use_power JSON response to declare your final hidden action.`;

  const result = await turn.decide(
    prompt,
    TOOL_POWER_ACTION,
    powerDecoder(ctx.alivePlayers, candidates, shieldReplacementRequests),
  );

  const validAction = result.action;
  const targetId = result.targetId;
  const shieldPullUpCandidateIds = result.shieldPullUpCandidateIds;
  const metadata = turn.metadata(result);
  return {
    action: validAction,
    target: targetId,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
    ...(shieldPullUpCandidateIds.length > 0 ? { shieldPullUpCandidateIds } : {}),
  };
}

export async function getCouncilVote(turn: DecisionTurn, candidates: [UUID, UUID]): Promise<TargetDecision> {
  const { ctx } = turn;

  const [c1, c2] = candidates;
  const c1Name = ctx.alivePlayers.find((p) => p.id === c1)?.name ?? c1;
  const c2Name = ctx.alivePlayers.find((p) => p.id === c2)?.name ?? c2;
  const isEmpowered = ctx.empoweredId === turn.id;

  const prompt =
    turn.userPrompt() +
    `
## Council Vote
${isEmpowered ? "The normal Council vote is tied. You are the EMPOWERED contestant, so this prompt is only for the required TIEBREAKER." : "Vote for one of the two Council candidates to exit."}
This is not the standard empower vote. The only choice is which current Council candidate should leave.

Candidates:
1. ${c1Name}
2. ${c2Name}

Who should exit? Consider your alliances, threats, and long-term strategy.

Return the council_vote JSON response to cast your vote.`;

  const councilCandidates = [
    { id: c1, name: c1Name },
    { id: c2, name: c2Name },
  ];
  const result = await turn.decide(
    prompt,
    TOOL_COUNCIL_VOTE,
    targetDecoder("council-vote", councilCandidates, "eliminate"),
  );
  const metadata = turn.metadata(result);
  return {
    target: result.eliminate,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}
