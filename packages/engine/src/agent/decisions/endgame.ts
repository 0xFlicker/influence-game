import type {
  AgentCallOptions,
  AgentResponse,
  PhaseContext,
  StrategicDecisionMetadata,
  TargetDecision,
} from "../../game-runner.types";
import type { UUID } from "../../types";
import { ENDGAME_PERSONALITY_HINTS, JURY_VOTING_CRITERIA } from "../prompts/personalities";
import {
  TOOL_ASK_JURY_QUESTION,
  TOOL_ELIMINATION_VOTE,
  TOOL_JURY_VOTE,
  TOOL_MAKE_ACCUSATION,
} from "../schemas/endgame";
import { firstSemanticIssue, requireExactPlayerName, requireNonEmptyString } from "../semantics/fields";
import {
  targetDecoder,
  type PlayerIdDecision,
  playerIdFieldDecoder,
  type PlayerNameDecision,
} from "../semantics/players";
import type { DecisionTurn } from "../turn";

export async function getPlea(turn: DecisionTurn, options?: AgentCallOptions): Promise<AgentResponse> {
  const prompt =
    turn.userPrompt() +
    `
## THE RECKONING — Public Plea
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

Only 4 players remain. You must make a public plea to the group: why should YOU stay in the game?
Address the other players directly. Reference your alliances, your gameplay, your trustworthiness.

Keep it to 2-3 sentences. Make it compelling.`;

  return turn.speak(prompt, "plea", options?.signal);
}

