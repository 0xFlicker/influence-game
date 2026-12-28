import type { PhaseContext } from "../../game-runner.types";
import type { ModelInvocationMessage } from "../../model-invocation";
import { PERFORMANCE_CUE_GUIDANCE } from "../../performance-cue";
import { assertVisualAnchors, latestSceneCues, visualRoomForPhase } from "../../visual-mode";
import type { AgentSeat } from "../continuity";
import type { ActionPolicy } from "../policy";
import type { TurnRequestOptions } from "../turn";

const SHORT_DIALOGUE_DRIVER = `# CONSTITUTION.md
You are playing for yourself, among other people. Speak naturally and briefly within the stated byte allowance; it applies only to spoken text. Answer, clarify, negotiate, reassure, joke, or reconsider when useful. New facts are not required. Do not repeat settled points just to keep talking. Passing privately is a valid choice when you prefer to listen or have nothing useful to add. Preserve all required structured fields.`;

export function buildPlayerShortIdMaps(
  seat: AgentSeat,
  ctx?: PhaseContext,
): {
  toShortId: Map<string, string>;
  toCanonicalId: Map<string, string>;
} {
  const candidates: string[] = [];
  const pushCandidate = (id: string | null | undefined) => {
    if (id && !candidates.includes(id)) candidates.push(id);
  };
  for (const player of seat.allPlayers) pushCandidate(player.id);
  if (ctx) {
    for (const player of ctx.alivePlayers) pushCandidate(player.id);
    for (const juror of ctx.jury ?? []) pushCandidate(juror.playerId);
    if (ctx.conversation) {
      for (const participant of ctx.conversation.participants) pushCandidate(participant.id);
      for (const recipientId of ctx.conversation.legalRecipientIds) pushCandidate(recipientId);
    }
  }
  pushCandidate(seat.id);

  const toShortId = new Map<string, string>();
  const toCanonicalId = new Map<string, string>();
  for (const canonicalId of candidates) {
    const normalized = canonicalId.trim().toLowerCase();
    if (/^p\d+$/.test(normalized) && !toCanonicalId.has(normalized)) {
      toShortId.set(canonicalId, normalized);
      toCanonicalId.set(normalized, canonicalId);
    }
  }
  let nextOrdinal = 1;
  for (const canonicalId of candidates) {
    if (toShortId.has(canonicalId)) continue;
    while (toCanonicalId.has(`p${nextOrdinal}`)) {
      nextOrdinal += 1;
    }
    const shortId = `p${nextOrdinal}`;
    toShortId.set(canonicalId, shortId);
    toCanonicalId.set(shortId, canonicalId);
    nextOrdinal += 1;
  }
  return { toShortId, toCanonicalId };
}

/** Validate scene membership before sending optional scene images or canonical text. */
export function visiblePerformance(ctx: PhaseContext, action: string, policy: ActionPolicy) {
  let visual = ctx.visual;
  if (visual?.room) {
    const roomId =
      action === "alliance-huddle-turn"
        ? visual.room.scene.roomId
        : policy.visualRoom
          ? visualRoomForPhase(ctx.phase, ctx.currentRoomId, ctx.endgameStage)
          : null;
    if (!roomId) {
      visual = { performanceInstructions: visual.performanceInstructions };
    } else {
      const scene = visual.room.scene;
      if (scene.roomId !== roomId || !scene.participantIds.includes(ctx.selfId))
        throw new Error("Visual context does not match the agent's room");
      const visibleIds = roomId.startsWith("mingle-")
        ? ctx.alivePlayers.filter((player) => ctx.roomMates?.includes(player.name)).map((player) => player.id)
        : [
            ...ctx.alivePlayers.map((player) => player.id),
            ...(roomId === "finals" ? (ctx.jury ?? []).map((member) => member.playerId) : []),
          ];
      if (scene.participantIds.some((id) => !visibleIds.includes(id)))
        throw new Error("Visual scene includes an occupant outside the agent's visible audience");
      const pictured = scene.visibleParticipantIds ?? scene.participantIds;
      if (pictured.some((id) => !scene.participantIds.includes(id)))
        throw new Error("Pictured identities must belong to the canonical room");
      assertVisualAnchors(scene.anchors, pictured);
      visual = { ...visual, room: { scene, cues: latestSceneCues(scene, visual.room.cues) } };
    }
  }
  return visual;
}

