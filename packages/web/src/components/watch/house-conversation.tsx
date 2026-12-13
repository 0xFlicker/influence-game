/* eslint-disable @next/next/no-img-element -- Frozen character art also renders in offline movies. */
import type { ReactNode } from "react";
import type { CharacterHeadPosition, PortraitCrop } from "@influence/engine/character-portrait";
import { sceneCameraProgress } from "../../app/games/[slug]/components/visual-scene-layout";
import { resolvePublicMediaUrl } from "../../lib/public-media-delivery";
import { usePublicMediaDelivery } from "../../lib/public-media-delivery-context";
import { HouseSpeechFrame } from "./house-speech-frame";

export interface HouseConversationBox { left: number; top: number; width: number; height: number }
export interface HousePortraitSource {
  avatarUrl: string | null;
  fullBodyReferenceUrl: string | null;
  portraitCrop?: PortraitCrop | null;
  headPosition?: CharacterHeadPosition | null;
}

/** Frozen image/crop handling shared by the room and game-specific detail shots. */
export function HousePortrait({ source, body = false }: { source: HousePortraitSource; body?: boolean }) {
  const delivery = usePublicMediaDelivery();
  const image = body ? source.fullBodyReferenceUrl ?? source.avatarUrl : source.avatarUrl ?? source.portraitCrop?.sourceUrl ?? source.headPosition?.sourceUrl ?? source.fullBodyReferenceUrl;
  const crop = !body && source.portraitCrop?.sourceUrl === image ? source.portraitCrop : null;
  const head = !body && source.headPosition?.sourceUrl === image ? source.headPosition : null;
  const delivered = image ? resolvePublicMediaUrl(image, delivery) : null;
  return delivered ? <div style={{ width: "100%", height: "100%", position: "relative", overflow: "hidden", borderRadius: body ? 0 : "50%" }}>
    <img src={delivered} alt="" style={crop ? { position: "absolute", width: `${100 / crop.width}%`, height: `${100 / crop.height}%`, maxWidth: "none", left: `${-100 * crop.x / crop.width}%`, top: `${-100 * crop.y / crop.height}%` }
      : { width: "100%", height: "100%", objectFit: body ? "contain" : "cover", objectPosition: body ? "center bottom" : head ? `${100 * (head.rect.x + head.rect.width / 2)}% ${100 * (head.rect.y + head.rect.height / 2)}%` : "center" }} />
  </div> : null;
}

/** Fixed geometry lets a game's clock paginate speech and names before rendering. */
export function houseConversationLayout(width: number, height: number, count: number, footerHeight = 0) {
  if (width < 240 || height < 200 || count < 1) throw new Error("Conversation requires a readable picture and participants");
  const padding = height < 360 ? 8 : Math.max(8, Math.min(24, Math.floor(width * .02))), gap = width < 500 || height < 360 ? 8 : 16;
  const headerHeight = height < 360 ? 24 : 40, top = padding + headerHeight + gap, innerWidth = width - padding * 2;
  const inset = width < 500 || height < 360 ? 5 : 14, fontSize = Math.max(16, Math.min(28, Math.floor(height / 25)));
  function arrange(portrait: boolean, compact: boolean) {
    const contextSize = compact ? Math.min(72, Math.max(44, Math.floor(width * .22))) : portrait ? Math.min(144, innerWidth * .7, height * .22) : Math.min(height * .38, innerWidth * .25);
    const context = { left: portrait ? (width - contextSize) / 2 : padding, top, width: contextSize, height: contextSize };
    const roomLeft = compact || portrait ? padding : padding + contextSize + gap;
    const roomWidth = compact || portrait ? innerWidth : innerWidth - contextSize - gap;
    const tileWidth = roomWidth / count;
    const diameter = Math.min(compact ? footerHeight ? 24 : 44 : 200, height * (compact ? .17 : .28), tileWidth * .72);
    const nameHeight = compact ? 22.4 : 44.8;
    const portraitTop = height - padding - footerHeight - nameHeight - 6 - diameter;
    const bubbleLeft = compact ? padding + contextSize + gap : roomLeft;
    const bubbleTop = portrait ? top + contextSize + gap : top;
    const bubble: HouseConversationBox = { left: bubbleLeft, top: bubbleTop, width: compact ? innerWidth - contextSize - gap : roomWidth, height: portraitTop - (compact && footerHeight ? 8 : 14) - bubbleTop };
    const seats = Array.from({ length: count }, (_, index) => ({
      portrait: { left: roomLeft + tileWidth * index + (tileWidth - diameter) / 2, top: portraitTop, width: diameter, height: diameter },
      name: { left: roomLeft + tileWidth * index + 3, top: portraitTop + diameter + 6, width: tileWidth - 6, height: nameHeight },
      details: { left: roomLeft + tileWidth * index + .5, top: height - padding - footerHeight, width: tileWidth - 1, height: footerHeight },
    }));
    return { height, header: { left: padding, top: padding, width: innerWidth, height: headerHeight }, context, bubble, seats, inset, fontSize,
      copy: { width: bubble.width - inset * 2 - 4, height: bubble.height - inset * 2 - 4 - 30.4 },
      caption: { width: bubble.width - inset * 2 - 4, height: 22.4 } };
  }
  // Choose a stacked room only when the actual board/cast leave a readable line.
  // Narrow, short windows put the board beside speech and retain the full portrait row.
  if (width < 500) {
    const stacked = arrange(true, false);
    if (stacked.copy.height >= fontSize * 1.4) return stacked;
    return arrange(false, true);
  }
  const beside = arrange(false, height < 300);
  return beside.copy.height >= fontSize * 1.4 ? beside : arrange(false, true);
}
export type HouseConversationLayout = ReturnType<typeof houseConversationLayout>;
export interface HouseConversationParticipant { id: string; name: string; color: string; portrait: HousePortraitSource }

