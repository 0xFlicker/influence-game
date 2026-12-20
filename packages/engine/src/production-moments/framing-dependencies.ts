/**
 * Shared presentation framing-dependency helpers consumed by both the web replay
 * renderer and the API render-order media allowlist so viewer/export framing and
 * frozen job capabilities stay in strict lockstep.
 */

export interface SafetyBounceLobbySceneCandidate {
  id: string;
  roomId: string;
  afterDialogueSequence: number;
  version: number;
  participantIds: readonly string[];
}

export interface SafetyBounceLobbyMessageLike {
  round: number;
  phase: string;
  entrySequence?: number;
  visualScene?: { id: string } | null;
}

/**
 * Resolve the preceding lobby visual scene reused by a Safety Bounce aggregate cue,
 * strictly within the round's accepted dialogue prefix and matching participant roster.
 */
export function selectSafetyBounceLobbyScene<T extends SafetyBounceLobbySceneCandidate>(input: {
  round: number;
  participants: readonly string[];
  priorMessages: readonly SafetyBounceLobbyMessageLike[];
  bindings?: Readonly<Record<string, string>> | null;
  scenes: readonly T[];
}): T | null {
  const lobbyMessages = input.priorMessages.filter(
    (message) => message.round === input.round && message.phase === "LOBBY" && message.entrySequence !== undefined,
  );
  const lastLobby = lobbyMessages.toSorted((a, b) => b.entrySequence! - a.entrySequence!)[0];
  if (!lastLobby || lastLobby.entrySequence === undefined) return null;
  const boundId = input.bindings?.[String(lastLobby.entrySequence)] ?? lastLobby.visualScene?.id;
  const candidates = input.scenes.filter(
    (scene) =>
      scene.roomId === "lobby"
      && scene.afterDialogueSequence < lastLobby.entrySequence!
      && scene.participantIds.length === input.participants.length
      && input.participants.every((id) => scene.participantIds.includes(id)),
  );
  const selected = boundId
    ? candidates.find((scene) => scene.id === boundId)
    : candidates.toSorted((a, b) => b.afterDialogueSequence - a.afterDialogueSequence || b.version - a.version)[0];
  return selected ?? null;
}

export interface WerewolfEntryFramingLike {
  kind: string;
  purpose?: string;
  audience?: string;
  actorId?: string;
  speakerId?: string;
  text?: string | null;
  contribution?: {
    actorId?: string;
    text?: string | null;
  };
  result?: { ballots?: readonly unknown[] };
}

export interface WerewolfFramingPlayerLike {
  id: string;
  alive?: boolean;
  role?: string | null;
}

/**
 * True when the first rendered cue for a Werewolf cursor is a ballot/vote framing shot
 * (`cue.ballot` truthy in `werewolfMomentCues`). Thinking shots framed by a ballot cursor
 * render on the voting set and explicitly drop any village/night scene image (`scene: null`).
 */
export function werewolfCursorFirstCueIsBallot(entry: WerewolfEntryFramingLike | null | undefined): boolean {
  if (!entry) return false;
  if (entry.kind === "ballot") return true;
  if (entry.kind === "vote" && Array.isArray(entry.result?.ballots) && entry.result.ballots.length > 0) {
    return true;
  }
  return false;
}

/**
 * True when a Werewolf thought-only shot (`thinkingPicture`) retains the framing cursor's
 * visual scene (`win.media[wm.mediaKey]`). Ballot cursors drop the scene in favor of voting framing.
 */
export function werewolfThoughtRetainsScene(entry: WerewolfEntryFramingLike | null | undefined): boolean {
  return !werewolfCursorFirstCueIsBallot(entry);
}

/** Resolve the spoken actor ID for a Werewolf entry (null when silent/House-spoken). */
export function werewolfSpokenActorId(entry: WerewolfEntryFramingLike | null | undefined): string | null {
  if (!entry) return null;
  if (entry.kind === "discussion") {
    return entry.contribution?.text !== null && entry.contribution?.text !== undefined && typeof entry.contribution.actorId === "string"
      ? entry.contribution.actorId
      : null;
  }
  if (entry.kind === "conversation" || entry.kind === "proposal" || entry.kind === "speech") {
    if (entry.text === null || entry.text === undefined) return null;
    return typeof entry.actorId === "string"
      ? entry.actorId
      : typeof entry.speakerId === "string"
        ? entry.speakerId
        : null;
  }
  return null;
}

/**
 * True when a Werewolf thought-only shot framed by `cursor` inherits the cursor's first-pack
 * wolf transformation entrance (`wolfForms` + transforming wolf portraits), matching
 * `bindWerewolfProductionPresentation` and `werewolfMomentCues`.
 */
export function werewolfThoughtRetainsTransformation(input: {
  thoughtCursor: number;
  frameCursor: number;
  thoughtActorId: string;
  entry: WerewolfEntryFramingLike | null | undefined;
  hasNightAction?: boolean;
  transformWolfIds?: readonly string[];
}): boolean {
  if (input.frameCursor !== input.thoughtCursor) return false;
  if (input.hasNightAction) return false;
  if (!input.transformWolfIds || input.transformWolfIds.length === 0) return false;
  if (!input.entry || werewolfCursorFirstCueIsBallot(input.entry)) return false;
  return werewolfSpokenActorId(input.entry) === input.thoughtActorId;
}

