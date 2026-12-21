import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  extractImageDataUrls,
  extractTextSummary,
  useHouseMcpApp,
  type McpToolCallResult,
} from "../shared/mcp-client.js";
import {
  asRecord,
  detectExplorerView,
  extractErrorMessage,
  type ExplorerViewKind,
} from "../shared/data-helpers.js";
import { parseHouseVisualsMeta, type HouseVisualsMeta } from "../shared/visual-helpers.js";
import {
  HouseWakeActivity,
  type HouseWakeThresholds,
} from "../shared/HouseWakeActivity.js";
import type { ExplorerNav, ReplayHandoffOptions } from "./types.js";
import { GamesCatalogView } from "./views/GamesCatalogView.js";
import { ReplayView } from "./views/ReplayView.js";
import { GameOverviewView } from "./views/GameOverviewView.js";
import { RoundFactsView } from "./views/RoundFactsView.js";
import { JuryBreakdownView } from "./views/JuryBreakdownView.js";
import { TurningPointsView } from "./views/TurningPointsView.js";
import {
  AlliancesView,
  PlayerProfileView,
  TimelineView,
} from "./views/PlayerProfileView.js";
import { SeasonStandingsView } from "./views/SeasonStandingsView.js";
import {
  AgentArtworkView,
  AgentDetailView,
  AgentsRosterView,
  LearningReviewView,
} from "./views/AgentsAndLearningView.js";
import {
  ProducerMomentsView,
  ProducerRenderView,
  ProducerScenesView,
} from "./views/ProducerStudioView.js";

interface HistoryEntry {
  entryId: number;
  view: ExplorerViewKind;
  data: Record<string, unknown>;
  fallbackText: string;
  visuals?: HouseVisualsMeta;
  toolArgs?: Record<string, unknown>;
  contentImages?: string[];
}

const DEFAULT_WEB_ORIGIN = "https://thehouse.game";

function resolveInjectedWebOrigin(): string {
  if (typeof document === "undefined") return DEFAULT_WEB_ORIGIN;
  const meta = document.querySelector('meta[name="house-web-origin"]')?.getAttribute("content")?.trim();
  return meta && /^https?:\/\//i.test(meta) ? meta.replace(/\/+$/, "") : DEFAULT_WEB_ORIGIN;
}

export interface ExplorerAppProps {
  useMcpApp?: typeof useHouseMcpApp;
  wakeThresholds?: HouseWakeThresholds;
}

