import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useHouseMcpApp, type McpToolCallResult } from "../shared/mcp-client.js";
import { asRecord, formatGameKind, statusPillClass } from "../shared/data-helpers.js";
import { buildPlaybackMatchContext, parseLiveEmbedStateMessage, type LiveEmbedState } from "../shared/model-context.js";
import {
  isFrameOriginDenied,
  parsePlaybackPayload,
  withThemeParam,
  type PlaybackPayload,
} from "../shared/playback-helpers.js";
import {
  HouseWakeActivity,
  type HouseWakeThresholds,
} from "../shared/HouseWakeActivity.js";

export interface PlaybackAppProps {
  useMcpApp?: typeof useHouseMcpApp;
  wakeThresholds?: HouseWakeThresholds;
}

export function PlaybackApp({
  useMcpApp = useHouseMcpApp,
  wakeThresholds,
}: PlaybackAppProps = {}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initialThemeByUrlRef = useRef<{ url: string; theme: "light" | "dark" } | null>(null);
  const switchRequestIdRef = useRef(0);
  const [payload, setPayload] = useState<PlaybackPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeCutId, setActiveCutId] = useState<string | undefined>(undefined);
  const [liveState, setLiveState] = useState<LiveEmbedState | null>(null);
  const [contextAttached, setContextAttached] = useState(false);

  const handleToolResult = useCallback((result: McpToolCallResult) => {
    switchRequestIdRef.current += 1;
    setLoading(false);
    setContextAttached(false);
    setLiveState(null);
    const parsed = parsePlaybackPayload(result.structuredContent);
    if (parsed) {
      setPayload(parsed);
      setActiveCutId(parsed.activeCutId);
      setErrorMessage(null);
      return;
    }
    setErrorMessage("Unexpected playback response from The House MCP server.");
  }, []);

  const handleToolInput = useCallback(() => {
    switchRequestIdRef.current += 1;
    setLoading(true);
    setErrorMessage(null);
  }, []);

  const handleToolCancelled = useCallback((reason?: string) => {
    switchRequestIdRef.current += 1;
    setLoading(false);
    setErrorMessage(reason ? `Cancelled: ${reason}` : "Request cancelled.");
  }, []);

  const mcp = useMcpApp({
    appName: "The House Replay",
    onToolInput: handleToolInput,
    onToolResult: handleToolResult,
    onToolCancelled: handleToolCancelled,
  });

  // Sync live host theme changes into the MCP embed iframe without reloading playback.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !payload) return;
    try {
      win.postMessage(
        { type: "thehouse:embed:config", theme: mcp.theme },
        payload.webOrigin,
      );
    } catch {
      // Ignore cross-origin messaging errors before iframe finishes mounting.
    }
  }, [mcp.theme, payload]);

  // Listen for `thehouse:embed:ready` (sync theme) and `thehouse:embed:state` (live scrub/cut/audience).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      if (!payload || event.source !== iframeRef.current?.contentWindow) return;
      const data = asRecord(event.data);
      if (data?.type === "thehouse:embed:ready") {
        try {
          iframeRef.current?.contentWindow?.postMessage(
            { type: "thehouse:embed:config", theme: mcp.theme },
            payload.webOrigin,
          );
        } catch {
          // Ignore postMessage failure.
        }
        return;
      }
      const nextState = parseLiveEmbedStateMessage(event.data);
      if (nextState) {
        setLiveState(nextState);
        setActiveCutId(nextState.activeCutId);
        setContextAttached(false);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [payload, mcp.theme]);

  const handleSelectRecent = useCallback(
    async (slug: string) => {
      if (!mcp.features.canCallTools) return;
      const requestId = ++switchRequestIdRef.current;
      setLoading(true);
      setErrorMessage(null);
      try {
        const result = await mcp.callTool("watch_game_replay", { gameIdOrSlug: slug });
        if (switchRequestIdRef.current !== requestId) return;
        handleToolResult(result);
      } catch (err) {
        if (switchRequestIdRef.current !== requestId) return;
        setLoading(false);
        setErrorMessage(err instanceof Error ? err.message : "Could not load match replay.");
      }
    },
    [mcp, handleToolResult],
  );

  const handleAttachContext = useCallback(async () => {
    if (!payload?.game) return;
    const effectiveCutId = liveState ? liveState.activeCutId : activeCutId;
    const activeCut = effectiveCutId ? payload.cuts.find(c => c.id === effectiveCutId) : undefined;
    const built = buildPlaybackMatchContext({
      game: payload.game,
      audience: payload.audience,
      embedUrl: payload.embedUrl,
      canonicalUrl: payload.canonicalUrl,
      activeCut,
      cuts: payload.cuts,
      liveState,
    });
    const ok = await mcp.updateContext(built.label, built.text, built.structuredContent);
    if (ok) setContextAttached(true);
  }, [payload, activeCutId, liveState, mcp]);

  const iframeSrc = useMemo(() => {
    if (!payload) return null;
    if (initialThemeByUrlRef.current?.url !== payload.embedUrl) {
      initialThemeByUrlRef.current = { url: payload.embedUrl, theme: mcp.theme };
    }
    return withThemeParam(payload.embedUrl, initialThemeByUrlRef.current.theme, {
      minimalChrome: payload.mode === "game",
    });
  }, [payload, mcp.theme]);

  const handleToggleCuts = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !payload) return;
    try {
      win.postMessage(
        { type: "thehouse:embed:config", cutsOpen: "toggle" },
        payload.webOrigin,
      );
    } catch {
      // Ignore cross-origin messaging errors before iframe finishes mounting.
    }
  }, [payload]);

  const activeCanonicalUrl = liveState?.canonicalUrl ?? payload?.canonicalUrl ?? "";
  const effectiveCutsCount = liveState?.cutsCount ?? payload?.cuts.length ?? 0;
  const cutsOpen = liveState?.cutsOpen ?? false;
  const isFullscreen = mcp.features.displayMode === "fullscreen";
  const shellStyle = useMemo<CSSProperties | undefined>(() => {
    if (mcp.features.isFixedHeight || mcp.features.maxInlineHeight === undefined) {
      return undefined;
    }
    const capped = Math.max(400, Math.floor(mcp.features.maxInlineHeight));
    return { "--playback-max-height": `${capped}px` } as CSSProperties;
  }, [mcp.features.isFixedHeight, mcp.features.maxInlineHeight]);

  const sandboxCsp = mcp.app?.getHostCapabilities()?.sandbox?.csp;
  const hostDeniedFraming = useMemo(() => {
    if (!payload || payload.mode === "unavailable" || !sandboxCsp) return false;
    return isFrameOriginDenied(payload.webOrigin, sandboxCsp.frameDomains);
  }, [payload, sandboxCsp]);

  if (mcp.connectionError) {
    return (
      <div className="empty-state" data-theme={mcp.theme}>
        <div className="banner banner-error">MCP host connection failed: {mcp.connectionError}</div>
      </div>
    );
  }

  if (loading && !payload) {
    return (
      <div className="empty-state empty-state-loading" data-theme={mcp.theme}>
        <HouseWakeActivity
          variant="panel"
          label="Loading replay viewer…"
          thresholds={wakeThresholds}
        />
      </div>
    );
  }

  if (errorMessage || !payload) {
    return (
      <div className="empty-state" data-theme={mcp.theme}>
        <span className="brand-mark">The House</span>
        <div className="banner banner-error">{errorMessage ?? "No replay selected."}</div>
      </div>
    );
  }

  return (
    <div
      className="playback-shell"
      data-mode={payload.mode}
      data-game-kind={payload.game?.gameKind === "werewolf" ? "werewolf" : "influence"}
      data-theme={mcp.theme}
      data-fixed-height={String(mcp.features.isFixedHeight)}
      data-display-mode={mcp.features.displayMode ?? "inline"}
      style={shellStyle}
    >
      <header className="playback-bar">
        <div className="playback-bar-left">
          <span
            className={`brand-mark ${
              payload.game?.gameKind === "werewolf"
                ? "brand-mark-werewolf"
                : payload.game
                  ? "brand-mark-influence"
                  : ""
            }`.trim()}
          >
            {payload.game ? formatGameKind(payload.game.gameKind) : "The House"}
          </span>
          <h1
            className="playback-title"
            title={payload.game ? payload.game.title : "Featured Replays"}
          >
            {payload.game ? payload.game.title : "Featured Replays"}
          </h1>
          {payload.game ? (
            <span className={statusPillClass(payload.game.status)}>
              {payload.game.status.replace(/_/g, " ")}
            </span>
          ) : null}
          {payload.game?.visibility === "unlisted" ? (
            <span className="pill">unlisted</span>
          ) : null}
        </div>
        <div className="playback-actions">
          {payload.mode === "game" && effectiveCutsCount > 0 ? (
            <button
              type="button"
              className="btn"
              aria-expanded={cutsOpen}
              aria-label={`House Cuts (${effectiveCutsCount} moments)`}
              onClick={handleToggleCuts}
            >
              {activeCutId ? <span className="cuts-active-dot" aria-hidden="true" /> : null}
              <span>Cuts</span>
              <span className="cuts-count-badge">{effectiveCutsCount}</span>
            </button>
          ) : null}
          {payload.game && mcp.features.canUpdateModelContext ? (
            <button
              type="button"
              className="btn"
              onClick={() => void handleAttachContext()}
            >
              {contextAttached ? "Context attached" : "Ask about this match"}
            </button>
          ) : null}
          {payload.recentGames.length > 0 && payload.mode === "game" && mcp.features.canCallTools ? (
            <select
              aria-label="Switch match"
              className="input-field playback-match-select"
              value={payload.game?.slug ?? ""}
              onChange={event => {
                if (event.target.value) void handleSelectRecent(event.target.value);
              }}
            >
              {payload.game ? (
                <option value={payload.game.slug}>{payload.game.title}</option>
              ) : null}
              {payload.recentGames
                .filter(g => g.slug !== payload.game?.slug)
                .map(g => (
                  <option key={g.slug} value={g.slug}>
                    {g.title} ({formatGameKind(g.gameKind)})
                  </option>
                ))}
            </select>
          ) : null}
          {mcp.features.canToggleFullscreen ? (
            <button
              type="button"
              className="btn"
              aria-label={isFullscreen ? "Exit fullscreen" : "Expand fullscreen"}
              title={isFullscreen ? "Exit fullscreen" : "Expand fullscreen"}
              onClick={() => void mcp.requestDisplayMode(isFullscreen ? "inline" : "fullscreen")}
            >
              {isFullscreen ? "Exit ⤡" : "⤢"}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void mcp.openLink(activeCanonicalUrl)}
          >
            Open on The House ↗
          </button>
        </div>
      </header>

      {loading ? (
        <div className="playback-loading-strip">
          <HouseWakeActivity
            variant="inline"
            label="Loading replay…"
            thresholds={wakeThresholds}
          />
        </div>
      ) : null}

      {payload.mode === "unavailable" ? (
        <div className="empty-state">
          <h2 className="section-title">Replay unavailable</h2>
          <p className="muted">
            {payload.message ?? "This match cannot be embedded right now."}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void mcp.openLink(activeCanonicalUrl)}
          >
            Open on The House ↗
          </button>
        </div>
      ) : hostDeniedFraming ? (
        <div className="empty-state">
          <h2 className="section-title">Embedded frame blocked by host CSP</h2>
          <p className="muted">
            This MCP host did not grant framing permission for {payload.webOrigin}. Open the replay directly in your browser instead.
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void mcp.openLink(activeCanonicalUrl)}
          >
            Open on The House ↗
          </button>
        </div>
      ) : (
        <div className="playback-frame-wrap">
          {iframeSrc ? (
            <iframe
              ref={iframeRef}
              key={iframeSrc}
              className="playback-frame"
              src={iframeSrc}
              title={payload.game ? `${payload.game.title} — The House Replay` : "The House Featured Replays"}
              allow="fullscreen"
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
