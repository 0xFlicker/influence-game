import { buildDiaryFormatContext } from "../../diary-format-context";
import { displayNameForFormat, getFormatRegistration } from "../../formats";
import type { AgentCallOptions, AgentResponse, EliminationVoteDisclosure } from "../../game-runner.types";
import { ProviderUnavailableError } from "../../provider-execution";
import { Phase } from "../../types";
import { isAbortError, providerAbsentResponse } from "../failures";
import { DIARY_EMOTIONAL_RANGE } from "../prompts/personalities";
import { TOOL_ELIMINATION_MESSAGE } from "../schemas/endgame";
import { agentToolSemanticDecoder } from "../semantics/decoder";
import { normalizeRequiredString, requireNonEmptyString } from "../semantics/fields";
import type { DecisionTurn } from "../turn";

function formatEliminationVoteDisclosure(disclosure: EliminationVoteDisclosure): string {
  switch (disclosure.visibility) {
    case "public":
      return [
        "This vote was public.",
        `You received ${disclosure.votesReceived} ${disclosure.votesReceived === 1 ? "vote" : "votes"} from: ${disclosure.voterNames.join(", ") || "no one"}.`,
      ].join("\n");
    case "sealed":
      return [
        "This vote was sealed.",
        `You received ${disclosure.votesReceived} ${disclosure.votesReceived === 1 ? "vote" : "votes"}.`,
        disclosure.savesReceived !== undefined
          ? `Sealed count detail: ${disclosure.savesReceived} SAVE, ${disclosure.eliminationVotesReceived ?? 0} EXIT, net ${disclosure.netScore ?? 0}.`
          : null,
        "You are not being told who cast those ballots. Do not infer or claim voter identities.",
      ]
        .filter(Boolean)
        .join("\n");
    case "none":
      return disclosure.reason === "sole_vulnerable"
        ? "No exit ballot was cast. The public Safety Bounce board left you as the sole vulnerable contestant."
        : "No exit vote was cast. You exited directly.";
  }
}

