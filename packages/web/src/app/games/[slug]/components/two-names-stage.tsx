"use client";

import {characterImageError} from "@/components/character/image-error";
import { useState, type CSSProperties } from "react";
import { GamePlayerAvatarPreview } from "@/components/game-player-avatar-preview";
import { RoomBackdrop } from "./stage-backdrop";
import { INFLUENCE_ROOMS } from "./influence-rooms";
import { TimedSpeech } from "./timed-speech";
import type {
  FormatPresentationCue,
  FormatPresentationRosterPlayer,
} from "./types";

type TwoNamesCue = Extract<FormatPresentationCue, {
  kind:
    | "two_names_empowered_intro"
    | "two_names_initial_names"
    | "two_names_override_draw"
    | "two_names_mingle_complete"
    | "two_names_override_declined"
    | "two_names_override_removed"
    | "two_names_replacement"
    | "two_names_plea";
}>;

export function TwoNamesStage({
  cue,
  roster,
  currentStateEntry,
  controlsInset = 0,
  elapsedMs = 1000,
  reducedMotion = false,
}: {
  elapsedMs?: number;
  reducedMotion?: boolean;
  cue: TwoNamesCue;
  roster: readonly FormatPresentationRosterPlayer[];
  currentStateEntry: boolean;
  controlsInset?: number;
}) {
  const facts = cue.after.twoNames;
  const showEmpoweredAnchor = cue.kind !== "two_names_empowered_intro";
  const showOverrideAnchor = Boolean(facts?.overrideHolderId)
    && cue.kind !== "two_names_override_draw"
    && cue.kind !== "two_names_initial_names";

  return (
    <section
      data-format-cue={cue.kind}
      style={{paddingBottom:controlsInset}}
      data-presentation-current-entry={currentStateEntry ? "true" : undefined}
      className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#0b0b0d] px-4 pt-4 pb-0 text-[#f5f1ea] md:px-8 [@media(max-height:320px)]:pt-1"
      aria-live="polite"
    >
      <RoomBackdrop source={INFLUENCE_ROOMS.council} />
      {showEmpoweredAnchor && facts?.empoweredId ? (
        <RoleAnchor role="Empowered" player={player(facts.empoweredId, roster)} side="left" />
      ) : null}
      {showOverrideAnchor && facts?.overrideHolderId ? (
        <RoleAnchor role="Override" player={player(facts.overrideHolderId, roster)} side="right" />
      ) : null}

      <div className={`relative z-10 flex min-h-0 flex-1 flex-col items-center pb-0 ${showEmpoweredAnchor || showOverrideAnchor ? "pt-14 [@media(max-height:320px)]:pt-9" : "pt-2 [@media(max-height:320px)]:pt-1"}`}>
        {cue.kind === "two_names_empowered_intro" ? (
          <PortraitReveal label="Empowered" player={player(cue.empoweredId, roster)} tone="gold" />
        ) : null}

        {cue.kind === "two_names_initial_names" ? (
          <div className="flex min-h-0 w-full flex-1 flex-col">
            <p className="mb-3 flex min-h-12 shrink-0 items-center justify-center text-center text-xl font-semibold leading-tight tracking-wide text-white/90 md:min-h-9 md:text-3xl [@media(max-height:360px)]:mb-1.5 [@media(max-height:360px)]:min-h-6 [@media(max-height:360px)]:text-base">
              {name(cue.empoweredId, roster)} nominates:
            </p>
            <DossierPair ids={cue.nomineeIds} roster={roster} reveal />
          </div>
        ) : null}

        {cue.kind === "two_names_override_draw" ? (
          facts?.initialNomineeIds?.includes(cue.overrideHolderId) ? (
            <NomineeOverrideHandoff ids={facts.initialNomineeIds} holderId={cue.overrideHolderId} roster={roster}
              elapsedMs={elapsedMs} immediate={reducedMotion || currentStateEntry} />
          ) : <PortraitReveal label="Override" player={player(cue.overrideHolderId, roster)} tone="violet" />
        ) : null}

        {cue.kind === "two_names_mingle_complete" ? (
          <div className="text-center">
            <p className="text-xs font-semibold uppercase tracking-[0.3em] text-white/45">
              {cue.window === "initial_names" ? "First Mingle complete" : "Final Mingle complete"}
            </p>
          </div>
        ) : null}

        {cue.kind === "two_names_override_declined" ? (
          <div className="flex min-h-0 w-full flex-1 flex-col text-center">
            <div className="mb-3 flex min-h-12 shrink-0 flex-col items-center justify-center md:min-h-9 [@media(max-height:320px)]:mb-1 [@media(max-height:320px)]:min-h-6">
              <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#a68cff] md:text-xs [@media(max-height:320px)]:text-[9px] [@media(max-height:320px)]:leading-none">Override declined</p>
              <h2 className="mt-0.5 max-w-full break-words font-serif text-lg leading-tight sm:text-xl md:text-3xl [overflow-wrap:anywhere] [@media(max-height:320px)]:text-xs">
                {name(cue.overrideHolderId, roster)} leaves the names untouched
              </h2>
            </div>
            <DossierPair ids={cue.finalistPlayerIds} roster={roster} />
          </div>
        ) : null}

        {cue.kind === "two_names_override_removed" && facts?.initialNomineeIds ? (
          <div className="flex min-h-0 w-full flex-1 flex-col">
            <p className="mb-3 flex min-h-12 shrink-0 items-center justify-center text-center text-xl font-semibold uppercase leading-tight tracking-[0.12em] text-[#a68cff] md:min-h-9 md:text-3xl [@media(max-height:360px)]:mb-1.5 [@media(max-height:360px)]:min-h-6 [@media(max-height:360px)]:text-base">Override used</p>
            <DossierPair
              ids={facts.initialNomineeIds}
              roster={roster}
              removedId={cue.removedNomineeId}
            />
          </div>
        ) : null}

        {cue.kind === "two_names_replacement" ? (
          <div className="flex min-h-0 w-full flex-1 flex-col">
            <p className="mb-3 flex min-h-12 shrink-0 items-center justify-center text-center text-xl font-semibold leading-tight tracking-wide text-white/90 md:min-h-9 md:text-3xl [@media(max-height:360px)]:mb-1.5 [@media(max-height:360px)]:min-h-6 [@media(max-height:360px)]:text-base">
              {name(cue.empoweredId, roster)} nominates:
            </p>
            <DossierPair
              ids={cue.finalistPlayerIds}
              roster={roster}
              enteringId={cue.replacementNomineeId}
              reveal
            />
          </div>
        ) : null}

        {cue.kind === "two_names_plea" ? (
          <Plea cue={cue} roster={roster} elapsedMs={elapsedMs} />
        ) : null}

      </div>
    </section>
  );
}