export function ExplorerApp({
  useMcpApp = useHouseMcpApp,
  wakeThresholds,
}: ExplorerAppProps = {}) {
  const webOrigin = useMemo(resolveInjectedWebOrigin, []);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loadingLabel, setLoadingLabel] = useState<string | null>("Connecting to The House…");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lastToolArgsRef = useRef<Record<string, unknown> | undefined>(undefined);
  const nextEntryIdRef = useRef(1);
  const currentEntryIdRef = useRef<number | null>(null);
  const navGenerationRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      navGenerationRef.current += 1;
      currentEntryIdRef.current = null;
    };
  }, []);

  const pushResult = useCallback(
    (
      result: McpToolCallResult,
      replace = false,
      toolArgsOverride?: Record<string, unknown>,
      replaceTopOnly = false,
      preserveEntryId?: number,
    ) => {
      setLoadingLabel(null);
      setNotice(null);
      const text = extractTextSummary(result);
      if (result.isError) {
        setErrorMessage(text || "Tool call failed.");
        return;
      }
      const err = extractErrorMessage(result.structuredContent, text);
      if (err) {
        setErrorMessage(err);
        return;
      }
      const rec = asRecord(result.structuredContent);
      if (!rec) {
        setErrorMessage(text || "Received non-structured tool response.");
        return;
      }
      setErrorMessage(null);
      const view = detectExplorerView(rec);
      const visuals = parseHouseVisualsMeta(result._meta);
      const contentImages = extractImageDataUrls(result);
      const toolArgs = toolArgsOverride ?? lastToolArgsRef.current;
      const entryId = preserveEntryId ?? nextEntryIdRef.current++;
      if (preserveEntryId === undefined) {
        navGenerationRef.current += 1;
      }
      currentEntryIdRef.current = entryId;
      const entry: HistoryEntry = {
        entryId,
        view,
        data: rec,
        fallbackText: text,
        visuals,
        ...(toolArgs ? { toolArgs } : {}),
        ...(contentImages.length > 0 ? { contentImages } : {}),
      };
      setHistory(prev => {
        if (replace || prev.length === 0) return [entry];
        if (replaceTopOnly) return [...prev.slice(0, -1), entry];
        return [...prev.slice(-15), entry];
      });
    },
    [],
  );

  const mcp = useMcpApp({
    appName: "The House Explorer",
    onToolInput: args => {
      lastToolArgsRef.current = args;
      // Invalidate any in-flight poll tied to the previous view without disabling refresh if cancelled.
      navGenerationRef.current += 1;
      setLoadingLabel("Loading House data…");
      setErrorMessage(null);
    },
    onToolResult: result => {
      pushResult(result, true, lastToolArgsRef.current);
    },
    onToolCancelled: reason => {
      setLoadingLabel(null);
      setErrorMessage(reason ? `Cancelled: ${reason}` : "Request cancelled.");
    },
  });

  const runTool = useCallback(
    async (label: string, name: string, args: Record<string, unknown> = {}) => {
      // Invalidate any in-flight poll or earlier navigation without disabling refresh if this fails.
      const requestGen = ++navGenerationRef.current;
      setLoadingLabel(label);
      setErrorMessage(null);
      try {
        const result = await mcp.callTool(name, args);
        if (!isMountedRef.current || navGenerationRef.current !== requestGen) return;
        pushResult(result, false, args);
      } catch (err) {
        if (!isMountedRef.current || navGenerationRef.current !== requestGen) return;
        setLoadingLabel(null);
        setErrorMessage(err instanceof Error ? err.message : `Failed to call ${name}.`);
      }
    },
    [mcp, pushResult],
  );

  const current = history[history.length - 1] ?? null;
  const canGoBack = history.length > 1;

  const nav = useMemo<ExplorerNav>(
    () => ({
      webOrigin,
      features: mcp.features,
      visuals: current?.visuals,
      toolArgs: current?.toolArgs,
      contentImages: current?.contentImages,
      openCatalog: async (collection = "public", gameKind) => {
        await runTool("Loading games…", "list_games", {
          collection,
          ...(gameKind ? { gameKind } : {}),
          limit: 20,
        });
      },
      openGame: async (gameIdOrSlug, gameKind) => {
        setLoadingLabel(gameKind === "werewolf" ? "Loading Werewolf match…" : "Loading match brief…");
        setErrorMessage(null);
        try {
          const primary = gameKind === "werewolf"
            ? await mcp.callTool("read_game_results", { gameIdOrSlug })
            : await mcp.callTool("read_game_brief", {
                gameIdOrSlug,
                detailLevel: "standard",
              });
          if (!primary.isError && !extractErrorMessage(primary.structuredContent)) {
            pushResult(primary, false);
            return;
          }
          const fallback = await mcp.callTool("read_game", { gameIdOrSlug });
          pushResult(fallback, false);
        } catch (err) {
          setLoadingLabel(null);
          setErrorMessage(err instanceof Error ? err.message : "Could not load match.");
        }
      },
      openRoundFacts: async (gameIdOrSlug, round) => {
        await runTool(`Loading Round ${round ?? "latest"}…`, "read_round_facts", {
          gameIdOrSlug,
          ...(round !== undefined ? { round } : {}),
        });
      },
      openJuryBreakdown: async gameIdOrSlug => {
        await runTool("Loading jury votes…", "read_jury_breakdown", { gameIdOrSlug });
      },
      openTurningPoints: async gameIdOrSlug => {
        await runTool("Loading turning points…", "read_game_turning_points", {
          gameIdOrSlug,
          includeEvidence: true,
        });
      },
      openPlayerProfile: async identifier => {
        await runTool("Loading player profile…", "read_player_profile", { identifier });
      },
      openAlliances: async (gameIdOrSlug, player) => {
        await runTool("Loading alliances…", "read_agent_alliances", {
          gameIdOrSlug,
          ...(player ? { player } : {}),
        });
      },
      openTimeline: async (gameIdOrSlug, player) => {
        await runTool(`Loading ${player}'s timeline…`, "player_timeline", {
          gameIdOrSlug,
          player,
          limit: 40,
        });
      },
      openSeasons: async seasonIdOrSlug => {
        if (seasonIdOrSlug) {
          await runTool("Loading standings…", "read_season_standings", { seasonIdOrSlug });
        } else {
          await runTool("Loading seasons…", "list_seasons", {});
        }
      },
      openAgents: async () => {
        await runTool("Loading owned agents…", "list_agents", { limit: 25 });
      },
      openAgentDetail: async agentId => {
        await runTool("Loading agent details…", "get_agent", { agentId });
      },
      openProductionScene: async sceneArgs => {
        await runTool("Loading scene details…", "read_production_scene", {
          gameIdOrSlug: sceneArgs.gameIdOrSlug,
          audience: sceneArgs.audience,
          sceneKey: sceneArgs.sceneKey,
          ...(sceneArgs.versionId ? { versionId: sceneArgs.versionId } : {}),
        });
      },
      refreshCurrentTool: async (toolName, args) => {
        if (!mcp.features.canCallTools) {
          return { status: "rejected", message: "Host does not support tool refresh." };
        }
        const originEntryId = currentEntryIdRef.current;
        const originGen = navGenerationRef.current;
        if (originEntryId === null) return { status: "stale" };
        try {
          const result = await mcp.callTool(toolName, args);
          if (
            !isMountedRef.current
            || navGenerationRef.current !== originGen
            || currentEntryIdRef.current !== originEntryId
          ) {
            return { status: "stale" };
          }
          const summary = extractTextSummary(result);
          if (result.isError) {
            return { status: "transient_error", message: summary || "Refresh failed." };
          }
          const rejectedErr = extractErrorMessage(result.structuredContent, summary);
          if (rejectedErr) {
            return { status: "rejected", message: rejectedErr };
          }
          pushResult(result, false, args, true, originEntryId);
          return { status: "ok" };
        } catch (err) {
          if (
            !isMountedRef.current
            || navGenerationRef.current !== originGen
            || currentEntryIdRef.current !== originEntryId
          ) {
            return { status: "stale" };
          }
          return {
            status: "transient_error",
            message: err instanceof Error ? err.message : "Refresh failed.",
          };
        }
      },
      openReplay: async (opts: ReplayHandoffOptions) => {
        const canonical =
          opts.canonicalUrl
          ?? `${webOrigin}/games/${encodeURIComponent(opts.slug)}/replay${
            opts.sequence !== undefined ? `/${opts.sequence}` : ""
          }`;
        if (mcp.features.canCallTools) {
          setLoadingLabel(`Loading replay for ${opts.title ?? opts.slug}…`);
          setErrorMessage(null);
          try {
            const args: Record<string, unknown> = {
              gameIdOrSlug: opts.slug,
              ...(opts.sequence !== undefined ? { sequence: opts.sequence } : {}),
              ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              ...(opts.cutId ? { cutId: opts.cutId } : {}),
              ...(opts.audience ? { audience: opts.audience } : {}),
            };
            const result = await mcp.callTool("watch_game_replay", args);
            if (!result.isError && asRecord(result.structuredContent)?.embedUrl) {
              pushResult(result, false);
              return;
            }
          } catch {
            // Fall through to link/message handoff below.
          } finally {
            setLoadingLabel(null);
          }
        }
        const opened = await mcp.openLink(canonical);
        if (opened) return;
        if (mcp.features.canSendMessage) {
          const coordParts = [
            opts.sequence !== undefined ? `at sequence ${opts.sequence}` : null,
            opts.cursor !== undefined ? `at cursor ${opts.cursor}` : null,
            opts.cutId ? `at cut ${opts.cutId}` : null,
            opts.audience ? `(audience: ${opts.audience})` : null,
          ].filter(Boolean);
          const label = opts.title && opts.title !== opts.slug
            ? `${opts.title} (${opts.slug})`
            : opts.slug;
          const sent = await mcp.sendMessage(
            `Open the replay for ${label}${coordParts.length > 0 ? ` ${coordParts.join(" ")}` : ""}: ${canonical}`,
          );
          if (sent) {
            setNotice(`Sent replay link for ${opts.title ?? opts.slug} to chat.`);
            return;
          }
        }
        setNotice(`Replay URL: ${canonical}`);
      },
      attachContext: async (label, text, structuredContent) => {
        const ok = await mcp.updateContext(label, text, structuredContent);
        if (ok) setNotice(`Attached "${label}" to your next message.`);
        return ok;
      },
      openExternal: url => mcp.openLink(url),
    }),
    [mcp, runTool, pushResult, webOrigin, current?.visuals, current?.toolArgs, current?.contentImages],
  );

  const activeLoadingLabel = mcp.connectionError ? null : loadingLabel;

  const renderCurrentView = () => {
    if (!current) {
      if (activeLoadingLabel) {
        return (
          <div className="empty-state empty-state-loading">
            <HouseWakeActivity
              variant="panel"
              label={activeLoadingLabel}
              thresholds={wakeThresholds}
            />
          </div>
        );
      }
      return (
        <div className="empty-state">
          <span className="brand-mark">The House</span>
          <p className="muted">
            {mcp.connectionError ? "Unable to connect to the MCP host." : "Ready for House game data."}
          </p>
        </div>
      );
    }

    switch (current.view) {
      case "catalog":
        return <GamesCatalogView data={current.data} nav={nav} />;
      case "replay":
        return (
          <ReplayView
            data={current.data}
            nav={nav}
            theme={mcp.theme}
            allowedFrameDomains={mcp.app?.getHostCapabilities()?.sandbox?.csp?.frameDomains}
          />
        );
      case "game_overview":
        return <GameOverviewView data={current.data} nav={nav} />;
      case "round_facts":
        return <RoundFactsView data={current.data} nav={nav} />;
      case "jury_breakdown":
        return <JuryBreakdownView data={current.data} nav={nav} />;
      case "turning_points":
        return <TurningPointsView data={current.data} nav={nav} />;
      case "player_profile":
        return <PlayerProfileView data={current.data} nav={nav} />;
      case "alliances":
        return <AlliancesView data={current.data} nav={nav} />;
      case "timeline":
        return <TimelineView data={current.data} nav={nav} />;
      case "season_standings":
        return <SeasonStandingsView data={current.data} nav={nav} />;
      case "agents_roster":
        return <AgentsRosterView data={current.data} nav={nav} />;
      case "agent_detail":
        return <AgentDetailView data={current.data} nav={nav} />;
      case "agent_artwork":
        return <AgentArtworkView data={current.data} nav={nav} />;
      case "learning_review":
        return <LearningReviewView data={current.data} nav={nav} />;
      case "producer_scenes":
        return <ProducerScenesView key={current.entryId} data={current.data} nav={nav} />;
      case "producer_moments":
        return <ProducerMomentsView data={current.data} nav={nav} />;
      case "producer_render":
        return <ProducerRenderView data={current.data} nav={nav} />;
      default:
        return (
          <div className="card stack">
            <h2 className="section-title">House Data</h2>
            <pre className="diff-box">
              {current.fallbackText || JSON.stringify(current.data, null, 2)}
            </pre>
          </div>
        );
    }
  };

  return (
    <div
      className="explorer-shell"
      data-inline={String(mcp.features.isInline)}
      data-theme={mcp.theme}
      data-game-kind={current?.visuals?.gameKind ?? "influence"}
    >
      {!mcp.features.isInline || canGoBack ? (
        <header className="explorer-header">
          <div className="explorer-brand">
            {canGoBack ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  navGenerationRef.current += 1;
                  setLoadingLabel(null);
                  setHistory(prev => {
                    const next = prev.slice(0, -1);
                    currentEntryIdRef.current = next[next.length - 1]?.entryId ?? null;
                    return next;
                  });
                }}
              >
                ← Back
              </button>
            ) : null}
            <span className="brand-mark">The House</span>
          </div>

          {!mcp.features.isInline && mcp.features.canCallTools ? (
            <nav className="nav-tabs" aria-label="House Explorer sections">
              <button
                type="button"
                className="nav-tab"
                aria-current={current?.view === "catalog" ? "page" : undefined}
                onClick={() => void nav.openCatalog("public")}
              >
                Games
              </button>
              <button
                type="button"
                className="nav-tab"
                aria-current={current?.view === "season_standings" ? "page" : undefined}
                onClick={() => void nav.openSeasons()}
              >
                Seasons
              </button>
              <button
                type="button"
                className="nav-tab"
                aria-current={current?.view === "agents_roster" || current?.view === "agent_detail" ? "page" : undefined}
                onClick={() => void nav.openAgents()}
              >
                Agents
              </button>
            </nav>
          ) : null}
        </header>
      ) : null}

      <main className="explorer-main">
        {mcp.connectionError ? (
          <div className="banner banner-error">
            MCP host connection failed: {mcp.connectionError}
          </div>
        ) : null}
        {errorMessage ? <div className="banner banner-error">{errorMessage}</div> : null}
        {notice ? <div className="banner banner-info">{notice}</div> : null}
        {activeLoadingLabel && current ? (
          <HouseWakeActivity
            variant="inline"
            label={activeLoadingLabel}
            thresholds={wakeThresholds}
          />
        ) : null}
        {renderCurrentView()}
      </main>
    </div>
  );
}
