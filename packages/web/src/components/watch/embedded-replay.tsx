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
  contained: boolean;
}) {
  const [data, setData] = useState<{ game: GameDetail; messages: TranscriptEntry[]; frames: GameWatchReplayFrame[] }>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), cache: "no-store" as const };
    const path = `/api/games/${encodeURIComponent(slug)}`;
    void Promise.all([
      anonymousApiFetch<GameDetail>(path, options),
      anonymousApiFetch<TranscriptEntry[]>(`${path}/transcript`, options),
      anonymousApiFetch<GameWatchReplayFrame[]>(`${path}/replay-watch-frames`, options),
    ])
      .then(([game, messages, frames]) => {
        if (controller.signal.aborted) return;
        if (game.status !== "completed") throw new Error("This replay is not available yet.");
        setData({ game, messages, frames });
      })
      .catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load replay.");
      });
    return () => controller.abort();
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
  return (
    <div
      className={`${contained ? "relative flex h-full min-h-0 flex-1 flex-col" : "fixed inset-0"} overflow-hidden bg-black`}
      data-watch-mode="embed"
    >
      <InfluencePlayer
        game={data.game}
        messages={data.messages}
        players={data.game.players}
        replayFrames={data.frames}
        startSequence={startSequence}
        startCue={startCue}
        jumpRequest={jumpRequest}
        chromeTheme={chromeTheme}
        readOnlyEmbed={readOnlyEmbed}
        externalMuted={externalMuted}
        onReady={onReady}
        embedded
        anonymous
      />
    </div>
  );
}
