import type { AgentResponse } from "../../game-runner.types";
import { ProviderUnavailableError } from "../../provider-execution";
import type { UUID } from "../../types";
import { providerAbsentResponse } from "../failures";
import { TOOL_SEND_ROOM_MESSAGE, TOOL_SEND_WHISPERS } from "../schemas/social";
import { agentToolSemanticDecoder } from "../semantics/decoder";
import { normalizeStrategicDecisionMetadata, requireTalkOrPass } from "../semantics/fields";
import { whisperDecoder } from "../semantics/whispers";
import type { DecisionTurn } from "../turn";

export async function getWhispers(turn: DecisionTurn): Promise<Array<{ to: UUID[]; text: string }>> {
  const { ctx } = turn;

  const otherPlayers = ctx.alivePlayers.filter((p) => p.id !== turn.id);
  if (otherPlayers.length === 0) return [];

  const prompt =
    turn.userPrompt() +
    `
## Your Task
Decide who to send private whispers to and what to say. You can whisper to 1-3 players.
Use whispers to build alliances, gather intelligence, or plant seeds of suspicion.

Available players: ${otherPlayers.map((p) => p.name).join(", ")}

Return the send_whispers JSON response to submit your whisper messages. Use player NAMES (not IDs).`;

  try {
    const result = await turn.decide(prompt, TOOL_SEND_WHISPERS, whisperDecoder(otherPlayers));

    return result.whispers;
  } catch (err) {
    if (!(err instanceof ProviderUnavailableError)) throw err;
    console.warn(
      `[agent-fallback] agent="${turn.name}" round=${ctx.round} method=getWhispers error="${err instanceof Error ? err.message : err}" fallback=[]`,
    );
    return [];
  }
}

export async function sendRoomMessage(
  turn: DecisionTurn,
  roomMates: string[],
  conversationHistory?: Array<{ from: string; text: string }>,
): Promise<AgentResponse | null> {
  const otherRoomMates = roomMates.filter((name) => name !== turn.name);
  if (otherRoomMates.length === 0) return null;
  const history = conversationHistory ?? [];
  const isFirstMessage = history.length === 0;

  const historyText =
    history.length > 0
      ? `\n## Conversation So Far\n${history.map((m) => `${m.from}: "${m.text}"`).join("\n")}\n`
      : "";

  const prompt =
    turn.userPrompt() +
    `
## Your Task
You're in a private room with ${roomMates.join(", ")}. Nobody outside the room can hear you — but the audience is watching.
${historyText}
${
  isFirstMessage
    ? `This is the start of this room beat. Open with something strategic for the group.`
    : `Continue the conversation. You can respond to the room, steer the discussion, or PASS if you're done talking.`
}

Craft your message carefully:
- Build or test an alliance
- Share intelligence (real or fabricated)
- Plant seeds of doubt about other players
- Probe for information about their plans
- Form specific plans you can execute together in later public phases, the empower vote, or locked-format actions

Think ahead: what will this room DO after this conversation? Agree on a target, a signal, an empower ballot, a contingent format branch, or a story to tell publicly. Plans that carry into later phases are more powerful than vague promises.

Keep it to 1-3 sentences. Make every word count.
${!isFirstMessage ? `\nIf you have nothing more to say, use pass: true to end your side of the conversation.\nThe room closes when BOTH of you pass consecutively.` : ""}

Return the send_room_message JSON response to send your message${!isFirstMessage ? " or pass" : ""}.`;

  try {
    const result = await turn.decide<{
      thinking?: string;
      message?: string;
      pass?: boolean;
      reasoningContext?: string;
    }>(
      prompt,
      TOOL_SEND_ROOM_MESSAGE,
      agentToolSemanticDecoder("room-message", (value) => requireTalkOrPass(value.message, value.pass, "pass")),
    );
    if (result.pass) return null;
    const msg = result.message?.trim();
    if (!msg) return null;
    return {
      thinking: result.thinking ?? "",
      message: msg,
      reasoningContext: result.reasoningContext,
      ...normalizeStrategicDecisionMetadata(result),
    };
  } catch (error) {
    if (error instanceof ProviderUnavailableError) {
      return providerAbsentResponse(error);
    }
    throw error;
  }
}