export function TwoNamesRoleAnchors({
  cue,
  roster,
}: {
  cue: FormatPresentationCue;
  roster: readonly FormatPresentationRosterPlayer[];
}) {
  const facts = cue.after.twoNames;
  if (!facts?.empoweredId) return null;
  return (
    <div className="flex w-full items-center justify-between gap-3">
      <RoleAnchor role="Empowered" player={player(facts.empoweredId, roster)} side="left" compact />
      {facts.overrideHolderId ? <RoleAnchor role="Override" player={player(facts.overrideHolderId, roster)} side="right" compact /> : <span />}
    </div>
  );
}

export function TwoNamesResultStage({cue, roster, controlsInset = 0, sharedBackdrop = false}: {
  cue: Extract<FormatPresentationCue, {kind: "format_aggregate" | "format_elimination"}>;
  roster: readonly FormatPresentationRosterPlayer[];
  controlsInset?: number;
  sharedBackdrop?: boolean;
}) {
  const aggregate = cue.after.resolution?.aggregate;
  const ids = aggregate?.capability === "two_names" ? aggregate.finalistPlayerIds : cue.after.twoNames?.finalistPlayerIds;
  const totals = aggregate?.capability === "two_names" ? aggregate.totals : {};
  const eliminatedId = cue.kind === "format_elimination" ? cue.eliminatedId : null;
  const tied = ids && totals[ids[0]] === totals[ids[1]];
  return <section data-format-cue={cue.kind} data-resolution-kind={cue.kind === "format_elimination" ? cue.resolutionKind : undefined}
    style={{paddingBottom:controlsInset}}
    className={`relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden px-4 pt-3 pb-0 text-[#f5f1ea] sm:pt-4 md:px-8 ${sharedBackdrop ? "[@media(max-height:420px)]:pt-1" : "bg-[#0b0b0d] [@media(max-height:320px)]:pt-1"}`} aria-live="polite">
    {!sharedBackdrop && <RoomBackdrop source={INFLUENCE_ROOMS.council} />}
    <div className="relative z-10 flex min-h-0 flex-1 flex-col items-center">
      <div className={`mb-2 flex min-h-12 w-full shrink-0 items-center justify-center sm:mb-3 md:min-h-9 ${sharedBackdrop ? "[@media(max-height:420px)]:hidden" : "[@media(max-height:320px)]:mb-1 [@media(max-height:320px)]:min-h-8"}`}>
        <h2 className="max-w-full break-words text-center text-lg font-semibold leading-tight [text-shadow:0_1px_12px_black] sm:text-xl md:text-3xl [overflow-wrap:anywhere] [@media(max-height:320px)]:text-sm [@media(max-height:320px)]:leading-4">
          {eliminatedId ? `${name(eliminatedId, roster)} is eliminated` : tied ? "Tie · Empowered decides" : "Result locked"}
        </h2>
      </div>
      <dl aria-label="Two Names vote totals" className={`mx-auto mb-2 grid w-full max-w-6xl shrink-0 grid-cols-2 items-stretch gap-3 text-center sm:gap-4 md:gap-12 ${sharedBackdrop ? "[@media(max-height:420px)]:mb-1" : "[@media(max-height:320px)]:mb-1"}`}>
        {ids?.map(id => <div key={id} className="flex min-w-0 justify-center">
          <div data-two-names-nominee-header={id} className={`flex w-full max-w-xs flex-col items-center justify-center rounded-lg bg-black/45 px-2.5 py-1.5 sm:px-3 [text-shadow:0_1px_8px_black] ${sharedBackdrop ? "[@media(max-height:420px)]:px-1.5 [@media(max-height:420px)]:py-0.5" : "[@media(max-height:320px)]:px-1.5 [@media(max-height:320px)]:py-0.5"}`}>
            <dt className={`max-w-full break-words font-serif text-lg leading-tight sm:text-xl md:text-3xl [overflow-wrap:anywhere] ${sharedBackdrop ? "[@media(max-height:420px)]:text-xs" : "[@media(max-height:320px)]:text-xs"}`}>{name(id, roster)}</dt>
            <dd className={`mt-1 flex flex-wrap items-baseline justify-center gap-x-1.5 text-xl font-semibold leading-tight sm:text-2xl ${sharedBackdrop ? "[@media(max-height:420px)]:mt-0 [@media(max-height:420px)]:text-xs" : "[@media(max-height:320px)]:mt-0 [@media(max-height:320px)]:text-xs"}`} aria-label={`${name(id, roster)}: ${totals[id] ?? 0} exit vote${totals[id] === 1 ? "" : "s"}`}>
              <span>{totals[id] ?? 0}</span><span className={`text-xs font-normal text-white/70 sm:text-sm ${sharedBackdrop ? "[@media(max-height:420px)]:text-[10px]" : "[@media(max-height:320px)]:text-[10px]"}`}>Exit votes</span>
            </dd>
            <p
              aria-hidden={!eliminatedId || undefined}
              data-two-names-status={eliminatedId ? (id === eliminatedId ? "eliminated" : "safe") : "pending"}
              className={`mt-1 min-h-4 text-xs font-semibold uppercase leading-4 tracking-widest ${sharedBackdrop ? "[@media(max-height:420px)]:mt-0 [@media(max-height:420px)]:min-h-3 [@media(max-height:420px)]:text-[9px] [@media(max-height:420px)]:leading-3" : "[@media(max-height:320px)]:mt-0 [@media(max-height:320px)]:min-h-3 [@media(max-height:320px)]:text-[9px] [@media(max-height:320px)]:leading-3"} ${
                eliminatedId
                  ? id === eliminatedId ? "text-[#ff7b91]" : "text-[#e7bd70]"
                  : "invisible select-none"
              }`}
            >
              {eliminatedId ? (id === eliminatedId ? "Eliminated" : "Safe") : "\u00A0"}
            </p>
          </div>
        </div>)}
      </dl>
      <div data-two-names-portrait-row className="mx-auto grid min-h-0 w-full max-w-6xl flex-1 grid-cols-2 gap-3 sm:gap-4 md:gap-12">
        {ids?.map(id => <div key={id} data-two-names-portrait-slot={id} className="flex min-h-0 min-w-0 flex-col items-center">
          <CharacterArt player={player(id, roster)} />
        </div>)}
      </div>
    </div>
  </section>;
}

