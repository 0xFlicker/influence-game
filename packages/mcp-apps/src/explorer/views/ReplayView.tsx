import { useEffect, useMemo, useRef, useState } from "react";
import type { ExplorerNav } from "../types.js";
import { asRecord, formatGameKind, statusPillClass } from "../../shared/data-helpers.js";
import { buildPlaybackMatchContext, parseLiveEmbedStateMessage, type LiveEmbedState } from "../../shared/model-context.js";
import {
  isFrameOriginDenied,
  parsePlaybackPayload,
  withThemeParam,
} from "../../shared/playback-helpers.js";

export function ReplayView({
  data,
  nav,
  theme,
  allowedFrameDomains,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
  theme: "light" | "dark";
  allowedFrameDomains?: readonly string[];
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initialThemeByUrlRef = useRef<{ url: string; theme: "light" | "dark" } | null>(null);
  const [liveState, setLiveState] = useState<LiveEmbedState | null>(null);
  const [attachedSignature, setAttachedSignature] = useState<string | null>(null);

  const payload = useMemo(() => parsePlaybackPayload(data), [data]);

  useEffect(() => {
    setLiveState(null);
  }, [payload?.embedUrl]);

  const iframeSrc = useMemo(() => {
    if (!payload) return null;
    if (initialThemeByUrlRef.current?.url !== payload.embedUrl) {
      initialThemeByUrlRef.current = { url: payload.embedUrl, theme };
    }
    return withThemeParam(payload.embedUrl, initialThemeByUrlRef.current.theme, {
      minimalChrome: payload.mode === "game",
    });
  }, [payload, theme]);

  const hostDeniedFraming = useMemo(() => {
    if (!payload || payload.mode === "unavailable") return false;
    return isFrameOriginDenied(payload.webOrigin, allowedFrameDomains);
  }, [payload, allowedFrameDomains]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !payload) return;
    try {
      win.postMessage({ type: "thehouse:embed:config", theme }, payload.webOrigin);
    } catch {
      // Ignore cross-origin messaging errors before iframe finishes mounting.
    }
  }, [theme, payload]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMessage = (event: MessageEvent) => {
      if (!payload || event.source !== iframeRef.current?.contentWindow) return;
      const msg = asRecord(event.data);
      if (msg?.type === "thehouse:embed:ready") {
        try {
          iframeRef.current?.contentWindow?.postMessage(
            { type: "thehouse:embed:config", theme },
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
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [payload, theme]);

  if (!payload) {
    return (
      <div className="card empty-state">
        <p className="muted">Replay payload could not be loaded.</p>
      </div>
    );
  }

  const effectiveCutId = liveState ? liveState.activeCutId : payload.activeCutId;
  const effectiveCutsCount = liveState?.cutsCount ?? payload.cuts.length;
  const cutsOpen = liveState?.cutsOpen ?? false;
  const activeCut = effectiveCutId ? payload.cuts.find(c => c.id === effectiveCutId) : undefined;
  const activeCanonicalUrl = liveState?.canonicalUrl ?? payload.canonicalUrl;
  const handleToggleCuts = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ type: "thehouse:embed:config", cutsOpen: "toggle" }, payload.webOrigin);
    } catch {
      // Ignore cross-origin messaging errors before iframe finishes mounting.
    }
  };
  const currentSignature = [
    payload.embedUrl,
    liveState?.audience ?? "",
    liveState?.sequence ?? "",
    liveState?.cursor ?? "",
    liveState?.activeCutId ?? "",
    liveState?.canonicalUrl ?? "",
  ].join(":");

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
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
            <h2 className="section-title" title={payload.game?.title ?? "Featured Replays"}>
              {payload.game ? payload.game.title : "Featured Replays"}
            </h2>
            {payload.game ? (
              <span className={statusPillClass(payload.game.status)}>
                {payload.game.status.replace(/_/g, " ")}
              </span>
            ) : null}
            {payload.game?.visibility === "unlisted" ? (
              <span className="pill">unlisted</span>
            ) : null}
          </div>
          <div className="row">
            {payload.mode === "game" && effectiveCutsCount > 0 ? (
              <button
                type="button"
                className="btn"
                aria-expanded={cutsOpen}
                aria-label={`House Cuts (${effectiveCutsCount} moments)`}
                onClick={handleToggleCuts}
              >
                {effectiveCutId ? <span className="cuts-active-dot" aria-hidden="true" /> : null}
                <span>Cuts</span>
                <span className="cuts-count-badge">{effectiveCutsCount}</span>
              </button>
            ) : null}
            {payload.game && nav.features.canUpdateModelContext ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  if (!payload.game) return;
                  const built = buildPlaybackMatchContext({
                    game: payload.game,
                    audience: payload.audience,
                    embedUrl: payload.embedUrl,
                    canonicalUrl: payload.canonicalUrl,
                    activeCut,
                    cuts: payload.cuts,
                    liveState,
                  });
                  const signature = currentSignature;
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedSignature(signature);
                    });
                }}
              >
                {attachedSignature === currentSignature ? "Attached ✓" : "Ask about this match"}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(activeCanonicalUrl)}
            >
              Open on The House ↗
            </button>
          </div>
        </div>

        {payload.mode === "unavailable" ? (
          <div className="empty-state">
            <p className="muted">
              {payload.message ?? "This match cannot be embedded right now."}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(payload.canonicalUrl)}
            >
              Open on The House ↗
            </button>
          </div>
        ) : hostDeniedFraming ? (
          <div className="empty-state">
            <p className="muted">
              This host did not grant embedded frame access for {payload.webOrigin}. Open the replay directly on The House instead.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(payload.canonicalUrl)}
            >
              Open on The House ↗
            </button>
          </div>
        ) : (
          <div className="explorer-replay-frame-wrap">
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
    </div>
  );
}