/**
 * A sampled House conversation: frozen portraits, speech pointer and speaker focus.
 * The caller supplies clock-paginated copy/labels and a game board or other context.
 * No provider evidence or hidden reasoning is accepted by this component.
 */
export function HouseConversation({ layout, participants, speakerId, previousSpeakerId, elapsedMs, text, caption, context, renderLabel, renderParticipantInfo, renderParticipantDetails, reducedMotion = false }: {
  layout: HouseConversationLayout; participants: readonly HouseConversationParticipant[];
  speakerId: string; previousSpeakerId: string | null; elapsedMs: number;
  text: string; caption: string; context: ReactNode;
  renderLabel: (participant: HouseConversationParticipant, box: HouseConversationBox) => ReactNode;
  /** Optional game-owned badge, bounded inside the portrait; never changes its framing. */
  renderParticipantInfo?: (participant: HouseConversationParticipant) => ReactNode;
  renderParticipantDetails?: (participant: HouseConversationParticipant, box: HouseConversationBox) => ReactNode;
  reducedMotion?: boolean;
}) {
  const speakerIndex = participants.findIndex(participant => participant.id === speakerId);
  if (speakerIndex < 0 || layout.seats.length !== participants.length) throw new Error("Conversation cast does not match its speaker/layout");
  const progress = reducedMotion ? 1 : sceneCameraProgress(elapsedMs);
  const speaker = layout.seats[speakerIndex]!.portrait;
  const tailLeft = Math.max(12, Math.min(layout.bubble.width - 28, speaker.left + speaker.width / 2 - layout.bubble.left - 8));
  return <div data-house-conversation>
    {context}
    {participants.map((participant, index) => {
      const seat = layout.seats[index]!, speaking = participant.id === speakerId;
      const focus = speaking ? previousSpeakerId === speakerId ? 1 : progress : participant.id === previousSpeakerId ? 1 - progress : 0;
      const scale = .82 + focus * .18;
      // Size the sampled picture itself: compositor texture reuse must not change direct-seek pixels.
      const portrait = { width: seat.portrait.width * scale, height: seat.portrait.height * scale,
        left: seat.portrait.left + seat.portrait.width * (1 - scale) / 2, top: seat.portrait.top + seat.portrait.height * (1 - scale) };
      return <div key={participant.id} role="group" aria-label={participant.name} data-conversation-participant={participant.id} data-active-speaker={speaking}>
        <div data-conversation-portrait style={{ position: "absolute", ...portrait, borderRadius: "50%", outline: `2px solid ${speaking ? participant.color : "rgba(255,255,255,.3)"}`, boxShadow: speaking ? `0 0 24px ${participant.color}33` : "0 8px 24px rgba(0,0,0,.4)" }}>
          <HousePortrait source={participant.portrait} />
          {renderParticipantInfo && <div data-conversation-info style={{ position: "absolute", right: 0, bottom: 0 }}>{renderParticipantInfo(participant)}</div>}
        </div>
        <div data-conversation-name style={{ position: "absolute", ...seat.name, textAlign: "center", fontSize: 16, lineHeight: 1.4, color: participant.color, overflowWrap: "anywhere" }}>{renderLabel(participant, seat.name)}</div>
        {renderParticipantDetails?.(participant, seat.details)}
      </div>;
    })}
    <HouseSpeechFrame style={{ ...layout.bubble, top: undefined, bottom: layout.height - layout.bubble.top - layout.bubble.height, height: "auto", padding: layout.inset }} tail={{ side: "bottom", style: { left: tailLeft } }}>
      <div data-conversation-caption style={{ height: 22.4, marginBottom: 8, flexShrink: 0, fontSize: 16, lineHeight: 1.4, color: "#e6ce9a", overflowWrap: "anywhere" }}>{caption}</div>
      <div data-puzzler-copy data-source-text={text} style={{ fontSize: layout.fontSize, lineHeight: 1.4, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>
    </HouseSpeechFrame>
  </div>;
}
