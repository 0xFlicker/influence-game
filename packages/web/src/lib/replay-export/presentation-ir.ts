import {
  PRESENTATION_IR_VERSION,
  buildCanonicalAnchorKey,
  type CanonicalAudioBinding,
  type CanonicalMomentAnchor,
  type CanonicalPresentationCueIR,
  type CanonicalSpeechChannel,
  type CanonicalThinkingFocus,
  type PresentationGameKind,
  type PresentationStageKind,
} from "@influence/engine/presentation-ir";
import { puzzlerNarratorText } from "@influence/engine/puzzler/narrator-text";
import { puzzlerSeatBadge } from "../../components/games/puzzler/puzzler-svg-board";
import type { ExportCue } from "./cues";

function deriveGameKind(cue: ExportCue): PresentationGameKind {
  switch (cue.picture.kind) {
    case "influence":
    case "influence-opening":
      return "influence";
    case "werewolf":
    case "werewolf-opening":
      return "werewolf";
    case "puzzler":
      return "puzzler";
    case "thinking":
      return cue.picture.gameKind;
  }
}

function deriveStageKind(cue: ExportCue): PresentationStageKind {
  switch (cue.picture.kind) {
    case "influence-opening":
    case "werewolf-opening":
      return "opening";
    case "thinking":
      return "thinking";
    case "influence":
      return "influence";
    case "werewolf":
      return "werewolf";
    case "puzzler":
      return "puzzler";
  }
}

function deriveAnchor(cue: ExportCue, gameKind: PresentationGameKind): CanonicalMomentAnchor {
  const base: Omit<CanonicalMomentAnchor, "canonicalKey"> = {
    gameKind,
    ...(cue.momentId ? { momentId: cue.momentId } : {}),
    ...(cue.source.kind === "influence"
      ? {
          eventSequence: cue.source.eventSequence,
          ...(cue.source.transcriptId !== undefined ? { transcriptId: cue.source.transcriptId } : {}),
        }
      : cue.source.kind === "werewolf"
        ? { cursor: cue.source.cursor }
        : cue.source.kind === "puzzler"
          ? { puzzlerMomentId: cue.source.momentId, ordinal: cue.source.ordinal }
          : {}),
  };
  return {
    ...base,
    canonicalKey: buildCanonicalAnchorKey(base),
  };
}

/**
 * Compile any `ExportCue` across Influence, Werewolf, and Puzzler into one
 * typed Canonical Presentation & Cue IR.
 */
