"use client";

import {characterImageError} from "@/components/character/image-error";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { GamePlayer } from "@/lib/api";
import { resolveAgentAvatarUrl } from "@/components/agent-avatar";
import styles from "./winner-scene.module.css";
import { WINNER_PAGE_SIZE, winnerScenePage } from "./winner-scene-timing";

export interface WinnerSceneBeat {
  kind: "winner";
  backgroundUrl?: string;
  counts?:Array<{name:string;votes:number}>;
  winner: GamePlayer & { fullBodyReferenceUrl?: string | null };
  standings: Array<GamePlayer & { placement: number | null; juryMember: boolean }>;
}

type Standing = WinnerSceneBeat["standings"][number];
const ROSTER_TILE_WIDTH = 68;

function placementLabel(standings: Standing[]): string {
  const places = standings.map(player => player.placement);
  if (places.length === 1) return `Place ${places[0]}`;
  const contiguous = places.length > 2 && places.every((place, index) => place === places[0]! + index);
  return `Places ${contiguous ? `${places[0]}–${places.at(-1)}` : places.join(" & ")}`;
}

/** The final tableau stays visible after the director stops, including while paused. */
export function WinnerScene({ beat, elapsedMs }: { beat: WinnerSceneBeat; elapsedMs: number }) {
  const [failedBody, setFailedBody] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [inlineRoster, setInlineRoster] = useState(false);
  const availableRef = useRef<HTMLDivElement>(null);
  const galleryRef = useRef<HTMLDivElement>(null);
  const remaining = beat.standings.filter(player => player.placement === null || player.placement > 4);
  const jury = remaining.filter(player => player.juryMember);
  const rest = remaining.filter(player => !player.juryMember);
  const bothGroups = jury.length > 0 && rest.length > 0;
  useLayoutEffect(() => {
    const available = availableRef.current;
    const gallery = galleryRef.current;
    if (!available || !gallery) return;
    const measure = () => {
      const width = available.clientWidth;
      setInlineRoster(bothGroups && width >= remaining.length * ROSTER_TILE_WIDTH);
      setShowAll(width >= 162 && gallery.offsetHeight <= available.clientHeight);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(available);
    observer.observe(gallery);
    measure();
    return () => observer.disconnect();
  }, [bothGroups, remaining.length, beat.standings.length]);
  const { winner } = beat;
  const fullBody = winner.fullBodyReferenceUrl && winner.fullBodyReferenceUrl !== failedBody ? winner.fullBodyReferenceUrl : null;
  const portrait = resolveAgentAvatarUrl(winner.avatarUrl, winner.persona, winner.name, winner.personaKey);
  const finalists = beat.standings.filter(player => player.placement !== null && player.placement <= 4);
  const ordered = [...finalists, ...jury, ...rest];
  const page = winnerScenePage(elapsedMs, ordered.length);
  const visible = ordered.slice(page * WINNER_PAGE_SIZE, (page + 1) * WINNER_PAGE_SIZE);
  return <section aria-label="Final standings" data-winner-scene data-winner-layout={showAll ? "gallery" : "paged"} className={styles.scene} style={beat.backgroundUrl ? {backgroundImage:`linear-gradient(90deg,rgba(0,0,0,.25),rgba(0,0,0,.45)),url("${beat.backgroundUrl}")`, backgroundSize:"cover",backgroundPosition:"center"} : undefined}>
    <div className={styles.layout}>
      <div className={styles.winner} data-winner-hero>
        <header className={styles.heading}>
          <p className={styles.eyebrow}>Winner</p>
          <h2>{winner.name} wins The House.</h2>
        </header>
        <div className={styles.winnerImage} data-winner-image={fullBody ? "full-body" : "portrait"}>
          {/* eslint-disable-next-line @next/next/no-img-element -- frozen game artwork must retain the complete body */}
          <img key={fullBody ?? portrait} src={fullBody ?? portrait} alt={winner.name} onError={fullBody ? event => void characterImageError(event, () => setFailedBody(fullBody)) : undefined} />
        </div>
      </div>
      {(ordered.length > 0 || beat.counts) && <div className={styles.remaining} data-winner-standings>
        {beat.counts && <p data-winner-votes className={styles.counts}>Jury vote · {beat.counts.map(row=>`${row.name}: ${row.votes}`).join(" · ")}</p>}
        {ordered.length > 0 && <div className={styles.standingsSpace} ref={availableRef}>
          <div ref={galleryRef} className={styles.gallery} aria-hidden={!showAll} data-visible={showAll}>
            <StandingGroup members={finalists} className={styles.podium} active={showAll} />
            {remaining.length > 0 && <div className={styles.galleryRoster} data-winner-roster data-inline={inlineRoster}
              style={{ "--roster-size": remaining.length } as CSSProperties}>
              <StandingGroup members={jury} label="Jury" className={styles.galleryCast} active={showAll} />
              <StandingGroup members={rest} label="Rest of the cast" className={styles.galleryCast} active={showAll} />
            </div>}
          </div>
          {!showAll && <div className={styles.pages} data-winner-page={page}>
            <StandingGroup members={visible.filter(player => finalists.includes(player))} className={styles.cast} />
            <StandingGroup members={visible.filter(player => jury.includes(player))} label="Jury" className={styles.cast} />
            <StandingGroup members={visible.filter(player => rest.includes(player))} label="Rest of the cast" className={styles.cast} />
          </div>}
        </div>}
      </div>}
    </div>
  </section>;
}

function StandingGroup({members, label, className, active = true}: {members: Standing[]; label?: string; className: string; active?: boolean}) {
  if (!members.length) return null;
  const heading = label ?? placementLabel(members);
  return <div style={{ "--group-size": members.length } as CSSProperties}>
    <h3 className={styles.eyebrow}>{heading}</h3>
    <ol aria-label={heading} className={className}>
      {members.map(player => <PlacementPortrait key={player.id} player={player} active={active} />)}
    </ol>
  </div>;
}

function PlacementPortrait({ player, active }: { player: Standing; active: boolean }) {
  return <li value={player.placement ?? undefined} data-winner-player={active ? player.id : undefined}
    data-placement={active ? player.placement ?? "unknown" : undefined} className={styles.placement}>
    <div className={styles.headshot}>
      {/* eslint-disable-next-line @next/next/no-img-element -- saved game headshot */}
      <img src={resolveAgentAvatarUrl(player.avatarUrl, player.persona, player.name, player.personaKey)} alt={player.name} />
      {player.placement !== null && <span aria-hidden="true" className={styles.rank}>{player.placement}</span>}
    </div>
    <div className={styles.caption}>
      <p>{player.name}</p>
      {player.juryMember && player.placement !== null && player.placement <= 4 && <span className={styles.unavailable} data-winner-status>Jury</span>}
      <span className={player.placement === null ? styles.unavailable : "sr-only"}>{player.placement === null ? "Placement unavailable" : `Place ${player.placement}`}</span>
    </div>
  </li>;
}
