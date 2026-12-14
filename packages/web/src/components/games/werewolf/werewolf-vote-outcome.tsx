"use client";
import {AgentAvatar} from "@/components/agent-avatar";
import {characterImageError} from "@/components/character/image-error";
import {useEffect, useState} from "react";
import type {WerewolfWatchCue} from "./werewolf-watch-model";
import {WEREWOLF_ROOMS} from "./werewolf-rooms";

export function villageEliminationFrame(elapsedMs: number, reduced: boolean) {
  const grayscale = reduced ? 1 : Math.max(0, Math.min(1, (elapsedMs - 250) / 900));
  return {filter: `grayscale(${grayscale}) brightness(${1 - .45 * grayscale})`};
}

/** Only the actual outcome cue owns this treatment, never individual ballot receipts. */
export function WerewolfVoteOutcome({cue, elapsed, reduced, compact = false, hideCaption = false, sharedBackdrop = false, onReady}: {
  cue: WerewolfWatchCue; elapsed: number; reduced: boolean; compact?:boolean; hideCaption?: boolean; sharedBackdrop?: boolean; onReady?: (ready: boolean) => void;
}) {
  const entry = cue.moment.entry;
  if (entry.kind !== "vote" || !entry.result.eliminatedId || cue.ballot) throw new Error("Vote elimination requires the recorded outcome reveal");
  const victim = cue.moment.snapshot.players.find(player => player.id === entry.result.eliminatedId)!;
  const source = victim.fullBodyReferenceUrl ?? victim.avatarUrl;
  const isFullBody = Boolean(victim.fullBodyReferenceUrl);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {if (!source) onReady?.(true);}, [source,onReady]);
  return <section data-village-elimination className="flex min-h-0 flex-1 flex-col items-center justify-end gap-2 px-4 pt-3 pb-0 text-center text-white"
    style={sharedBackdrop ? undefined : {backgroundImage:`linear-gradient(#0008,#000a),url("${WEREWOLF_ROOMS.vote}")`,backgroundSize:"cover",backgroundPosition:"center"}}>
    {(!hideCaption || compact) && <div className="shrink-0 rounded-lg bg-black/45 px-3 py-1 [text-shadow:0_1px_10px_black]"><p className="text-xs uppercase tracking-[.2em] text-rose-200/80">The village has voted</p><h2 className="mt-0.5 text-lg font-semibold sm:text-2xl">{victim.name} is eliminated.</h2></div>}
    <div className="relative min-h-0 w-full max-w-sm flex-1">
      {compact && (!source || failed === source) && <div className="flex h-full items-center justify-center"><AgentAvatar name={victim.name} persona="" personaKey={victim.personaKey} avatarUrl={victim.avatarUrl ?? undefined} size="16" /></div>}
      {/* eslint-disable-next-line @next/next/no-img-element -- same immutable character artwork as night elimination */}
      {source && failed !== source && <img src={source} alt={victim.name} onLoad={()=>onReady?.(true)} onError={event => void characterImageError(event, () => {setFailed(source);onReady?.(true);})} className={`h-full w-full object-contain ${isFullBody ? "object-bottom drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]" : ""}`} style={villageEliminationFrame(elapsed,reduced)} />}
    </div>
  </section>;
}
