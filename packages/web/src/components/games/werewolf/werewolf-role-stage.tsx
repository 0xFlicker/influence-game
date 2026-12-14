"use client";
import {characterImageError} from "@/components/character/image-error";
import {WEREWOLF_ROOMS} from "./werewolf-rooms";
import {useState} from "react";
import type {WerewolfNightAction, WerewolfWatchMoment} from "@influence/engine/werewolf/watch-contract";

type RoleAction = Exclude<WerewolfNightAction, {kind: "hunt"}>;
type Player = WerewolfWatchMoment["snapshot"]["players"][number];

/** Recorded role choices, readable at any seek position without generated art or a second clock. */
export function WerewolfRoleStage({action, players, sharedBackdrop = false}: {action: RoleAction; players: Player[]; sharedBackdrop?: boolean}) {
  const actor = players.find(player => player.id === action.actorId);
  const target = (action.targetId ? players.find(player => player.id === action.targetId) : null) ?? null;
  if (!actor || (action.targetId && !target)) throw new Error("Night action references a missing player");
  const doctor = action.kind === "protect", hunter = action.kind === "snipe", held = action.kind === "snipe" && action.held, self = target !== null && actor.id === target.id;
  const title = doctor ? `${actor.name} protects ${self ? "themself" : target!.name}` : hunter ? held ? `${actor.name} holds their snipe` : `${actor.name} snipes ${target!.name}` : `${actor.name} investigates ${target!.name}`;
  return <section style={sharedBackdrop ? undefined : {backgroundImage: `linear-gradient(#0008, #000a), url("${doctor ? WEREWOLF_ROOMS.doctor : hunter ? WEREWOLF_ROOMS.hunter : WEREWOLF_ROOMS.seer}")`, backgroundSize: "cover", backgroundPosition: "center"}} aria-label={title} data-night-role={action.kind} className={`flex min-h-0 flex-1 flex-col items-center gap-1.5 ${hunter ? "px-1 pt-1 pb-0" : "px-4 pt-2 pb-0"} text-center ${sharedBackdrop ? "" : doctor ? "bg-[#0b1b19]" : hunter ? "bg-[#241a0b]" : "bg-[#131326]"}`}>
    {!hunter && <div className="shrink-0">
      <div className={doctor ? "text-emerald-200" : "text-indigo-200"}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="mx-auto mb-1 size-5">
          {doctor ? <path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6L12 3ZM12 8v8m-4-4h8" /> : <><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>}
        </svg>
        <p className="text-xs font-semibold uppercase tracking-[0.18em] [text-shadow:0_1px_8px_black]">{doctor ? "Doctor’s protection" : "Seer’s investigation"}</p>
      </div>
      <h2 className="mt-0.5 max-w-3xl text-balance text-base font-semibold text-white [text-shadow:0_1px_10px_black] sm:text-xl">{title}</h2>
    </div>}
    {action.kind === "investigate" && <p data-investigation-result className={`max-w-xl shrink-0 rounded-xl border px-4 py-1.5 text-sm font-semibold sm:text-base ${action.isWolf ? "border-red-300/30 bg-red-950/75 text-red-100" : "border-indigo-200/25 bg-indigo-950/75 text-indigo-100"}`}>
      {action.isWolf ? "Werewolf" : "Not a werewolf"}
    </p>}
    <div className="flex min-h-0 w-full max-w-2xl flex-1 justify-center gap-4 sm:gap-10">
      <NightPlayer compact={hunter} player={actor} label={doctor ? self ? "Doctor · protecting themself" : "Doctor" : hunter ? held ? "Hunter · holding the snipe" : "Hunter · snipe" : "Seer"} />
      {target && !self && <NightPlayer compact={hunter} player={target} label={doctor ? "Protected tonight" : hunter ? "Sniped tonight" : "Investigated tonight"} />}
    </div>
  </section>;
}

function NightPlayer({player, label, compact = false}: {player: Player; label: string; compact?: boolean}) {
  const url = player.fullBodyReferenceUrl ?? player.avatarUrl;
  const isFullBody = Boolean(player.fullBodyReferenceUrl);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return <figure className="flex min-h-0 min-w-0 max-w-64 flex-1 flex-col">
    <figcaption className={`${compact ? "mb-1" : "mb-1.5"} mx-auto shrink-0 rounded-md bg-black/50 px-2 py-0.5 break-words text-sm font-semibold text-white [text-shadow:0_1px_6px_black] sm:text-base`}>{player.name}<span className="mt-0.5 block text-xs font-normal text-white/75">{label}</span></figcaption>
    <div className={`relative ${compact ? "min-h-6" : "min-h-12"} flex-1 ${isFullBody ? "" : "rounded-lg bg-black/20"}`}>{url && failedUrl !== url ?
      // eslint-disable-next-line @next/next/no-img-element -- match-frozen original character art
      <img src={url} alt={player.name} onError={event => void characterImageError(event, () => setFailedUrl(url))} className={`absolute inset-0 h-full w-full object-contain ${isFullBody ? "object-bottom drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]" : "rounded-lg"}`} />
      : <div aria-hidden="true" className="absolute inset-0 flex items-center justify-center rounded-lg border border-white/15 bg-white/5 text-4xl text-white/40">{player.name.slice(0, 1)}</div>}</div>
  </figure>;
}