export function compileExportCueIR(cue: ExportCue): CanonicalPresentationCueIR {
  const gameKind = deriveGameKind(cue);
  const stageKind = deriveStageKind(cue);
  const picture = cue.picture;

  const showHeaderBar =
    picture.kind !== "influence-opening" && picture.kind !== "werewolf-opening";
  const isDiaryRoom =
    (picture.kind === "influence" && picture.beat?.kind === "diary-highlight") ||
    (picture.kind === "thinking" && Boolean(picture.diaryFraming));

  // Resolve canonical thinking focus
  let thinking: CanonicalThinkingFocus | null = null;
  if (picture.kind === "thinking") {
    thinking = {
      actorId: picture.actor.id,
      speakerName: picture.actor.name,
      text: cue.timing.thinking ?? "",
      ...(picture.roleLabel !== undefined ? { roleLabel: picture.roleLabel } : {}),
      standalone: true,
    };
  } else if (picture.kind === "puzzler") {
    const puzzlerActorId =
      picture.moment.thinking?.actorId ??
      picture.moment.speech?.speakerId ??
      (picture.moment.scene.kind === "play" ? picture.moment.scene.actorId : undefined);
    const thoughtText = cue.timing.thinking ?? picture.moment.thinking?.text?.trim() ?? "";
    if (picture.thoughtOnly || thoughtText) {
      const seat = puzzlerActorId
        ? picture.seats.find((item) => item.id === puzzlerActorId) ?? null
        : null;
      const badge = puzzlerActorId ? puzzlerSeatBadge(picture.seats, puzzlerActorId, true) : "";
      const seatLabel = puzzlerActorId
        ? picture.moment.scene.playerLabels?.find((entry) => entry.playerId === puzzlerActorId)?.label
        : undefined;
      const roleLabel = [badge, seatLabel].filter(Boolean).join(" · ") || undefined;
      thinking = {
        actorId: puzzlerActorId ?? "",
        speakerName: seat?.name ?? cue.speech?.speaker ?? "",
        text: thoughtText,
        ...(roleLabel !== undefined ? { roleLabel } : {}),
        standalone: Boolean(picture.thoughtOnly),
      };
    }
  } else if (picture.kind === "werewolf" && cue.timing.thinking) {
    const actor = picture.cue.moment.snapshot.players.find(
      (player) => player.id === cue.speech?.speakerId,
    );
    const omniscient = picture.cue.moment.snapshot.audience === "omniscient";
    thinking = {
      actorId: actor?.id ?? cue.speech?.speakerId ?? "",
      speakerName: actor?.name ?? cue.speech?.speaker ?? "",
      text: cue.timing.thinking,
      ...(omniscient && actor?.role ? { roleLabel: actor.role } : {}),
      ...(omniscient && actor?.items ? { itemLabels: actor.items } : {}),
      standalone: false,
    };
  } else if (picture.kind === "influence" && cue.timing.thinking) {
    thinking = {
      actorId: cue.speech?.speakerId ?? "",
      speakerName: cue.speech?.speaker ?? "",
      text: cue.timing.thinking,
      standalone: false,
    };
  }

  // Resolve canonical speech channel
  const speech: CanonicalSpeechChannel | null = cue.speech
    ? {
        messageId: cue.speech.messageId,
        speakerId: cue.speech.speakerId,
        speakerName: cue.speech.speaker,
        text: cue.speech.text,
        ...(cue.speech.recordingText !== undefined
          ? { recordingText: cue.speech.recordingText }
          : {}),
        isNarrator: cue.speech.speakerId === null,
      }
    : null;

  // Resolve canonical audio binding (matches recordingIdentity across all 3 game kinds)
  let audioBinding: CanonicalAudioBinding | null = null;
  if (speech) {
    audioBinding = {
      clipKey: speech.messageId,
      speakerId: speech.speakerId,
      speakerName: speech.speakerName,
      canonicalText: speech.recordingText ?? speech.text,
      role: speech.isNarrator ? "narrator" : "speech",
    };
  } else if (picture.kind === "thinking" && cue.timing.thinking && cue.momentId) {
    audioBinding = {
      clipKey: cue.momentId,
      speakerId: picture.actor.id,
      speakerName: picture.actor.name,
      canonicalText: cue.timing.thinking,
      role: "thinking",
    };
  } else if (picture.kind === "puzzler" && cue.momentId) {
    if (picture.thoughtOnly && cue.timing.thinking && thinking?.actorId) {
      audioBinding = {
        clipKey: cue.momentId,
        speakerId: thinking.actorId,
        speakerName: thinking.speakerName || cue.label,
        canonicalText: cue.timing.thinking,
        role: "thinking",
      };
    } else if (!picture.thoughtOnly && picture.moment.scene.kind !== "conversation") {
      const seatNames = new Map(picture.seats.map((seat) => [seat.id, seat.name]));
      const text = puzzlerNarratorText(picture.moment, seatNames);
      if (text) {
        audioBinding = {
          clipKey: cue.momentId,
          speakerId: null,
          speakerName: "The House",
          canonicalText: text,
          role: "narrator",
        };
      }
    }
  }

  // Determine canonical privacy flag
  let containsPrivateEvidence = Boolean(thinking || cue.timing.thinking);
  if (picture.kind === "werewolf") {
    const moment = picture.cue.moment;
    if (
      moment.night ||
      Object.keys(moment.wolfForms ?? {}).length > 0 ||
      Boolean(moment.transformWolfIds?.length) ||
      moment.entry.kind === "pack_vote" ||
      (moment.entry.kind === "speech" && moment.entry.audience === "pack")
    ) {
      containsPrivateEvidence = true;
    }
  }

  return {
    version: PRESENTATION_IR_VERSION,
    gameKind,
    stageKind,
    timingKind: cue.timing.kind,
    containsPrivateEvidence,
    chrome: {
      showHeaderBar,
      headerLabel: cue.label,
      ...(cue.activeFormatId ? { activeFormatId: cue.activeFormatId } : {}),
      ...(isDiaryRoom ? { isDiaryRoom: true } : {}),
    },
    thinking,
    speech,
    audioBinding,
    anchor: deriveAnchor(cue, gameKind),
  };
}

/**
 * Attach canonical Presentation & Cue IR onto an `ExportCue` without mutating
 * visual or timing payloads.
 */
export function withCanonicalIR<T extends ExportCue>(cue: T): T {
  return {
    ...cue,
    ir: compileExportCueIR(cue),
  };
}

/**
 * Resolve canonical IR for any cue, compiling on-the-fly when reading
 * historical pre-IR `ReplayManifest` bundles or unattached cues.
 */
export function resolveExportCueIR(cue: ExportCue): CanonicalPresentationCueIR {
  if (cue.ir && cue.ir.anchor.momentId === cue.momentId) {
    return cue.ir;
  }
  return compileExportCueIR(cue);
}