export async function getEliminationMessage(
  turn: DecisionTurn,
  options?: AgentCallOptions,
): Promise<AgentResponse> {
  const { ctx } = turn;

  const eliminationContext = ctx.eliminationContext;
  if (!ctx.isEliminated || !eliminationContext) {
    throw new Error("Elimination message requires a committed elimination and disclosure context");
  }

  const voteDetails = formatEliminationVoteDisclosure(eliminationContext.voteDisclosure);
  const eliminationDetails = [
    eliminationContext.directExecutor
      ? `- The direct exit decision came from: ${eliminationContext.directExecutor}`
      : null,
    eliminationContext.exposedBy && eliminationContext.exposedBy.length > 0
      ? `- You were exposed by: ${eliminationContext.exposedBy.join(", ")}`
      : null,
    eliminationContext.formatId
      ? `- The round format was: ${displayNameForFormat(eliminationContext.formatId)}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");
  const recentPublicMessages = ctx.publicMessages
    .slice(-8)
    .map((entry) => `${entry.from}: ${entry.text}`)
    .join("\n");
  const prompt = `## Confirmed Exit
You have EXITED the game. The result is already official and you are no longer competing.
Round: ${ctx.round}
Remaining contestants: ${ctx.alivePlayers.map((player) => player.name).join(", ") || "none"}

## Vote Disclosure
${voteDetails}
${eliminationDetails ? `\n## Other Public Exit Facts\n${eliminationDetails}\n` : ""}
${recentPublicMessages ? `\n## Recent Public Player Messages\n${recentPublicMessages}\n` : ""}

## Final Public Message
This is your FINAL public statement before you leave the game for good.
You will not get another turn, and you have no future rounds to play.
You may snap back at the people who exposed or voted out you, reveal a secret, issue a warning, say goodbye, or leave gracefully.
Do NOT discuss future strategy, future votes, or what you will do next in the game.
Return the farewell_message JSON response. Keep the public message to 1-2 sentences.`;

  try {
    const result = await turn.decide<{
      thinking?: string;
      message?: string;
      reasoningContext?: string;
    }>(
      prompt,
      TOOL_ELIMINATION_MESSAGE,
      agentToolSemanticDecoder("elimination-message", (value) => requireNonEmptyString(value.message, "message")),
      options?.signal,
    );
    const message = normalizeRequiredString(result.message);
    if (!message) {
      return {
        thinking: "",
        message: "",
        providerAbsence: { kind: "provider_exhausted", outcome: "empty_output" },
      };
    }
    return {
      thinking: result.thinking ?? "",
      message,
      reasoningContext: result.reasoningContext,
    };
  } catch (err) {
    if (options?.signal?.aborted || isAbortError(err)) throw err;
    if (err instanceof ProviderUnavailableError) {
      return providerAbsentResponse(err);
    }
    throw err;
  }
}

export async function getDiaryEntry(
  turn: DecisionTurn,
  question: string,
  sessionHistory?: Array<{ question: string; answer: string }>,
): Promise<AgentResponse> {
  const { ctx } = turn;

  const isEliminated = ctx.isEliminated === true;

  // Build conversation history context if this is a follow-up question
  const historyText =
    sessionHistory && sessionHistory.length > 0
      ? `\n## Earlier in This Session\n${sessionHistory.map((e, i) => `Q${i + 1}: "${e.question}"\nYour answer: "${e.answer}"`).join("\n\n")}\n`
      : "";

  const emotionalRange = DIARY_EMOTIONAL_RANGE[turn.personality];

  const diaryFormat = buildDiaryFormatContext(ctx);
  const diaryFormatSection = diaryFormat
    ? `\n## Diary Round Format\n${JSON.stringify(diaryFormat, null, 2)}\n`
    : "";
  const resolvedFormatGuidance =
    diaryFormat?.status === "resolved" && ctx.resolvedRoundFormatId === "vote_bomb"
      ? `\n## The Short List Reflection\n${getFormatRegistration("vote_bomb").decision.strategyGuidance}\n`
      : "";
  const prompt =
    turn.userPrompt() +
    diaryFormatSection +
    resolvedFormatGuidance +
    `
## Diary Room Interview
You're in the private diary room with The House. This is a confidential interview — only the audience can see this.
${
  isEliminated
    ? `You have EXITED the game and are now a JUROR. You are no longer an active contestant — you cannot strategize about staying in the game or making moves. Instead, reflect on the remaining contestants from an outside perspective: who do you think deserves to win, who played you, and what you see happening from the jury bench.`
    : ctx.phase === Phase.INTRODUCTION
      ? `The game is about to begin. The House wants to know your STRATEGY — how you plan to play, who you're thinking of working with, and what your approach is. Share your genuine game plan with the audience. Be specific: name players and say what you intend to do.`
      : `Be candid about your real thoughts, strategies, and feelings about the other players.`
}

## Your Emotional Range
${emotionalRange}
Show genuine emotion in your answer — the audience wants to see the REAL you, not a game-playing robot.
${historyText}
The House asks: "${question}"

${
  isEliminated
    ? `Answer from your perspective as an exited juror watching from the sidelines. Reflect on the remaining contestants, not on your own gameplay moves. Keep it to 2-4 sentences. Be entertaining for the audience.`
    : ctx.phase === Phase.INTRODUCTION
      ? `Answer with your STRATEGY going into the game. Name specific players — who interests you, who concerns you, who might you approach first? Share your game plan, not just impressions.
Keep it to 2-4 sentences. Be entertaining for the audience.`
      : `Answer the question honestly and in character. Share your genuine strategic thinking — who you trust, who you suspect, what your next moves are.
Keep it to 2-4 sentences. Be entertaining for the audience.`
}`;

  return turn.speak(prompt, "diary");
}
