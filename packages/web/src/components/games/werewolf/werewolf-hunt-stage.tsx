"use client";
import {characterImageError} from "@/components/character/image-error";
import {WEREWOLF_ROOMS} from "./werewolf-rooms";
import { useEffect, useState } from "react";
import type { AcceptedVisualScene } from "@influence/engine/visual-mode";
import { werewolfDoctorSave, type WerewolfWatchCue } from "./werewolf-watch-model";

/** Nonviolent hunt staging with the recorded protection outcome in Omniscient. */
export function WerewolfHuntStage({ cue, scene, sharedBackdrop = false, onReady }: { cue: WerewolfWatchCue; scene: AcceptedVisualScene | null; sharedBackdrop?: boolean; onReady: (ready: boolean) => void }) {
  const hunt = cue.nightAction;
  if (!hunt || hunt.kind !== "hunt") throw new Error("Hunt stage requires a hunt action");
  const imageUrl = scene?.imageUrl ?? null;
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = imageUrl !== null && failedUrl === imageUrl;
  useEffect(() => { onReady(!imageUrl || loadedUrl === imageUrl || failed); }, [imageUrl, loadedUrl, failed, onReady]);
  const players = cue.moment.snapshot.players;
  const save = werewolfDoctorSave(cue.moment);
  const [failedDoctorUrl, setFailedDoctorUrl] = useState<string | null>(null);
  const doctorUrl = save?.doctor.avatarUrl ?? save?.doctor.fullBodyReferenceUrl;
  return <div style={sharedBackdrop ? undefined : {backgroundImage: `linear-gradient(#0008, #000a), url("${WEREWOLF_ROOMS.pack}")`, backgroundSize: "cover", backgroundPosition: "center"}} className={`relative flex min-h-0 flex-1 flex-col gap-1 px-1 pt-1 pb-0 sm:gap-2 sm:px-3 sm:pt-2 sm:pb-0 ${sharedBackdrop ? "" : "bg-[#101318]"}`} data-night-hunt>
    {save && scene && !failed ? <p data-doctor-save className="shrink-0 text-center text-sm font-semibold text-emerald-100 [text-shadow:0_1px_8px_black]">Doctor save</p> : save ? <aside data-doctor-save className="z-10 mx-auto flex w-full max-w-xl shrink-0 items-center gap-2 rounded-xl border border-emerald-200/30 bg-[#102923]/90 p-1 text-emerald-50 sm:gap-3 sm:p-2">
      {doctorUrl && failedDoctorUrl !== doctorUrl ?
        // eslint-disable-next-line @next/next/no-img-element -- frozen doctor portrait
        <img src={doctorUrl} alt={save.doctor.name} onError={event => void characterImageError(event, () => setFailedDoctorUrl(doctorUrl))} className={`size-8 shrink-0 rounded-lg border border-emerald-200/30 bg-black/20 sm:size-10 ${save.doctor.avatarUrl ? "object-cover" : "object-contain"}`} />
        : <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-emerald-200/30 text-2xl">+</span>}
      <div className="min-w-0">
        <p className="text-balance text-sm font-semibold sm:text-base">{save.target.name} was saved by the Doctor.</p>
        <p className="text-xs text-emerald-100/75">{save.doctor.name} · Doctor</p>
      </div>
    </aside> : <p className="shrink-0 text-center text-sm text-white/80 [text-shadow:0_1px_8px_black]">Night falls over the village</p>}
    <div className="relative flex min-h-0 w-full flex-1 items-end justify-center">
    {/* eslint-disable-next-line @next/next/no-img-element -- immutable audience-scoped generated scene */}
    {scene && !failed ? <img data-hunt-scene src={scene.imageUrl} alt={save ? "The wolves are blocked outside while their target is safe inside" : "The pack and their distant target in the moonlit village"} className="absolute inset-0 h-full w-full object-contain" onLoad={() => setLoadedUrl(scene.imageUrl)} onError={() => setFailedUrl(scene.imageUrl)} />
      : <div className="flex h-full min-h-0 w-full max-w-4xl items-stretch justify-between gap-4 sm:gap-8">
        {[hunt.wolfIds, [hunt.targetId]].map((ids, group) => <div key={group} className="flex min-h-0 flex-1 justify-center gap-3">{ids.map(id => {
          const player = players.find(p => p.id === id)!;
          return <figure key={id} className={`flex min-h-0 min-w-0 max-w-56 flex-1 flex-col text-center ${group === 1 && save ? "rounded-t-xl border-x border-t border-emerald-200/40 bg-emerald-950/25 px-2 pt-2" : ""}`}>
            <figcaption className="mx-auto mb-1 shrink-0 rounded-md bg-black/50 px-2 py-0.5 text-sm text-white [text-shadow:0_1px_6px_black]">{player.name}<span className="block text-xs text-white/70">{group === 0 ? "The pack" : save ? "Saved tonight" : "Tonight’s target"}</span></figcaption>
            <HuntPortrait player={player} wolfUrl={group === 0 ? cue.moment.wolfForms?.[id] : undefined} />
          </figure>;
        })}</div>)}
      </div>}
    </div>
  </div>;
}

function HuntPortrait({player, wolfUrl}: {player: {name: string; avatarUrl: string | null; fullBodyReferenceUrl?: string | null}; wolfUrl?: string}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const source = [wolfUrl, player.fullBodyReferenceUrl, player.avatarUrl].find(url => url && !failed.has(url));
  const isFullBody = Boolean((wolfUrl && source === wolfUrl) || (player.fullBodyReferenceUrl && source === player.fullBodyReferenceUrl));
  // The caption remains when all available pictures fail.
  return source ? <div className="relative min-h-0 w-full flex-1"><img src={source} alt={player.name} className={`absolute inset-0 h-full w-full object-contain ${isFullBody ? "object-bottom drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]" : ""}`} onError={event => void characterImageError(event, () => setFailed(previous => new Set(previous).add(source)))} /></div> : null; // eslint-disable-line @next/next/no-img-element
}