export function TwoNamesVoteStage({ cue, roster }: {
  cue: Extract<FormatPresentationCue, { kind: "format_roll_call" | "format_aggregate" }>;
  roster: readonly FormatPresentationRosterPlayer[];
}) {
  const aggregate = cue.after.resolution?.aggregate;
  const finalistPlayerIds = aggregate?.capability === "two_names" ? aggregate.finalistPlayerIds : cue.after.twoNames?.finalistPlayerIds;
  if (!finalistPlayerIds) return null;
  const isResult = cue.kind === "format_aggregate";
  // During roll call count only the published receipts, never the final aggregate.
  const totals = isResult && aggregate?.capability === "two_names" ? aggregate.totals : Object.fromEntries(finalistPlayerIds.map((id) => [
    id, cue.after.revealedBallots.filter((ballot) => ballot.targetId === id).length,
  ]));
  const tied = totals[finalistPlayerIds[0]] === totals[finalistPlayerIds[1]];
  return (
    <section data-format-cue={cue.kind} className="w-full max-w-2xl px-4 py-3" aria-live="polite">
      <p className="mb-5 text-center text-xs uppercase tracking-[0.25em] text-white/60">
        {isResult ? (tied ? "Tie · Empowered decides" : "Result locked") : `Roll call · ${cue.rollCallIndex + 1} of ${cue.rollCallCount}`}
      </p>
      <dl aria-label="Two Names vote totals" className="flex justify-center gap-10 text-center">
        {finalistPlayerIds.map(id => <div key={id}>
          <dt className="font-medium text-white">{name(id, roster)}</dt>
          <dd className="mt-2 text-3xl font-semibold text-white" aria-label={`${name(id, roster)}: ${totals[id] ?? 0} exit vote${totals[id] === 1 ? "" : "s"}`}>
            {totals[id] ?? 0}<span className="block text-xs font-normal text-white/50">Exit votes</span>
          </dd>
        </div>)}
      </dl>
      {cue.kind === "format_roll_call" ? (
        <p className="mt-5 text-center text-sm text-white/80">
          <strong>{name(cue.ballot.voterId, roster)}</strong> votes to exit <strong>{cue.ballot.targetId ? name(cue.ballot.targetId, roster) : "—"}</strong>
        </p>
      ) : null}
      {!isResult && tied ? <p className="mt-3 text-center text-xs uppercase tracking-widest text-[#e7bd70]">Tie</p> : null}
    </section>
  );
}

