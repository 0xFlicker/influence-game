"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PublishedHouseCut } from "@influence/engine/house-cuts/publication";
import type { PlayerCardMetadataGame } from "@/lib/player-card";
import {
  buildCanonicalReplayUrl,
  buildEmbedReadyMessage,
  isAllowedEmbedParentOrigin,
  parseCutReplayTarget,
  parseEmbedConfigMessage,
  type EmbedAudience,
  type EmbedGameKind,
  type EmbedSurface,
  type EmbedTheme,
  type EmbedView,
} from "@/lib/embed-contract";
import { EmbedReplayShell } from "./embed-replay-shell";
import type { ExternalMuteState } from "./embedded-replay";
import styles from "./embed-replay-shell.module.css";

export interface FeaturedEmbedMatch {
  game: Pick<PlayerCardMetadataGame, "id" | "slug" | "gameKind" | "status" | "title">;
  castNames: string[];
  audience: EmbedAudience;
  cuts: PublishedHouseCut[];
}

export function EmbedFeaturedShell({
  matches,
  initialTheme,
  initialView,
  initialFilter = "all",
  canonicalOrigin,
  extraAllowedOrigins,
  embedSurface = "web",
}: {
  matches: FeaturedEmbedMatch[];
  initialTheme: EmbedTheme;
  initialView: EmbedView;
  initialFilter?: "all" | EmbedGameKind;
  canonicalOrigin: string;
  extraAllowedOrigins: string[];
  embedSurface?: EmbedSurface;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [theme, setTheme] = useState<EmbedTheme>(initialTheme);
  const [externalMuted, setExternalMuted] = useState<ExternalMuteState | undefined>(undefined);
  const [containerWidth, setContainerWidth] = useState<number>(initialView === "compact" ? 375 : 860);
  const [filter, setFilter] = useState<"all" | EmbedGameKind>(initialFilter);
  const [selected, setSelected] = useState<{
    match: FeaturedEmbedMatch;
    cut?: PublishedHouseCut;
  } | null>(null);
  const readySentRef = useRef(false);

  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const measure = () => setContainerWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleMessage = (event: MessageEvent) => {
      if (window.parent && window.parent !== window && event.source !== window.parent) return;
      if (
        embedSurface !== "mcp"
        && !isAllowedEmbedParentOrigin(event.origin, window.location.origin, extraAllowedOrigins)
      ) {
        return;
      }
      const config = parseEmbedConfigMessage(event.data);
      if (!config) return;
      if (config.theme !== undefined) setTheme(config.theme);
      if (config.muted !== undefined) {
        setExternalMuted(prev => ({ muted: config.muted!, version: (prev?.version ?? 0) + 1 }));
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [extraAllowedOrigins, embedSurface]);

  useEffect(() => {
    if (readySentRef.current || matches.length === 0) return;
    readySentRef.current = true;
    if (typeof window === "undefined" || !window.parent || window.parent === window) return;
    const lead = matches[0]!;
    const payload = buildEmbedReadyMessage({
      slug: lead.game.slug,
      gameKind: lead.game.gameKind,
      title: lead.game.title,
      canonicalUrl: buildCanonicalReplayUrl(canonicalOrigin, lead.game.slug, lead.game.gameKind, {
        audience: lead.audience,
      }),
    });
    let targetOrigin = "*";
    if (embedSurface !== "mcp") {
      try {
        if (document.referrer) {
          const refOrigin = new URL(document.referrer).origin;
          if (isAllowedEmbedParentOrigin(refOrigin, window.location.origin, extraAllowedOrigins)) {
            targetOrigin = refOrigin;
          }
        }
      } catch {
        targetOrigin = "*";
      }
    }
    try {
      window.parent.postMessage(payload, targetOrigin);
    } catch {
      // Ignore postMessage errors from host environments.
    }
  }, [matches, canonicalOrigin, extraAllowedOrigins, embedSurface]);

  const hasInfluence = matches.some(m => m.game.gameKind === "influence");
  const hasWerewolf = matches.some(m => m.game.gameKind === "werewolf");
  const visibleMatches = useMemo(
    () => (filter === "all" ? matches : matches.filter(m => m.game.gameKind === filter)),
    [matches, filter],
  );

  if (selected) {
    const cutTarget = selected.cut
      ? parseCutReplayTarget(selected.cut.replayHref, selected.match.game.gameKind)
      : null;
    return (
      <EmbedReplayShell
        key={`${selected.match.game.id}:${selected.cut?.id ?? "start"}`}
        game={selected.match.game}
        initialAudience={selected.match.audience}
        initialTheme={theme}
        initialView={initialView}
        cutsMode="auto"
        initialCutId={selected.cut?.id}
        initialCuts={selected.match.cuts}
        startSequence={selected.match.game.gameKind === "influence" ? cutTarget?.sequence : undefined}
        startCursor={selected.match.game.gameKind === "werewolf" ? cutTarget?.cursor : undefined}
        startCue={cutTarget?.cue}
        canonicalOrigin={canonicalOrigin}
        extraAllowedOrigins={extraAllowedOrigins}
        embedSurface={embedSurface}
        externalThemeOverride={theme}
        externalMutedOverride={externalMuted}
        onBack={() => setSelected(null)}
        backLabel="Featured replays"
      />
    );
  }

  const isCompact = initialView === "compact" || containerWidth <= 440;
  const showFullWatchLabel = !isCompact && containerWidth >= 520;

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-embed-root="featured"
      data-embed-theme={theme}
      data-embed-view={isCompact ? "compact" : "default"}
    >
      <header className={styles.topBar} data-embed-topbar>
        <div className={styles.identity}>
          <span className={`${styles.badge} ${styles.badgeInfluence}`}>The House</span>
          <h1 className={styles.title}>Featured Replays &amp; Cuts</h1>
        </div>
        <div className={styles.actions}>
          <a
            href={`${canonicalOrigin}/games`}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.watchLink}
            aria-label="Watch on The House (opens in new tab)"
          >
            <span>{showFullWatchLabel ? "Watch on The House" : "The House"}</span>
            <span aria-hidden="true">↗</span>
          </a>
        </div>
      </header>

      <main className={styles.featuredBody}>
        {hasInfluence && hasWerewolf ? (
          <div className={styles.featuredFilterBar} role="group" aria-label="Filter by game">
            {(["all", "influence", "werewolf"] as const).map(kind => (
              <button
                key={kind}
                type="button"
                aria-pressed={filter === kind}
                onClick={() => setFilter(kind)}
                className={styles.filterPill}
              >
                {kind === "all" ? "All matches" : kind === "influence" ? "Influence" : "Werewolf"}
              </button>
            ))}
          </div>
        ) : null}

        <div className={styles.featuredGrid}>
          {visibleMatches.map(match => {
            const jumpableCuts = match.cuts
              .filter(cut => parseCutReplayTarget(cut.replayHref, match.game.gameKind) !== null)
              .slice(0, 3);
            return (
              <article key={match.game.id} className={styles.featuredCard}>
                <div className={styles.featuredCardTop}>
                  <span
                    className={`${styles.badge} ${
                      match.game.gameKind === "werewolf" ? styles.badgeWerewolf : styles.badgeInfluence
                    }`}
                  >
                    {match.game.gameKind === "werewolf" ? "Werewolf" : "Influence"}
                  </span>
                  {jumpableCuts.length > 0 ? (
                    <span className={styles.cutsCount}>
                      {jumpableCuts.length} {jumpableCuts.length === 1 ? "Cut" : "Cuts"}
                    </span>
                  ) : null}
                </div>
                <h2 className={styles.featuredCardTitle}>{match.game.title}</h2>
                {match.castNames.length > 0 ? (
                  <p className={styles.featuredCast}>
                    {match.castNames.slice(0, 5).join(" · ")}
                    {match.castNames.length > 5 ? ` +${match.castNames.length - 5}` : ""}
                  </p>
                ) : null}
                {jumpableCuts.length > 0 ? (
                  <div className={styles.featuredCutsList}>
                    {jumpableCuts.map(cut => (
                      <button
                        key={cut.id}
                        type="button"
                        className={styles.featuredCutButton}
                        onClick={() => setSelected({ match, cut })}
                      >
                        <span className="min-w-0 flex-1 truncate">{cut.title}</span>
                        <span aria-hidden="true" className={styles.cutsCount}>
                          Play →
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
                <button
                  type="button"
                  className={styles.featuredWatchButton}
                  onClick={() => setSelected({ match })}
                >
                  Watch full replay
                </button>
              </article>
            );
          })}
        </div>
      </main>
    </div>
  );
}
