"use client";
import type {CSSProperties} from "react";
import {normalizeAudioDelivery} from "@influence/engine/audio-delivery";
import type {BubbleTypography} from "./bubble-typography";
import {TimedSpeech} from "@/app/games/[slug]/components/timed-speech";
import type {SceneFrame} from "@/app/games/[slug]/components/visual-scene-layout";
import {ItemBadges} from "./item-badges";
import {HouseSpeechFrame} from "./house-speech-frame";

/** Shared solo/decision speech chrome, typography, pagination, and pointer. */
export function SpeechBubble({speaker, caption, roleLabel, formalLabel, itemLabels, text, box, opacity, typography, padding, headerStyle, elapsedMs, staticSpeech = false, wrapSpeaker = false, tail}: {
  speaker:string; caption?:string; roleLabel?:string; formalLabel?:string; itemLabels?:readonly string[]; text:string; box:SceneFrame; opacity:number;
  typography?:BubbleTypography | null; padding:number; headerStyle?:CSSProperties; elapsedMs:number; staticSpeech?:boolean; wrapSpeaker?:boolean;
  tail:{side:"left" | "top" | "bottom"; style:CSSProperties};
}) {
  return <HouseSpeechFrame style={{...box,opacity,padding}} tail={tail}>
    <div style={headerStyle} className={`mb-2 shrink-0 text-base leading-5 ${typography && typography.pages.length > 1 && !typography.footerHeight ? "pr-12" : ""}`}>
      {formalLabel ? <div className="flex flex-wrap items-baseline gap-x-2 font-semibold [overflow-wrap:anywhere]">
        <span data-speaker-name data-wrapped-speaker className="min-w-0 [overflow-wrap:anywhere]">{speaker}</span>
        <span data-formal-speech-label className="min-w-0 [overflow-wrap:anywhere] text-amber-200">{formalLabel}</span>
      </div> : wrapSpeaker ? <div className="flex flex-wrap items-baseline gap-x-2 font-semibold [overflow-wrap:anywhere]">
        <span data-speaker-name data-wrapped-speaker className="min-w-0 [overflow-wrap:anywhere]">{speaker}</span>
        {(roleLabel ?? caption) && <span className="min-w-0 [overflow-wrap:anywhere] text-amber-200">{roleLabel ?? caption}</span>}
      </div> : <div className="flex flex-wrap items-center gap-x-2 font-semibold [overflow-wrap:anywhere]">
        <span data-speaker-name data-wrapped-speaker className="min-w-0 [overflow-wrap:anywhere]">{speaker}</span>
        {roleLabel && <span data-speaker-role className="min-w-0 [overflow-wrap:anywhere] text-amber-200">{roleLabel}</span>}
        {Boolean(itemLabels?.length) && <ItemBadges items={itemLabels} />}
        {caption && <span className="min-w-0 font-normal [overflow-wrap:anywhere] text-white/50">{caption}</span>}
      </div>}
    </div>
    <blockquote className="flex min-h-0 flex-1 flex-col">
      {staticSpeech ? <p className="break-words" style={{fontSize:typography?.fontSize,lineHeight:1.4}}>{normalizeAudioDelivery(text).cleanText}</p>
        : <TimedSpeech advancePart="speech" text={text} elapsedMs={elapsedMs} typography={typography}/>}
    </blockquote>
  </HouseSpeechFrame>;
}