/**
 * Shared participant selection for Werewolf portrait-room framing (consumed by both
 * `werewolfPortraitRoom` in the renderer and the API render-order media allowlist).
 * Returns `null` when the cue does not render a portrait room (e.g., ballots, night actions,
 * solo retrospectives, silent passes, or solo-wolf pack turns).
 */
export function werewolfPortraitRoomParticipantIds(input: {
  entry: WerewolfEntryFramingLike | null | undefined;
  players: readonly WerewolfFramingPlayerLike[];
  hasBallot?: boolean;
  hasNightAction?: boolean;
}): string[] | null {
  const { entry, players } = input;
  if (!entry || input.hasBallot || input.hasNightAction || werewolfCursorFirstCueIsBallot(entry)) return null;
  if (entry.kind === "speech" && entry.purpose === "retrospective") return null;
  const actorId = werewolfSpokenActorId(entry);
  if (!actorId || !players.some((player) => player.id === actorId)) return null;
  const pack = entry.kind === "proposal" || (entry.kind === "speech" && entry.audience === "pack");
  if (!(entry.kind === "discussion" || entry.kind === "conversation" || entry.kind === "proposal" || (entry.kind === "speech" && pack))) {
    return null;
  }
  if (pack) {
    const aliveWolves = players.filter((player) => player.alive && player.role === "werewolf");
    if (aliveWolves.length <= 1) return null;
    return aliveWolves.map((player) => player.id);
  }
  return players.filter((player) => player.alive).map((player) => player.id);
}

export interface InfluenceTranscriptSceneLike {
  round: number;
  phase: string;
  scope?: string;
  entrySequence?: number;
  anonymous?: boolean;
  speakerPlayerId?: string | null;
  fromPlayerId?: string | null;
  toPlayerIds?: readonly string[] | null;
  allianceSession?: { memberIds?: readonly string[] } | null;
  allianceIntroduction?: unknown;
  diaryHighlight?: { playerId: string } | null;
  decisionSpeech?: unknown;
  acceptedBallot?: unknown;
  presentationPurpose?: string;
  visualScene?: { id: string } | null;
}

export interface InfluenceVisualSceneLike {
  id: string;
  roomId: string;
  afterDialogueSequence: number;
  huddleOnly?: boolean;
  participantIds: readonly string[];
}

export function isInfluenceMingleDialogue(message: Pick<InfluenceTranscriptSceneLike, "scope" | "phase">): boolean {
  return (
    message.scope === "mingle"
    || message.scope === "huddle"
    || (message.scope === "whisper" && (message.phase === "MINGLE" || message.phase === "FORMAT_MINGLE"))
  );
}

/**
 * Shared Influence transcript visual-scene binding resolution matching `visualWatchPresentation`.
 * Returns the bound/matched scene ID used by this transcript row, or `null` when the beat renders
 * as a solo portrait / portrait-room / anonymous / house beat without a visual scene image.
 */
export function resolveInfluenceTranscriptVisualSceneId(input: {
  message: InfluenceTranscriptSceneLike;
  bindings?: Readonly<Record<string, string>> | null;
  scenes: readonly InfluenceVisualSceneLike[];
  fullBodies?: Readonly<Record<string, string>> | null;
  resolvePlayerId: (token: string | null | undefined) => string | null;
}): string | null {
  const { message, bindings, scenes, fullBodies, resolvePlayerId } = input;
  if (message.allianceIntroduction) return null;
  if (message.diaryHighlight) {
    const binding = message.entrySequence !== undefined ? bindings?.[String(message.entrySequence)] : undefined;
    const diaryScene =
      (binding ? scenes.find((scene) => scene.id === binding) : undefined)
      ?? scenes.find(
        (scene) =>
          scene.roomId === "diary"
          && scene.participantIds.length === 1
          && scene.participantIds[0] === message.diaryHighlight!.playerId,
      );
    return diaryScene?.id ?? null;
  }
  const speakerToken = message.anonymous ? null : message.speakerPlayerId ?? message.fromPlayerId;
  const speakerId = resolvePlayerId(speakerToken);
  if (
    message.decisionSpeech
    || message.acceptedBallot
    || (message.phase === "RETROSPECTIVE" && speakerId)
    || (message.presentationPurpose === "farewell" && speakerId)
    || (message.phase === "INTRODUCTION" && speakerId)
    || (message.scope === "diary" && speakerId)
  ) {
    return null;
  }
  const binding = message.entrySequence !== undefined ? bindings?.[String(message.entrySequence)] : undefined;
  const target = scenes.find(
    (scene) =>
      scene.id === (binding ?? message.visualScene?.id)
      && (!scene.huddleOnly || (message.scope === "huddle" && binding === scene.id))
      && message.entrySequence !== undefined
      && scene.afterDialogueSequence < message.entrySequence,
  );
  if (!target) return null;
  if (isInfluenceMingleDialogue(message) && speakerId) {
    const audience = message.allianceSession?.memberIds ?? message.toPlayerIds ?? target.participantIds ?? [];
    const participantIds = new Set<string>([speakerId]);
    for (const token of audience) {
      const resolved = resolvePlayerId(token);
      if (resolved) participantIds.add(resolved);
    }
    if (!target.huddleOnly && [...participantIds].some((id) => !fullBodies?.[id])) {
      return null;
    }
  }
  return target.id;
}