function RoleAnchor({ player: source, role, side, compact = false }: {
  player: FormatPresentationRosterPlayer;
  role: "Empowered" | "Override";
  side: "left" | "right";
  compact?: boolean;
}) {
  return (
    <div
      className={`${compact ? "relative" : "absolute top-4 z-20 md:top-7 [@media(max-height:320px)]:top-1"} ${!compact && side === "left" ? "left-3 md:left-8" : ""} ${!compact && side === "right" ? "right-3 md:right-8" : ""} flex items-center gap-2 rounded-full border border-white/10 bg-black/50 py-1.5 pl-1.5 pr-3 [@media(max-height:320px)]:py-0.5 [@media(max-height:320px)]:pl-1 [@media(max-height:320px)]:pr-2`}
    >
      <Avatar player={source} size="8" />
      <span className="min-w-0 text-left">
        <span className={`block text-[9px] font-semibold uppercase tracking-[0.22em] ${role === "Empowered" ? "text-[#e7bd70]" : "text-[#a68cff]"}`}>{role}</span>
        <span className="block max-w-20 truncate text-xs text-white/80 sm:max-w-28" title={source.name}>{source.name}</span>
      </span>
    </div>
  );
}

// The same clock drives playback and exports; no wall-clock CSS transition.
function NomineeOverrideHandoff({ids, holderId, roster, elapsedMs, immediate}: {
  ids: [string, string];
  holderId: string;
  roster: readonly FormatPresentationRosterPlayer[];
  elapsedMs: number;
  immediate: boolean;
}) {
  const fraction = immediate ? 1 : Math.min(1, Math.max(0, elapsedMs / 1000));
  const progress = fraction * fraction * (3 - 2 * fraction);
  return <div data-two-names-handoff="nominee-to-override"
    className="flex min-h-0 w-full flex-1 flex-col [--pair-gap:1rem] [--name-start:1.25rem] [--name-end:1.875rem] md:[--pair-gap:3rem] md:[--name-start:1.875rem] md:[--name-end:3rem]"
    style={{"--handoff": progress} as CSSProperties}>
    <p className="mb-3 flex min-h-12 shrink-0 items-center justify-center text-center text-xl font-semibold uppercase leading-tight tracking-[0.16em] text-[#a68cff] md:min-h-9 md:text-3xl [@media(max-height:360px)]:mb-1.5 [@media(max-height:360px)]:min-h-6 [@media(max-height:360px)]:text-base">Override</p>
    <div className="relative min-h-0 w-full flex-1" style={{"--pair-width":"min(100%, 72rem)", "--card-width":"calc((var(--pair-width) - var(--pair-gap)) / 2)"} as CSSProperties}>
      {ids.map((id, index) => {
        const selected = id === holderId;
        if (!selected && fraction >= 1) return null;
        const sourceLeft = `calc((100% - var(--pair-width)) / 2 + ${index} * (var(--card-width) + var(--pair-gap)))`;
        return <article key={id} data-override-handoff-player={id}
          className="absolute inset-y-0 flex min-h-0 flex-col items-center text-center"
          style={{
            left:selected ? `calc((1 - var(--handoff)) * (${sourceLeft}))` : sourceLeft,
            width:selected ? "calc(var(--card-width) + (100% - var(--card-width)) * var(--handoff))" : "var(--card-width)",
            opacity:selected ? 1 : 1 - Math.min(1, fraction * 2),
          }}>
          <h2 className="mb-1 shrink-0 font-serif leading-tight [text-shadow:0_1px_10px_black]" style={{fontSize:selected ? "calc(var(--name-start) + (var(--name-end) - var(--name-start)) * var(--handoff))" : "var(--name-start)"}}>{name(id, roster)}</h2>
          <p className="mb-2 shrink-0 overflow-hidden text-[9px] font-semibold uppercase tracking-[0.28em] text-[#ff7b91]"
            style={{height:16 * (selected ? 1 - progress : 1), opacity:selected ? 1 - progress : 1}}>Nominated</p>
          <CharacterArt player={player(id, roster)} portraitScale={selected ? 1 + progress : 1} />
        </article>;
      })}
    </div>
  </div>;
}