function performanceMessage(
  seat: AgentSeat,
  phaseContext: PhaseContext,
  visual: NonNullable<PhaseContext["visual"]>,
): ModelInvocationMessage {
  const { toShortId } = buildPlayerShortIdMaps(seat, phaseContext);
  const shortIdFor = (id: string) => toShortId.get(id) ?? id;
  const participantIds = (ids: readonly string[]) => JSON.stringify(ids.map(shortIdFor));
  const cues = (items: readonly { playerId: string }[]) =>
    JSON.stringify(items.map((cue) => ({ ...cue, playerId: shortIdFor(cue.playerId) })));

  const { observableRoom, room } = visual;
  const direction = `${PERFORMANCE_CUE_GUIDANCE}\nCharacter performance instructions (character-authored direction): ${visual.performanceInstructions}`;
  const lines = [direction];
  if (observableRoom) {
    lines.push(
      `Canonical room participants: ${participantIds(observableRoom.participantIds)}. Latest observable cues: ${cues(observableRoom.cues)}`,
    );
  }
  if (!room) return { role: "user", content: lines.join("\n") };

  const { scene } = room;
  const pictured = scene.visibleParticipantIds ?? scene.participantIds;
  const outsideView = scene.participantIds.filter((id) => !pictured.includes(id));
  const labels = scene.anchors.map(({ playerId, label }) => ({ playerId: shortIdFor(playerId), label }));
  const roomCues = `Your player ID: ${shortIdFor(seat.id)}. Latest observable room cues: ${cues(room.cues)}`;
  lines.push(
    [
      `Current scene: ${scene.id}. This image shows one camera view of your room.`,
      `Visible people: ${participantIds(pictured)}.`,
      `People in this room outside this view or missing from the picture: ${participantIds(outsideView)}.`,
      "Absence from the picture does not mean absence from the room.",
      `Number labels: ${JSON.stringify(labels)}.`,
      roomCues,
    ].join(" "),
  );
  return {
    role: "user",
    content: lines.join("\n"),
    imageTextContext: `${direction}\nCanonical room participants: ${participantIds(scene.participantIds)}. ${roomCues}. Scene images are not supplied to this model.`,
    images: [{ url: scene.annotatedImageUrl, detail: "high" }],
  };
}

/** Apply dialogue and visual guidance once, preserving the stable prompt prefix. */
export function buildInvocationMessages(
  seat: AgentSeat,
  messages: readonly ModelInvocationMessage[],
  options: TurnRequestOptions,
): ModelInvocationMessage[] {
  const result = [...messages];
  if (options.visual) result.push(performanceMessage(seat, options.phaseContext, options.visual));
  // Keep the stable prefix/cache key intact. This is guidance for dialogue only,
  // not a completion budget or a guarantee that the provider never caches this tail.
  // Append within the last user message to retain the existing native request shape.
  if (options.policy.shortDialogue) {
    const lastMessage = result.at(-1);
    if (lastMessage?.role !== "user" || typeof lastMessage.content !== "string") {
      throw new Error("Conversational dialogue requires a final user message.");
    }
    result[result.length - 1] = {
      ...lastMessage,
      content: `${lastMessage.content.trimEnd()}\n\n${SHORT_DIALOGUE_DRIVER}`,
      ...(lastMessage.imageTextContext !== undefined && {
        imageTextContext: `${lastMessage.imageTextContext.trimEnd()}\n\n${SHORT_DIALOGUE_DRIVER}`,
      }),
    };
  }
  return result;
}
