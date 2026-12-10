"use client";
import dynamic from "next/dynamic";
import {useEffect, useState} from "react";
import {anonymousApiFetch, type GameDetail, type TranscriptEntry, type GameWatchReplayFrame} from "@/lib/api";
import type {PlayerCardGame} from "@/lib/player-card";
import type {WerewolfAudience} from "@influence/engine/werewolf/observation";
import {WatchWaiting} from "./watch-waiting";
const InfluencePlayer = dynamic(() => import("@/app/games/[slug]/components/dramatic-replay-viewer").then(m => m.DramaticReplayViewer), {loading:() => <WatchWaiting label="Loading player…" />});
const WerewolfPlayer = dynamic(() => import("@/components/games/werewolf/werewolf-viewer").then(m => m.WerewolfViewer), {loading:() => <WatchWaiting label="Loading player…" />});
export interface ExternalMuteState {
  muted: boolean;
  version: number;
}

export interface EmbeddedReplayJump {
  id: number;
  sequence?: number;
  cursor?: number;
  step?: number;
  cue?: string;
}

export interface EmbeddedReplayPosition {
  sequence?: number;
  cursor?: number;
  round?: number;
  day?: number;
  phase?: string;
}

export function EmbeddedReplay({
  game,
  audience,
  onAudienceChange,
  startCursor,
  startStep,
  startSequence,
  startCue,
  jumpRequest,
  chromeTheme = "dark",
  readOnlyEmbed = false,
  externalMuted,
  onReady,
  onPositionChange,
  contained = false,
}: {
  game: Pick<PlayerCardGame, "id" | "slug" | "gameKind" | "status" | "title">;
  audience: WerewolfAudience;
  onAudienceChange?: (audience: WerewolfAudience) => void;
  startCursor?: number;
  startStep?: number;
  startSequence?: number;
  startCue?: string;
  jumpRequest?: EmbeddedReplayJump;
  chromeTheme?: "dark" | "light";
  readOnlyEmbed?: boolean;
  externalMuted?: ExternalMuteState;
  onReady?: () => void;
  onPositionChange?: (position: EmbeddedReplayPosition) => void;
  contained?: boolean;
}) {
  if (game.gameKind === "werewolf") {
    return (
      <WerewolfPlayer
        slug={game.slug}
        title={game.title}
        audience={audience}
        onAudienceChange={onAudienceChange}
        startCursor={startCursor}
        startStep={startStep}
        startCue={startCue}
        jumpRequest={
          jumpRequest && jumpRequest.cursor !== undefined
            ? { id: jumpRequest.id, cursor: jumpRequest.cursor, step: jumpRequest.step, cue: jumpRequest.cue }
            : undefined
        }
        chromeTheme={chromeTheme}
        readOnlyEmbed={readOnlyEmbed}
        externalMuted={externalMuted}
        onReady={onReady}
        onPositionChange={onPositionChange}
        contained={contained}
        embedded
      />
    );
  }
  return (
    <InfluenceReplay
      contained={contained}
      key={game.id}
      slug={game.slug}
      startSequence={startSequence}
      startCue={startCue}
      jumpRequest={
        jumpRequest
          ? { id: jumpRequest.id, sequence: jumpRequest.sequence, cue: jumpRequest.cue }
          : undefined
      }
      chromeTheme={chromeTheme}
      readOnlyEmbed={readOnlyEmbed}
      externalMuted={externalMuted}
      onReady={onReady}
      onPositionChange={onPositionChange}
    />
  );
}
function InfluenceReplay({
  slug,
  startSequence,
  startCue,
  jumpRequest,
  chromeTheme,
  readOnlyEmbed,
  externalMuted,
  onReady,
  onPositionChange,
  contained,
}: {
  slug: string;
  startSequence?: number;
  startCue?: string;
  jumpRequest?: { id: number; sequence?: number; cue?: string };
  chromeTheme: "dark" | "light";
  readOnlyEmbed: boolean;
  externalMuted?: ExternalMuteState;
  onReady?: () => void;
  onPositionChange?: (position: EmbeddedReplayPosition) => void;
  contained: boolean;
}) {
  const [data, setData] = useState<{ game: GameDetail; messages: TranscriptEntry[]; frames: GameWatchReplayFrame[] }>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let activeController: AbortController | null = null;
    const path = `/api/games/${encodeURIComponent(slug)}`;

    const loadSnapshot = (isInitial: boolean) => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), cache: "no-store" as const };
      void Promise.all([
        anonymousApiFetch<GameDetail>(path, options),
        anonymousApiFetch<TranscriptEntry[]>(`${path}/transcript`, options),
        anonymousApiFetch<GameWatchReplayFrame[]>(`${path}/replay-watch-frames`, options),
      ])
        .then(([game, messages, frames]) => {
          if (!active || controller.signal.aborted) return;
          if (game.status === "waiting") {
            throw new Error("This match has not started yet.");
          }
          setData({ game, messages, frames });
          if (game.status === "in_progress") {
            pollTimer = setTimeout(() => loadSnapshot(false), 4000);
          }
        })
        .catch(cause => {
          if (!active || controller.signal.aborted) return;
          if (isInitial) {
            setError(cause instanceof Error ? cause.message : "Could not load replay.");
          } else {
            pollTimer = setTimeout(() => loadSnapshot(false), 6000);
          }
        });
    };

    loadSnapshot(true);
    return () => {
      active = false;
      if (pollTimer !== null) clearTimeout(pollTimer);
      activeController?.abort();
    };
  }, [slug, attempt]);
  if (error) {
    return (
      <div
        role="alert"
        className={`flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm ${
          chromeTheme === "light" ? "bg-[#f7f6f3] text-zinc-800" : "bg-[#0a0a0f] text-white/80"
        }`}
      >
        <p>Could not load this replay.</p>
        <button
          type="button"
          onClick={() => {
            setError(undefined);
            setAttempt(value => value + 1);
          }}
          className={`inline-flex min-h-10 items-center rounded-lg border px-4 text-xs font-medium ${
            chromeTheme === "light"
              ? "border-black/15 bg-white text-zinc-900 hover:bg-black/5"
              : "border-white/20 bg-white/5 text-white hover:bg-white/10"
          }`}
        >
          Try again
        </button>
      </div>
    );
  }
  if (!data) return <WatchWaiting label="Loading replay…" />;
  if (data.game.status === "in_progress" && data.frames.length === 0 && data.messages.length === 0) {
    return <WatchWaiting label="Match in progress — waiting for opening scene…" />;
  }
  const isLive = data.game.status === "in_progress";
  const haltedMessage =
    data.game.status === "cancelled"
      ? "An operator stopped this match. Committed play remains available."
      : data.game.status === "suspended"
        ? "This match is paused. Committed play remains available."
        : null;
  return (
    <div
      className={`${contained ? "relative flex h-full min-h-0 flex-1 flex-col" : "fixed inset-0 flex flex-col"} overflow-hidden bg-black`}
      data-watch-mode="embed"
    >
      {haltedMessage ? (
        <p role="status" className="shrink-0 bg-amber-950/80 px-3 py-1.5 text-xs text-amber-100">
          {haltedMessage}
        </p>
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <InfluencePlayer
          game={data.game}
          messages={data.messages}
          players={data.game.players}
          replayFrames={data.frames}
          live={isLive}
          connStatus={isLive ? "live" : "replay"}
          startSequence={startSequence}
          startCue={startCue}
          jumpRequest={jumpRequest}
          chromeTheme={chromeTheme}
          readOnlyEmbed={readOnlyEmbed}
          externalMuted={externalMuted}
          onReady={onReady}
          onPlaybackStateChange={
            onPositionChange
              ? state => {
                  onPositionChange({
                    sequence: state.canonicalSequence ?? undefined,
                    round: state.round,
                    phase: state.phase,
                  });
                }
              : undefined
          }
          embedded
          anonymous
        />
      </div>
    </div>
  );
}