function PortraitReveal({ player: source, label, tone }: {
  player: FormatPresentationRosterPlayer;
  label: string;
  tone: "gold" | "violet";
}) {
  return (
    <div data-two-names-reveal="portrait" className="flex min-h-0 w-full flex-1 flex-col text-center">
      <p className={`shrink-0 text-xl font-semibold uppercase tracking-[0.16em] [text-shadow:0_1px_10px_black] md:text-3xl ${tone === "gold" ? "text-[#e7bd70]" : "text-[#a68cff]"}`}>{label}</p>
      <h2 className="mt-1 mb-2 shrink-0 font-serif text-3xl [text-shadow:0_1px_12px_black] md:text-5xl" title={source.name}>{source.name}</h2>
      <CharacterArt player={source} prominent />
    </div>
  );
}

function DossierPair({ ids, roster, removedId, enteringId, reveal = false }: {
  ids: [string, string];
  roster: readonly FormatPresentationRosterPlayer[];
  removedId?: string;
  enteringId?: string;
  reveal?: boolean;
}) {
  return (
    <div className="mx-auto grid min-h-0 w-full max-w-6xl flex-1 grid-cols-2 grid-rows-[auto_minmax(0,1fr)] gap-x-4 md:gap-x-12">
      {ids.map((id, index) => (
        <article
          key={id}
          data-nominee-id={id}
          data-two-names-reveal={reveal && (!enteringId || enteringId === id) ? "dossier" : undefined}
          data-dossier-index={index}
          style={{ opacity: removedId === id ? 0.28 : 1 }}
          className="relative row-span-2 grid min-h-0 min-w-0 grid-rows-subgrid justify-items-center"
        >
          <div data-two-names-nominee-header={id} className="flex max-w-full flex-col items-center justify-end pb-2 text-center [@media(max-height:320px)]:pb-0.5">
            <h3 className="max-w-full break-words text-center font-serif text-xl leading-tight [text-shadow:0_1px_10px_black] md:text-3xl [overflow-wrap:anywhere] [@media(max-height:320px)]:text-xs" title={name(id, roster)}>{name(id, roster)}</h3>
            <p className="mt-1 text-[9px] font-semibold uppercase tracking-[0.28em] text-[#ff7b91] [@media(max-height:320px)]:mt-0 [@media(max-height:320px)]:text-[8px]">Nominated</p>
          </div>
          <div data-two-names-portrait-slot={id} className="flex min-h-0 w-full flex-col items-center">
            <CharacterArt player={player(id, roster)} />
          </div>
          {removedId === id ? <span className="absolute left-[12%] top-1/2 h-0.5 w-[76%] -rotate-12 bg-[#ff7b91] shadow-[0_0_16px_rgba(255,123,145,0.65)]" aria-label="Removed" /> : null}
        </article>
      ))}
    </div>
  );
}