export async function getEndgameEliminationVote(
  turn: DecisionTurn,
  options?: AgentCallOptions,
): Promise<TargetDecision> {
  const { ctx } = turn;

  const others = ctx.alivePlayers.filter((p) => p.id !== turn.id);
  const stage = ctx.endgameStage ?? "reckoning";
  const stageName = stage === "reckoning" ? "THE RECKONING" : "THE TRIBUNAL";
  const traceAction = options?.traceAction ?? "elimination-vote";

  const prompt =
    turn.userPrompt() +
    `
## ${stageName} — Exit Vote
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

This is a direct exit vote: pick who should leave.

Available players: ${others.map((p) => p.name).join(", ")}

Who should exit? Consider everything that has happened in the game.

Return the exit_vote JSON response to cast your vote.`;

  const result = await turn.decide(
    prompt,
    TOOL_ELIMINATION_VOTE,
    targetDecoder(traceAction, others, "eliminate"),
    options?.signal,
  );
  const metadata = turn.metadata(result);
  return {
    target: result.eliminate,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}

export async function getAccusation(
  turn: DecisionTurn,
  options?: AgentCallOptions,
): Promise<
  StrategicDecisionMetadata & { targetId: UUID; text: string; thinking?: string; reasoningContext?: string }
> {
  const { ctx } = turn;

  const others = ctx.alivePlayers.filter((p) => p.id !== turn.id);

  const prompt =
    turn.userPrompt() +
    `
## THE TRIBUNAL — Accusation
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

Only 3 contestants remain. You must publicly accuse ONE other contestant: who and why they should exit.
In the accusation you say aloud, use the name you chose in target near the start. Speak directly to that contestant using “you.”
Be specific — reference their gameplay, betrayals, or strategies.

Available players: ${others.map((p) => p.name).join(", ")}

Return the make_accusation JSON response to submit your accusation.`;

  const result = await turn.decide<
    PlayerNameDecision<"target", { accusation: string }>,
    PlayerIdDecision<"target", { accusation: string }>
  >(
    prompt,
    TOOL_MAKE_ACCUSATION,
    playerIdFieldDecoder("accusation", "target", others, (value) =>
      firstSemanticIssue(
        requireExactPlayerName(value.target, others, "target"),
        requireNonEmptyString(value.accusation, "accusation"),
      ),
    ),
    options?.signal,
  );
  const metadata = turn.metadata(result);
  return {
    targetId: result.target,
    text: result.accusation.trim(),
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}

export async function getDefense(
  turn: DecisionTurn,
  accusation: string,
  accuserName: string,
  options?: AgentCallOptions,
): Promise<AgentResponse> {
  const prompt =
    turn.userPrompt() +
    `
## THE TRIBUNAL — Defense
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

${accuserName} has accused you: "${accusation}"

Defend yourself publicly. Rebut the accusation, redirect blame, or appeal to the group.

Keep it to 2-3 sentences.`;

  return turn.speak(prompt, "tribunal-defense", options?.signal);
}

export async function getOpeningStatement(turn: DecisionTurn, options?: AgentCallOptions): Promise<AgentResponse> {
  const { ctx } = turn;

  const juryNames = ctx.jury?.map((j) => j.playerName).join(", ") ?? "the jury";

  const prompt =
    turn.userPrompt() +
    `
## THE JUDGMENT — Opening Statement
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

You are one of the TWO FINALISTS. Address the jury (${juryNames}) and make your case for why YOU should win.
Reference your gameplay, your alliances, your strategic moves throughout the game.

Keep it to 3-4 sentences. Make it powerful.`;

  return turn.speak(prompt, "opening-statement", options?.signal);
}

export async function getJuryQuestion(
  turn: DecisionTurn,
  finalistIds: [UUID, UUID],
  options?: AgentCallOptions,
): Promise<{ targetFinalistId: UUID; question: string; thinking?: string; reasoningContext?: string }> {
  const { ctx } = turn;

  const [finalistId0, finalistId1] = finalistIds;
  const finalist0 = ctx.alivePlayers.find((p) => p.id === finalistId0) ?? { id: finalistId0, name: finalistId0 };
  const finalist1 = ctx.alivePlayers.find((p) => p.id === finalistId1) ?? { id: finalistId1, name: finalistId1 };
  const finalists = [finalist0, finalist1];

  const questionContext: PhaseContext = { ...ctx, judgmentQuestionHistoryMode: "questions_only" };

  const prompt =
    turn.userPrompt(questionContext) +
    `
## THE JUDGMENT — Jury Question
You have exited and are now a JUROR. You get to ask ONE question to ONE finalist.

Finalists:
1. ${finalist0.name}
2. ${finalist1.name}

Choose one finalist in target. In the question you say aloud, use that finalist's name near the start and address them as “you.” Make the question clear to someone who only hears you speak.
Ask a pointed, revealing question. You want to know who truly deserves to win.
If prior Judgment questions are listed, ask from a distinct angle rather than repeating the same deal, betrayal, contingency, or accountability frame.

Return the ask_jury_question JSON response to submit your question.`;

  const result = await turn.decide<
    PlayerNameDecision<"target", { question: string }>,
    PlayerIdDecision<"target", { question: string }>
  >(
    prompt,
    TOOL_ASK_JURY_QUESTION,
    playerIdFieldDecoder("jury-question", "target", finalists, (value) =>
      firstSemanticIssue(
        requireExactPlayerName(value.target, finalists, "target"),
        requireNonEmptyString(value.question, "question"),
      ),
    ),
    options?.signal,
  );
  return {
    targetFinalistId: result.target,
    question: result.question.trim(),
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
  };
}

export async function getJuryAnswer(
  turn: DecisionTurn,
  question: string,
  jurorName: string,
  options?: AgentCallOptions,
): Promise<AgentResponse> {
  const prompt =
    turn.userPrompt() +
    `
## THE JUDGMENT — Answer Jury Question
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

You are a FINALIST. ${jurorName} asks you: "${question}"

Answer honestly and persuasively. This juror will vote for the winner — make your case.

Keep it to 2-3 sentences.`;

  return turn.speak(prompt, "jury-answer", options?.signal);
}

export async function getClosingArgument(turn: DecisionTurn, options?: AgentCallOptions): Promise<AgentResponse> {
  const { ctx } = turn;

  const eliminationSummary = turn.allPlayers
    .filter((p) => !ctx.alivePlayers.some((ap) => ap.id === p.id) && p.id !== turn.id)
    .map((p) => p.name)
    .join(", ");

  const prompt =
    turn.userPrompt() +
    `
## THE JUDGMENT — Closing Argument
${ENDGAME_PERSONALITY_HINTS[turn.personality]}

This is your FINAL statement to the jury before they vote. Make it count.

You MUST reference at least TWO specific events from this game — for example: a vote you cast, a contestant you protected or sent out, a promise you kept or broke, a betrayal you navigated, or an alliance you built. Cite names and round context where possible.

Exited contestants (potential reference points): ${eliminationSummary || "none"}

Keep it to 2-3 sentences.`;

  return turn.speak(prompt, "closing-argument", options?.signal);
}

export async function getJuryVote(
  turn: DecisionTurn,
  finalistIds: [UUID, UUID],
  options?: AgentCallOptions,
): Promise<TargetDecision> {
  const { ctx } = turn;

  const [finalistId0, finalistId1] = finalistIds;
  const finalist0 = ctx.alivePlayers.find((p) => p.id === finalistId0) ?? { id: finalistId0, name: finalistId0 };
  const finalist1 = ctx.alivePlayers.find((p) => p.id === finalistId1) ?? { id: finalistId1, name: finalistId1 };
  const finalists = [finalist0, finalist1];

  const prompt =
    turn.userPrompt() +
    `
## THE JUDGMENT — Jury Vote
You are a JUROR. After hearing opening statements, Q&A, and closing arguments, cast your vote.

Finalists:
1. ${finalist0.name}
2. ${finalist1.name}

Who deserves to WIN the game?

${JURY_VOTING_CRITERIA[turn.personality]}

Consider their gameplay, their answers to the jury, and the full arc of the game.

Return the jury_vote JSON response to cast your vote.`;

  const result = await turn.decide<PlayerNameDecision<"winner">, PlayerIdDecision<"winner">>(
    prompt,
    TOOL_JURY_VOTE,
    playerIdFieldDecoder("jury-vote", "winner", finalists, (value) =>
      requireExactPlayerName(value.winner, finalists, "winner"),
    ),
    options?.signal,
  );
  const metadata = turn.metadata(result);
  return {
    target: result.winner,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
}
