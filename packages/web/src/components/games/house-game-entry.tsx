"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AUTH_GENERATION_KEY, useAuth } from "@/hooks/use-auth";
import { useReplayShare } from "@/components/watch/use-replay-share";
import { EpisodeLanding } from "@/app/games/episode-landing";
import { WerewolfEntry } from "./werewolf/werewolf-entry";
import { GameSiteEntry } from "./game-site-entry";
import { GameEntryError, GameEntryLoading, GameEntrySkeleton } from "./game-entry-loading";
import {
  ApiError,
  isDatabaseWakingError,
  type EpisodePreview,
  type GameDetail,
  type GameWatchReplayFrame,
  type PublicPostgameMediaResponse,
  type TranscriptEntry,
} from "@/lib/api";
import { getGameEntry, type GameEntryIdentity } from "@/lib/game-entry";
import { parseReplayAudience, parseReplayCursor } from "@/lib/game-links";
import type { WerewolfLobbyData } from "@/lib/werewolf-api";

const WerewolfResults = dynamic(() => import("./werewolf/werewolf-results").then(m => m.WerewolfResultsPage), { loading: () => <GameEntrySkeleton results /> });
const InfluenceResults = dynamic(() => import("@/app/games/[slug]/components/influence-results-entry").then(m => m.InfluenceResultsEntry), { loading: () => <GameEntrySkeleton results /> });
const GameViewer = dynamic(() => import("@/app/games/[slug]/game-viewer").then(m => m.GameViewer));
const Highlights = dynamic(() => import("@/app/games/[slug]/highlights/house-cuts-client").then(m => m.HouseCutsClient));
const PuzzlerEntry = dynamic(() => import("./puzzler/puzzler-entry").then(m => m.PuzzlerEntry), { loading: () => <GameEntryLoading /> });

export interface HouseGameEntryProps {
  slug: string;
  mode: "entry" | "replay" | "results" | "highlights";
  identity?: GameEntryIdentity;
  initialStatus?: number;
  initialGame?: GameDetail;
  initialWerewolfLobby?: WerewolfLobbyData;
  initialPreview?: EpisodePreview;
  initialPostgameMedia?: PublicPostgameMediaResponse;
  initialMessages?: TranscriptEntry[];
  initialReplayFrames?: GameWatchReplayFrame[];
  audience?: string | string[];
  cursor?: string | string[];
  startSequence?: number;
  scene?: string;
}

export function HouseGameEntry(props: HouseGameEntryProps) {
  // Capture and freeze the original replay share URL above the account-dependent
  // identity query so switching accounts (which temporarily renders GameEntryLoading
  // while re-fetching identity) never rereads an in-player Werewolf history.replaceState URL.
  const entryShare = useReplayShare(props.mode === "replay");
  const rawAudience = parseReplayAudience(props.audience);
  if (props.mode === "replay" && !entryShare.ready) {
    return <GameEntryLoading />;
  }
  const entryScope = `${props.slug}:${props.mode}:${rawAudience === "invalid" ? "" : (rawAudience ?? "")}`;
  return <HouseGameEntryLoaded key={entryScope} {...props} entryShare={entryShare} />;
}

function HouseGameEntryLoaded(
  props: HouseGameEntryProps & { entryShare: ReturnType<typeof useReplayShare> },
) {
  const [frozenEntryShare] = useState(() => props.entryShare);
  // Public cards never bootstrap a competition. Resolve the URL with the current
  // House session, including after login, logout or a change of operator grants.
  const { account, authenticated, ready } = useAuth();
  const operator = authenticated && account?.permissions.includes("manage_competitions");
  const generation = authenticated && typeof window !== "undefined" ? localStorage.getItem(AUTH_GENERATION_KEY) : null;
  const query = useQuery({
    queryKey: ["house-entry", props.slug, account?.id, generation, operator],
    queryFn: ({ signal }) => getGameEntry(props.slug, AbortSignal.any([signal, AbortSignal.timeout(45_000)])),
    enabled: !props.identity && ready,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: operator === true,
  });
  const identity = props.identity ?? (query.isSuccess && query.isFetchedAfterMount ? query.data : undefined);
  if (!identity) {
    if (query.isFetching || !query.error) return <GameEntryLoading results={props.mode === "results"} />;
    return <GameEntryError
      missing={query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)}
      waking={isDatabaseWakingError(query.error)}
      onRetry={() => void query.refetch()}
    />;
  }

  if (identity.gameKind === "puzzler") {
    if (!operator || props.identity || props.mode === "highlights" || props.startSequence !== undefined) {
      return <GameEntryError missing onRetry={() => void query.refetch()} />;
    }
    return <PuzzlerEntry key={identity.id} gameId={identity.id} slug={identity.slug} results={props.mode === "results"} />;
  }
  if (props.mode === "highlights") return <GameSiteEntry><Highlights slug={identity.slug} selectedId={props.scene} audience={Array.isArray(props.audience) ? props.audience[0] : props.audience} /></GameSiteEntry>;
  if (identity.gameKind === "werewolf") {
    if (props.startSequence !== undefined) {
      return <GameSiteEntry><h1>Game page not found</h1></GameSiteEntry>;
    }
    if (props.mode === "results") return <GameSiteEntry><WerewolfResults key={identity.id} slug={identity.slug} /></GameSiteEntry>;
    const audience = parseReplayAudience(props.audience);
    const cursor = parseReplayCursor(props.cursor);
    if (audience === "invalid" || cursor === "invalid" || (cursor !== undefined && audience === undefined)) {
      return <GameSiteEntry><p role="alert">Invalid replay link. Choose Mystery or Omniscient from the game page.</p></GameSiteEntry>;
    }
    return <WerewolfEntry slug={identity.slug} audience={audience}
      replay={props.mode === "replay"} startCursor={cursor} initialGame={props.initialWerewolfLobby} initialMedia={props.initialPostgameMedia} initialEntryShare={frozenEntryShare} />;
  }

  if (props.mode === "entry") {
    return <EpisodeLanding key={identity.id} slug={identity.slug} initialGame={props.initialGame} initialPreview={props.initialPreview} initialMedia={props.initialPostgameMedia} />;
  }
  if (props.mode === "results") {
    return <GameSiteEntry><InfluenceResults key={identity.id} slug={identity.slug} initialGame={props.initialGame} /></GameSiteEntry>;
  }
  return <GameViewer
    key={identity.id}
    gameId={identity.slug}
    completedMode={props.mode}
    initialGame={props.initialGame}
    initialMessages={props.initialMessages}
    initialReplayFrames={props.initialReplayFrames}
    startSequence={props.startSequence}
  />;
}