function Plea({ cue, roster, elapsedMs }: {
  cue: Extract<TwoNamesCue, { kind: "two_names_plea" }>;
  roster: readonly FormatPresentationRosterPlayer[];
  elapsedMs: number;
}) {
  const source = player(cue.speakerId, roster);
  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col gap-5 text-left">
      <div className="flex shrink-0 items-center gap-4">
        <Avatar player={source} size="16" />
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-[0.3em] text-[#ff7b91]">Final plea · {cue.ordinal + 1} of 2</p>
          <h2 className="mt-2 break-words font-serif text-3xl md:text-4xl">{source.name}</h2>
        </div>
      </div>
      <blockquote aria-label={`${source.name}'s final plea`} className="flex min-h-0 flex-1 flex-col break-words font-serif text-lg leading-relaxed text-white/85 md:text-xl">
        <TimedSpeech advancePart="speech" text={cue.status === "accepted" ? `“${cue.text}”` : "No plea was received"} elapsedMs={elapsedMs} />
      </blockquote>
    </div>
  );
}

function Avatar({ player: source, size }: { player: FormatPresentationRosterPlayer; size: "8" | "16" | "32" }) {
  return <GamePlayerAvatarPreview player={{ ...source, persona: source.persona ?? "" }} size={size} />;
}

/** The visual API selects the cutout, or original full body when no cutout exists. */
function CharacterArt({player: source, prominent = false, portraitScale = 1}: {player: FormatPresentationRosterPlayer; prominent?: boolean; portraitScale?: number}) {
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const body = source.fullBodyReferenceUrl;
  if (!body || body === failedSource) return <div data-two-names-art="portrait" className="flex min-h-0 flex-1 items-center justify-center"><div style={{transform:`scale(${portraitScale})`}}><Avatar player={source} size={prominent ? "32" : "16"} /></div></div>;
  return <div data-two-names-art="full-body" className="relative mx-auto min-h-0 w-full flex-1">
    {/* eslint-disable-next-line @next/next/no-img-element -- frozen cutout with historical portrait fallback */}
    <img src={body} alt={source.name} className="absolute inset-0 h-full w-full object-contain object-bottom drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]" onError={event => void characterImageError(event, () => setFailedSource(body))} />
  </div>;
}

function player(id: string, roster: readonly FormatPresentationRosterPlayer[]): FormatPresentationRosterPlayer {
  return roster.find((entry) => entry.id === id) ?? { id, name: id, persona: "" };
}

function name(id: string, roster: readonly FormatPresentationRosterPlayer[]): string {
  return player(id, roster).name;
}
